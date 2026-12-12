# -*- coding: utf-8 -*-
"""CQ1 排队工人：跑在 Colab VM 的 /content/tv 环境里（Python 3.10 + torch 2.4.0 cu121）。

TRELLIS 第一版（microsoft/TRELLIS-image-large）只加载一次，常驻显存；按进队列的先后一件一件做：
  /content/queue/<id>/    本地 push 传完才 mv 进来（不会拿到传了一半的件）
  /content/running/<id>/  取走时 rename 过来
  /content/out/<id>/      做完：seed<k>.glb、seed<k>_preview.png、inputs_prep.png、log.txt、done.json
  /content/failed/<id>/   失败：log.txt、fail.json（一件失败不卡队列，接着做下一件）
每 30 秒写一次 /content/heartbeat.json（时间、当前件、排队数、显存）。
看到 /content/worker.stop 就在做完手上这件后退出（restart-worker 用它换脚本，不杀进程）。
由本地 `colab_queue.sh up` 用 subprocess.Popen(start_new_session=True) 在后台起，日志 /content/worker.log。
"""
import os
import sys

os.environ["SPCONV_ALGO"] = "native"
os.environ.setdefault("ATTN_BACKEND", "flash-attn" if os.path.isdir("/content/tv/lib/python3.10/site-packages/flash_attn") else "xformers")
if os.path.isdir("/content/cu121"):
    os.environ["CUDA_HOME"] = "/content/cu121"
    os.environ["PATH"] = "/content/cu121/bin:" + os.environ.get("PATH", "")
os.environ.setdefault("TORCH_CUDA_ARCH_LIST", "8.9")
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
# 不用 HF token：权重是公开的（MIT），身上带着 token 也不许用
for _k in ("HF_TOKEN", "HUGGING_FACE_HUB_TOKEN", "HUGGINGFACE_HUB_TOKEN"):
    os.environ.pop(_k, None)
sys.path.insert(0, "/content/TRELLIS")

import fcntl
import gc
import inspect
import json
import math
import re
import threading
import time
import traceback

B = "/content"
Q, RUN, OUT, FAIL, INC = (os.path.join(B, d) for d in ("queue", "running", "out", "failed", "incoming"))
HB = os.path.join(B, "heartbeat.json")
STOP = os.path.join(B, "worker.stop")
MODEL = "microsoft/TRELLIS-image-large"
VERSION = "cq1c-1"
BATCH_SEP = "--"          # CQ1c：目录名 = <id>--<批次哈希 8 位>（本地 push 起的名），老的不带后缀也认
ID_KEY_RE = re.compile(r"^[a-z0-9_]+(--[0-9a-f]{8})?$")
DEFAULTS = {"simplify": 0.95, "texture_size": 1024, "multiimage_algo": "stochastic"}  # 和 11-04 的 gen_vm.py 一样
PARAM_KEYS = {"ss_steps", "ss_cfg", "slat_steps", "slat_cfg", "simplify", "texture_size", "multiimage_algo"}
ID_RE = re.compile(r"^[a-z0-9_]+$")
MAX_ATTEMPTS = 2          # 同一件把工人弄死两次就判失败，不再重试
HB_EVERY = 30
# 预览四个视角：正、右侧、背、斜上 30°（相机方位角按 TRELLIS 的 yaw；yaw=π 时相机在 -Y，
# 也就是导出 glb 以后的 +Z 方向，glTF/Godot 约定的“正面”。模型不一定把物体的真正面朝这边。）
YAW0 = math.pi
VIEWS = [(YAW0, 0.0), (YAW0 + math.pi / 2, 0.0), (YAW0 + math.pi, 0.0), (YAW0 + math.pi / 4, math.radians(30))]

# CQ1c（CQ1-3）：心跳里带主线程的进度：job_started（这件开始）、seed_started（这个种子开始）、
# loading_started（开始加载模型）、main_ts（主循环最后一次动）。心跳线程照常写，guard 靠这些判主线程卡没卡死。
_state = {"state": "starting", "current": None, "seed": None, "job_started": None, "seed_started": None,
          "loading_started": None, "main_ts": time.time(), "idle_since": time.time(),
          "jobs_done": 0, "jobs_failed": 0, "started": time.time(), "last_error": None, "load_s": None}
_lock = threading.Lock()


class JobError(Exception):
    """这件本身有问题（图、job.json），不是工人的毛病。"""


def ts(t=None):
    return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(t or time.time()))


def log(msg):
    print(f"{ts()} {msg}", flush=True)


def set_state(**kw):
    with _lock:
        _state.update(kw)


def bump(key):
    with _lock:
        _state[key] = _state.get(key, 0) + 1


def count(d):
    try:
        return sum(1 for x in os.listdir(d) if os.path.isdir(os.path.join(d, x)))
    except FileNotFoundError:
        return 0


def gpu_info():
    try:
        import torch
        if torch.cuda.is_available() and torch.cuda.is_initialized():
            free, total = torch.cuda.mem_get_info()
            return {"gpu_used_mb": round((total - free) / 2 ** 20), "gpu_total_mb": round(total / 2 ** 20),
                    "torch_alloc_mb": round(torch.cuda.memory_allocated() / 2 ** 20),
                    "torch_reserved_mb": round(torch.cuda.memory_reserved() / 2 ** 20)}
    except Exception as e:  # 显存拿不到不影响心跳
        return {"gpu_err": repr(e)[:200]}
    return {}


def write_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


_hb_lock = threading.Lock()


def write_hb():
    """主线程和心跳线程都会调；加锁免得两边同时写临时文件。出错只记日志，绝不让工人因为心跳死掉。"""
    try:
        with _lock:
            s = dict(_state)
        now = time.time()
        s.update({"ts": now, "time": ts(now), "pid": os.getpid(), "version": VERSION, "model": MODEL,
                  "queued": count(Q), "running": count(RUN), "done": count(OUT), "failed": count(FAIL)})
        s.update(gpu_info())
        with _hb_lock:
            write_json(HB, s)
    except Exception:
        traceback.print_exc()


def hb_loop():
    while True:
        write_hb()
        time.sleep(HB_EVERY)


def move_to(d, base, jid):
    dest = os.path.join(base, jid)
    if os.path.exists(dest):
        dest = f"{dest}_{time.strftime('%m%d%H%M%S')}"
    os.rename(d, dest)
    return dest


def read_int(path, default=0):
    try:
        return int(open(path).read().strip())
    except Exception:
        return default


class JobLog:
    """一件的日志：写进这件的 log.txt，同时打进 worker.log。"""

    def __init__(self, path, jid):
        self.path = path
        self.f = open(path, "a", encoding="utf-8")
        self.jid = jid

    def _write(self, text):
        try:
            if self.f.closed:
                self.f = open(self.path, "a", encoding="utf-8")
            self.f.write(text + "\n")
            self.f.flush()
        except Exception:
            traceback.print_exc()

    def log(self, msg):
        self._write(f"{ts()} {msg}")
        print(f"{ts()} [{self.jid}] {msg}", flush=True)

    def raw(self, text):
        self._write(text.rstrip())
        print(text.rstrip(), flush=True)

    def close(self):
        try:
            self.f.close()
        except Exception:
            pass


def is_cuda_broken(e):
    m = repr(e)
    return any(k in m for k in ("CUDA error", "illegal memory access", "CUBLAS_STATUS", "cuDNN error")) and "out of memory" not in m


# ---------------------------------------------------------------- 一件

def load_job(d, jid):
    try:
        with open(os.path.join(d, "job.json"), encoding="utf-8") as f:
            job = json.load(f)
    except Exception as e:
        raise JobError(f"job.json 读不了：{e!r}")
    if not ID_KEY_RE.match(jid) or job.get("id") != jid.split(BATCH_SEP, 1)[0]:
        raise JobError(f"id 不对：目录 {jid}，job.json 里 {job.get('id')!r}")
    imgs = job.get("images")
    if not isinstance(imgs, list) or not 1 <= len(imgs) <= 4:
        raise JobError("images 要 1～4 张")
    for n in imgs:
        if not isinstance(n, str) or "/" in n or not os.path.isfile(os.path.join(d, n)):
            raise JobError(f"图不在：{n!r}")
    seeds = job.get("seeds", [1, 2, 3])
    if not isinstance(seeds, list) or not seeds or not all(isinstance(s, int) and not isinstance(s, bool) for s in seeds):
        raise JobError(f"seeds 要是整数列表：{seeds!r}")
    params = job.get("params") or {}
    if not isinstance(params, dict) or set(params) - PARAM_KEYS:
        raise JobError(f"params 不对：{params!r}（只认 {sorted(PARAM_KEYS)}）")
    eff = dict(DEFAULTS)
    eff.update(params)
    if eff["multiimage_algo"] not in ("stochastic", "multidiffusion"):
        raise JobError(f"multiimage_algo 只能是 stochastic 或 multidiffusion：{eff['multiimage_algo']!r}")
    return {"images": imgs, "seeds": seeds, "params": params, "eff": eff}


MIN_OPAQUE_PX = 64        # 不透明像素（A≥128）少于这么多，当成全透明


def check_not_blank(name, im):
    """CQ1c（CQ1-5）：带透明通道的图先按 Alpha 垫到白底上再算（跟 AR1 拼总表一样），透明区当白底，
    不再被 convert("RGB") 变成纯黑；所以透明底上的黑电源线、深灰螺丝不会被当成纯色。
    只有几个半透明杂点的“擦掉了的废图”：不透明像素太少，按全透明拒掉。"""
    from PIL import Image, ImageStat
    has_alpha = im.mode in ("RGBA", "LA", "PA") or (im.mode == "P" and "transparency" in im.info)
    if has_alpha:
        rgba = im.convert("RGBA")
        a = rgba.getchannel("A")
        opaque = a.point(lambda v: 255 if v >= 128 else 0)
        n_opaque = sum(opaque.histogram()[255:])
        if a.getextrema()[1] == 0 or n_opaque < MIN_OPAQUE_PX:
            raise JobError(f"{name} 全透明或几乎全透明（不透明像素 {n_opaque} 个），图里没有物体")
        flat = Image.new("RGB", rgba.size, (255, 255, 255))
        flat.paste(rgba.convert("RGB"), mask=a)
    else:
        flat = im.convert("RGB")
    sd = ImageStat.Stat(flat).stddev
    if max(sd) < 2.0:
        raise JobError(f"{name} 几乎是一块纯色（垫白后 RGB 标准差 {[round(x, 2) for x in sd]}），图里没有物体")


def save_strip(imgs, path, size=256):
    from PIL import Image
    strip = Image.new("RGB", (size * len(imgs), size), (0, 0, 0))
    for i, im in enumerate(imgs):
        strip.paste(im.convert("RGB").resize((size, size), Image.LANCZOS), (size * i, 0))
    strip.save(path)


def render_preview(gs, path):
    """四个视角横排，白底，每格 256，合成 1024×256；用 TRELLIS 自带的高斯渲染器（看得出形状和颜色）。"""
    from PIL import Image
    from trellis.utils import render_utils
    yaws = [v[0] for v in VIEWS]
    pitchs = [v[1] for v in VIEWS]
    extr, intr = render_utils.yaw_pitch_r_fov_to_extrinsics_intrinsics(yaws, pitchs, 2.0, 40)
    kw = {"verbose": False} if "verbose" in inspect.signature(render_utils.render_frames).parameters else {}
    res = render_utils.render_frames(gs, extr, intr, {"resolution": 512, "bg_color": (1, 1, 1)}, **kw)
    sheet = Image.new("RGB", (1024, 256), (255, 255, 255))
    for i, c in enumerate(res["color"]):
        sheet.paste(Image.fromarray(c).convert("RGB").resize((256, 256), Image.LANCZOS), (256 * i, 0))
    sheet.save(path)


def run_seed(pipe, d, prep, seed, eff, ss, slat, jl):
    import torch
    from trellis.utils import postprocessing_utils
    r = {"seed": seed, "ok": False}
    t0 = time.time()
    out = glb = None
    try:
        kw = dict(seed=seed, sparse_structure_sampler_params=ss, slat_sampler_params=slat,
                  formats=["gaussian", "mesh"], preprocess_image=False)
        if len(prep) > 1:
            out = pipe.run_multi_image(prep, mode=eff["multiimage_algo"], **kw)
        else:
            out = pipe.run(prep[0], **kw)
        t1 = time.time()
        r["gen_s"] = round(t1 - t0, 1)
        render_preview(out["gaussian"][0], os.path.join(d, f"seed{seed}_preview.png"))
        t2 = time.time()
        r["preview_s"] = round(t2 - t1, 1)
        r["raw_faces"] = int(out["mesh"][0].faces.shape[0])
        gkw = {"simplify": float(eff["simplify"]), "texture_size": int(eff["texture_size"])}
        if "verbose" in inspect.signature(postprocessing_utils.to_glb).parameters:
            gkw["verbose"] = False
        glb = postprocessing_utils.to_glb(out["gaussian"][0], out["mesh"][0], **gkw)
        gp = os.path.join(d, f"seed{seed}.glb")
        glb.export(gp)
        t3 = time.time()
        r["glb_s"] = round(t3 - t2, 1)
        r["faces"] = int(len(glb.faces))
        r["vertices"] = int(len(glb.vertices))
        r["glb_bytes"] = os.path.getsize(gp)
        r["ok"] = True
        jl.log(f"种子 {seed}：成功，生成 {r['gen_s']}s，预览 {r['preview_s']}s，转 glb {r['glb_s']}s，"
               f"{r['faces']} 面（减面前 {r['raw_faces']}），{r['glb_bytes'] / 1e6:.1f} MB")
    except Exception as e:
        r["error"] = repr(e)[:800]
        jl.log(f"种子 {seed}：失败 {e!r}")
        jl.raw(traceback.format_exc())
        if is_cuda_broken(e):
            r["cuda_broken"] = True
    finally:
        r["total_s"] = round(time.time() - t0, 1)
        out = glb = None
        gc.collect()
        try:
            torch.cuda.empty_cache()
        except Exception:
            pass
    return r


def process(pipe, jid):
    """做一件。返回 True 表示 CUDA 坏了，工人该退出等重启。"""
    from PIL import Image
    d = os.path.join(RUN, jid)
    jl = JobLog(os.path.join(d, "log.txt"), jid)
    attempts = read_int(os.path.join(d, "attempts")) + 1
    open(os.path.join(d, "attempts"), "w").write(str(attempts))
    t_job = time.time()
    set_state(state="running", current=jid, seed=None, job_started=t_job, seed_started=None, main_ts=t_job)
    write_hb()
    result = {"id": jid.split(BATCH_SEP, 1)[0], "key": jid, "ok": False, "worker_version": VERSION, "model": MODEL,
              "attempt": attempts, "started": ts(t_job), "seeds": []}
    try:
        result["batch"] = open(os.path.join(d, "batch.txt"), encoding="utf-8").read().strip()
    except Exception:
        pass
    try:
        import torch
        result["gpu"] = torch.cuda.get_device_name(0)
    except Exception:
        pass
    cuda_broken = False
    try:
        job = load_job(d, jid)
        mode = "multi" if len(job["images"]) > 1 else "single"
        result.update(mode=mode, images=job["images"], params=job["params"], effective=job["eff"])
        jl.log(f"开始（第 {attempts} 次）：{'多图 run_multi_image' if mode == 'multi' else '单图 run'}，"
               f"{len(job['images'])} 张图 {job['images']}，种子 {job['seeds']}，参数 {job['eff']}")
        raw = []
        for n in job["images"]:
            im = Image.open(os.path.join(d, n))
            im.load()
            check_not_blank(n, im)
            raw.append(im)
        t = time.time()
        prep = []
        for n, im in zip(job["images"], raw):
            try:
                prep.append(pipe.preprocess_image(im))
            except Exception as e:
                raise JobError(f"{n} 去背景后找不到物体（{e!r}）")
        result["preprocess_s"] = round(time.time() - t, 1)
        save_strip(prep, os.path.join(d, "inputs_prep.png"))
        eff = job["eff"]
        ss = {k2: eff[k1] for k1, k2 in (("ss_steps", "steps"), ("ss_cfg", "cfg_strength")) if k1 in eff}
        slat = {k2: eff[k1] for k1, k2 in (("slat_steps", "steps"), ("slat_cfg", "cfg_strength")) if k1 in eff}
        result["sampler"] = {"sparse_structure": {**pipe.sparse_structure_sampler_params, **ss},
                             "slat": {**pipe.slat_sampler_params, **slat}}
        for seed in job["seeds"]:
            set_state(seed=seed, seed_started=time.time())
            write_hb()
            r = run_seed(pipe, d, prep, seed, eff, ss, slat, jl)
            result["seeds"].append(r)
            if r.get("cuda_broken"):
                cuda_broken = True
                break
        oks = [r for r in result["seeds"] if r["ok"]]
        if not oks:
            raise JobError("所有种子都失败了：" + "；".join(r.get("error", "") for r in result["seeds"]))
        result["ok"] = len(oks) == len(job["seeds"])
        result["finished"] = ts()
        result["total_s"] = round(time.time() - t_job, 1)
        write_json(os.path.join(d, "done.json"), result)
        jl.log(f"做完：{len(oks)}/{len(job['seeds'])} 个种子成功，整件用时 {result['total_s'] / 60:.1f} 分钟")
        jl.close()
        move_to(d, OUT, jid)
        bump("jobs_done")
    except Exception as e:
        jl.log(f"失败：{e}" if isinstance(e, JobError) else f"失败：{e!r}")
        jl.raw(traceback.format_exc())
        result["ok"] = False
        result["error"] = str(e) if isinstance(e, JobError) else repr(e)
        result["finished"] = ts()
        result["total_s"] = round(time.time() - t_job, 1)
        try:
            write_json(os.path.join(d, "fail.json"), result)
        except Exception:
            traceback.print_exc()
        jl.log("这件搬进 failed/，接着做下一件")
        jl.close()
        try:
            move_to(d, FAIL, jid)
        except Exception:
            traceback.print_exc()
        bump("jobs_failed")
        set_state(last_error=f"{jid}：{result['error'][:300]}")
        if is_cuda_broken(e):
            cuda_broken = True
    finally:
        gc.collect()
        try:
            import torch
            torch.cuda.empty_cache()
        except Exception:
            pass
        set_state(state="idle", current=None, seed=None, job_started=None, seed_started=None,
                  idle_since=time.time(), main_ts=time.time())
        write_hb()
    return cuda_broken


# ---------------------------------------------------------------- 队列

def recover_running():
    """上一个工人死在半路留下的件：放回队列重做；同一件已经弄死工人两次就判失败。"""
    for jid in sorted(os.listdir(RUN)):
        d = os.path.join(RUN, jid)
        if not os.path.isdir(d):
            continue
        n = read_int(os.path.join(d, "attempts"))
        if n >= MAX_ATTEMPTS:
            with open(os.path.join(d, "log.txt"), "a", encoding="utf-8") as f:
                f.write(f"{ts()} 工人做这件时死了 {n} 次，不再重试，判失败\n")
            write_json(os.path.join(d, "fail.json"), {"id": jid, "ok": False, "error": f"工人做这件时死了 {n} 次"})
            move_to(d, FAIL, jid)
            log(f"{jid}：上个工人死在这件上 {n} 次，判失败")
        else:
            move_to(d, Q, jid)
            log(f"{jid}：上个工人没做完（已做 {n} 次），放回队列")


def next_job():
    items = []
    for n in os.listdir(Q):
        p = os.path.join(Q, n)
        if not os.path.isdir(p):
            continue
        try:
            t = float(open(os.path.join(p, "enqueued_at")).read())
        except Exception:
            t = os.stat(p).st_ctime
        items.append((t, n))
    for _, n in sorted(items):
        try:
            os.rename(os.path.join(Q, n), os.path.join(RUN, n))
            return n
        except OSError:
            continue
    return None


def main():
    for d in (Q, RUN, OUT, FAIL, INC):
        os.makedirs(d, exist_ok=True)
    lf = open(os.path.join(B, "worker.lock"), "w")
    try:
        fcntl.flock(lf, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        log("已经有一个工人拿着 /content/worker.lock，本进程退出")
        return 0
    with open(os.path.join(B, "worker.pid"), "w") as f:
        f.write(str(os.getpid()))
    if os.path.exists(STOP):
        os.remove(STOP)
    log(f"工人启动 pid {os.getpid()}，版本 {VERSION}，ATTN_BACKEND={os.environ.get('ATTN_BACKEND')}")
    recover_running()
    set_state(state="loading", loading_started=time.time(), main_ts=time.time())
    threading.Thread(target=hb_loop, daemon=True).start()
    t0 = time.time()
    try:
        import torch
        from trellis.pipelines import TrellisImageTo3DPipeline
        pipe = TrellisImageTo3DPipeline.from_pretrained(MODEL)
        pipe.cuda()
    except Exception as e:
        log("加载模型失败：\n" + traceback.format_exc())
        set_state(state="dead", last_error=f"加载模型失败：{e!r}"[:500])
        write_hb()
        return 1
    load_s = round(time.time() - t0, 1)
    log(f"模型加载好了，用时 {load_s} 秒，显卡 {torch.cuda.get_device_name(0)}；采样默认 "
        f"{pipe.sparse_structure_sampler_params} / {pipe.slat_sampler_params}")
    set_state(state="idle", idle_since=time.time(), load_s=load_s, loading_started=None, main_ts=time.time())
    write_hb()
    while True:
        set_state(main_ts=time.time())
        if os.path.exists(STOP):
            log("看到 /content/worker.stop，退出")
            set_state(state="stopped")
            write_hb()
            return 0
        jid = next_job()
        if not jid:
            time.sleep(2)
            continue
        log(f"取到 {jid}，排队还剩 {count(Q)} 件")
        try:
            broken = process(pipe, jid)
        except Exception:
            log(f"做 {jid} 时工人自己出错（不是这件的毛病），接着做下一件：\n" + traceback.format_exc())
            set_state(state="idle", current=None, seed=None, idle_since=time.time())
            broken = False
        if broken:
            log("CUDA 出错，显卡状态可能坏了，工人退出（up 或 guard 会重新拉起）")
            set_state(state="dead", last_error="CUDA 出错，工人退出等重新拉起")
            write_hb()
            return 3


if __name__ == "__main__":
    sys.exit(main())
