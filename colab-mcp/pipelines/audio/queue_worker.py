#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Colab VM 生音频与声音克隆常驻排队工人。

通过常驻子进程托管三个独立虚拟环境的语音引擎：
  - cosyvoice3 -> /content/envs/cosyvoice3/bin/python /content/cq/engine_cosyvoice3.py
  - voxcpm2    -> /content/envs/voxcpm2/bin/python /content/cq/engine_voxcpm2.py
  - qwen3_tts  -> /content/envs/qwen3_tts/bin/python /content/cq/engine_qwen3_tts.py
同引擎连续任务共享显存中的常驻模型，秒级合成；换引擎时安全退出旧子进程彻底释放显存，必要时按需补装环境。
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import threading
import time
from typing import Any, Dict, Optional

sys.path.insert(0, "/content/cq")
from worker_runtime import JobError, JobLog, WorkerRuntime, log  # noqa: E402

READY_MARK = "__ENGINE_READY__"
RES_MARK = "__ENGINE_RES__"

ENGINES = {
    "cosyvoice3": {
        "py": "/content/envs/cosyvoice3/bin/python",
        "script": "/content/cq/engine_cosyvoice3.py",
        "ok_flag": "/content/models/cosyvoice3/.ok",
    },
    "voxcpm2": {
        "py": "/content/envs/voxcpm2/bin/python",
        "script": "/content/cq/engine_voxcpm2.py",
        "ok_flag": "/content/models/voxcpm2/.ok",
    },
    "qwen3_tts": {
        "py": "/content/envs/qwen3_tts/bin/python",
        "script": "/content/cq/engine_qwen3_tts.py",
        "ok_flag": "/content/models/qwen3_tts/.ok",
    },
}

_ACTIVE: Dict[str, Any] = {"engine": None, "proc": None, "stderr_tail": []}


def _drain_stderr(stream: Any, buf: list) -> None:
    for ln in iter(stream.readline, ""):
        buf.append(ln.rstrip())
        if len(buf) > 80:
            del buf[:-80]


def stop_engine() -> None:
    p: Optional[subprocess.Popen] = _ACTIVE.get("proc")
    if p is not None and p.poll() is None:
        log(f"关闭语音引擎子进程：{_ACTIVE.get('engine')} (pid={p.pid})")
        try:
            if p.stdin:
                p.stdin.write(json.dumps({"cmd": "quit"}) + "\n")
                p.stdin.flush()
            p.wait(timeout=8)
        except Exception:
            try:
                p.terminate()
                p.wait(timeout=5)
            except Exception:
                try:
                    p.kill()
                except Exception:
                    pass
    _ACTIVE["proc"] = None
    _ACTIVE["engine"] = None
    _ACTIVE["stderr_tail"] = []


def ensure_engine_installed(rt: WorkerRuntime, engine: str) -> None:
    spec = ENGINES[engine]
    if os.path.isfile(spec["py"]) and os.path.isfile(spec["ok_flag"]):
        return
    log(f"本地尚未安装 {engine} 环境/权重，按需调用 setup_vm.sh...")
    rt.set_state(state="loading", engine=engine, loading_started=time.time(), main_ts=time.time())
    rt.write_hb()
    env = dict(os.environ, TTS_ENGINE=engine, ONLY_SETUP="1")
    r = subprocess.run(["bash", "/content/cq/setup_vm.sh"], env=env, capture_output=True, text=True, timeout=3600)
    if r.returncode != 0 or not os.path.isfile(spec["ok_flag"]):
        tail = "\n".join((r.stdout + "\n" + r.stderr).splitlines()[-35:])
        raise RuntimeError(f"补装语音引擎 {engine} 失败（rc={r.returncode}）：\n{tail}")


def ensure_engine_proc(rt: WorkerRuntime, engine: str, init_variant: Optional[str] = None) -> subprocess.Popen:
    p: Optional[subprocess.Popen] = _ACTIVE.get("proc")
    if _ACTIVE.get("engine") == engine and p is not None and p.poll() is None:
        return p

    stop_engine()
    ensure_engine_installed(rt, engine)
    rt.set_state(state="loading", engine=engine, loading_started=time.time(), main_ts=time.time())
    rt.write_hb()

    spec = ENGINES[engine]
    env = dict(os.environ, PYTHONUNBUFFERED="1", MPLBACKEND="Agg", HF_HUB_DISABLE_IMPLICIT_TOKEN="1")
    for k in ("HF_TOKEN", "HUGGING_FACE_HUB_TOKEN", "HUGGINGFACE_HUB_TOKEN"):
        env.pop(k, None)
    if engine == "qwen3_tts" and init_variant:
        env["QWEN_INIT_VARIANT"] = init_variant

    err_buf: list = []
    proc = subprocess.Popen(
        [spec["py"], "-u", spec["script"]],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
        env=env,
        cwd="/content",
    )
    threading.Thread(target=_drain_stderr, args=(proc.stderr, err_buf), daemon=True).start()

    t0 = time.time()
    ready_obj = None
    assert proc.stdout is not None
    while time.time() - t0 < 900:
        if proc.poll() is not None:
            break
        ln = proc.stdout.readline()
        if not ln:
            time.sleep(0.1)
            continue
        s = ln.strip()
        if s.startswith(READY_MARK):
            ready_obj = json.loads(s[len(READY_MARK):])
            break
        log(f"[{engine}] {s}")

    if not ready_obj:
        stop_engine()
        raise RuntimeError(f"启动语音引擎 {engine} 失败：\n" + "\n".join(err_buf[-30:]))

    load_s = ready_obj.get("load_s", round(time.time() - t0, 1))
    log(f"语音引擎 {engine} 已常驻就绪（{load_s}s, pid={proc.pid}）")
    _ACTIVE["engine"] = engine
    _ACTIVE["proc"] = proc
    _ACTIVE["stderr_tail"] = err_buf
    rt.set_state(state="running", engine=engine, loading_started=None, load_s=load_s, main_ts=time.time())
    rt.write_hb()
    return proc


def request_engine(proc: subprocess.Popen, payload: Dict[str, Any]) -> Dict[str, Any]:
    assert proc.stdin is not None and proc.stdout is not None
    proc.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n")
    proc.stdin.flush()
    while True:
        if proc.poll() is not None:
            err_tail = "\n".join((_ACTIVE.get("stderr_tail") or [])[-30:])
            stop_engine()
            raise RuntimeError(f"语音引擎子进程意外退出：\n{err_tail}")
        ln = proc.stdout.readline()
        if not ln:
            time.sleep(0.05)
            continue
        s = ln.strip()
        if s.startswith(RES_MARK):
            return json.loads(s[len(RES_MARK):])
        log(f"[engine] {s}")


def normalize_ref_wav(src_path: str, work_dir: str) -> str:
    dst = os.path.join(work_dir, "ref_norm_24k.wav")
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-i", src_path, "-ac", "1", "-ar", "24000", "-c:a", "pcm_s16le", dst],
        check=True, timeout=60,
    )
    return dst


def process_job(rt: WorkerRuntime, d: str, job: Dict[str, Any], jl: JobLog) -> Dict[str, Any]:
    engine = job.get("engine") or ("cosyvoice3" if job.get("ref_audio") else "qwen3_tts")
    if engine not in ENGINES:
        raise JobError(f"不支持的语音引擎：{engine!r}")
    text = (job.get("text") or "").strip()
    if not text:
        raise JobError("text（合成台词）不能为空")

    ref_fn = job.get("ref_audio")
    ref_text = (job.get("ref_text") or "").strip()
    instruct = (job.get("instruct") or "").strip()
    language = (job.get("language") or "Chinese").strip()
    speed = float(job.get("speed") if job.get("speed") is not None else 1.0)
    seeds = job.get("seeds") or [1007, 2007]
    params = job.get("params") or {}

    if engine in ("cosyvoice3", "voxcpm2") and not ref_fn:
        raise JobError(f"{engine} 需要提供 ref_audio（参考干声音频）")
    if engine == "cosyvoice3" and not (ref_text or instruct):
        raise JobError("cosyvoice3 需要提供 ref_text（零样本克隆）或 instruct（指令合成）")
    if engine == "qwen3_tts" and not ref_fn and not instruct:
        raise JobError("qwen3_tts 无参考音时需提供 instruct（音色与情绪描述）")

    work_tmp = f"/content/aud_work_{os.path.basename(d)}"
    os.makedirs(work_tmp, exist_ok=True)
    try:
        norm_ref = None
        if ref_fn:
            raw_ref = os.path.join(d, ref_fn)
            if not os.path.isfile(raw_ref):
                raise JobError(f"找不到参考音频：{ref_fn}")
            norm_ref = normalize_ref_wav(raw_ref, work_tmp)

        init_var = ("base" if norm_ref else "voice_design") if engine == "qwen3_tts" else None
        proc = ensure_engine_proc(rt, engine, init_variant=init_var)

        jl.log(f"[{engine}] text={text[:40]!r} seeds={seeds}")
        seed_results = []
        for seed in seeds:
            rt.set_state(seed=seed, seed_started=time.time(), main_ts=time.time())
            rt.write_hb()
            out_fn = f"seed{seed}.wav"
            out_wav = os.path.join(d, out_fn)
            req = {
                "seed": int(seed),
                "text": text,
                "ref_wav": norm_ref,
                "ref_text": ref_text,
                "instruct": instruct,
                "language": language,
                "speed": speed,
                "out_wav": out_wav,
                "cfg": float(job.get("cfg") if job.get("cfg") is not None else params.get("cfg", 2.0)),
                "steps": int(job.get("steps") or params.get("steps") or 15),
                "text_frontend": bool(params.get("text_frontend", True)),
                "prefer_ctrl": bool(params.get("prefer_ctrl", False)),
            }
            res = request_engine(proc, req)
            if not res.get("ok"):
                raise RuntimeError(f"{engine} 种子 {seed} 失败：{res.get('error')}\n{res.get('traceback', '')}")
            res["seed"] = int(seed)
            res["file"] = out_fn
            jl.log(f"[{engine}] 种子 {seed} 完成：{out_fn} (dur={res.get('duration_sec')}s, rms={res.get('rms_dbfs')}dBFS)")
            seed_results.append(res)
    finally:
        shutil.rmtree(work_tmp, ignore_errors=True)

    return {
        "ok": True,
        "engine": engine,
        "text": text,
        "ref_audio": ref_fn,
        "ref_text": ref_text,
        "instruct": instruct,
        "language": language,
        "seeds": seed_results,
    }


def startup(rt: WorkerRuntime) -> None:
    default_eng = "cosyvoice3"
    try:
        if os.path.isfile("/content/READY"):
            default_eng = json.load(open("/content/READY")).get("default_engine") or "cosyvoice3"
    except Exception:
        pass
    if default_eng in ENGINES and os.path.isfile(ENGINES[default_eng]["ok_flag"]):
        ensure_engine_proc(rt, default_eng)
    else:
        rt.set_state(engine=default_eng)


def main() -> int:
    rt = WorkerRuntime(kind="audio", version="aud-1")
    return rt.serve(process_job, startup_fn=startup, shutdown_fn=stop_engine)


if __name__ == "__main__":
    sys.exit(main())
