#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Colab VM 生视频与口型同步常驻排队工人。

支持引擎：
  - h3：MiniMax-H3（ComfyUI 首尾帧图生视频 / 多参考图生视频）
  - latentsync：ByteDance LatentSync 1.6（口型同步，独立 /content/envs/latentsync 环境）
切换 latentsync 前自动通过 ComfyUI /free 释放显存；缺失对应环境/权重时自动按需补装。
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
from typing import Any, Dict, List, Optional

sys.path.insert(0, "/content/cq")
from h3_runner import comfy_alive, free_comfy_vram, make_video_strip, run_h3_seed  # noqa: E402
from worker_runtime import JobError, JobLog, WorkerRuntime, log  # noqa: E402

_COMFY_PROC: Dict[str, Optional[subprocess.Popen]] = {"proc": None}


def ensure_setup(rt: WorkerRuntime, engine: str) -> None:
    if engine == "h3" and os.path.isfile("/content/models/minimax_h3/.ok") and os.path.isdir("/content/ComfyUI"):
        return
    if engine == "latentsync" and os.path.isfile("/content/envs/latentsync/.ok") and os.path.isfile("/content/LatentSync/checkpoints/.ok"):
        return
    log(f"按需补装视频子引擎：{engine} ...")
    rt.set_state(state="loading", engine=engine, loading_started=time.time(), main_ts=time.time())
    rt.write_hb()
    env = dict(os.environ, VIDEO_ENGINE=engine, ONLY_SETUP="1")
    r = subprocess.run(["bash", "/content/cq/setup_vm.sh"], env=env, capture_output=True, text=True, timeout=3600)
    if r.returncode != 0:
        tail = "\n".join((r.stdout + "\n" + r.stderr).splitlines()[-35:])
        raise RuntimeError(f"补装 {engine} 失败（rc={r.returncode}）：\n{tail}")


def ensure_comfy_running(rt: WorkerRuntime) -> None:
    ensure_setup(rt, "h3")
    if comfy_alive():
        rt.set_state(engine="h3")
        return
    rt.set_state(state="loading", engine="h3", loading_started=time.time(), main_ts=time.time())
    rt.write_hb()
    cmd = [sys.executable, "main.py", "--listen", "127.0.0.1", "--port", "8188"]
    if os.path.isfile("/content/ComfyUI/.sage_ok"):
        cmd.append("--use-sage-attention")
    log_f = open("/content/comfy.log", "ab")
    env = dict(os.environ, PYTHONUNBUFFERED="1", MPLBACKEND="Agg")
    p = subprocess.Popen(
        cmd, cwd="/content/ComfyUI", stdout=log_f, stderr=subprocess.STDOUT,
        stdin=subprocess.DEVNULL, env=env, start_new_session=True,
    )
    _COMFY_PROC["proc"] = p
    t0 = time.time()
    while time.time() - t0 < 300:
        if comfy_alive():
            elapsed = round(time.time() - t0, 1)
            log(f"ComfyUI 已就绪（{elapsed}s, pid={p.pid}）")
            rt.set_state(state="running", engine="h3", loading_started=None, load_s=elapsed, main_ts=time.time())
            rt.write_hb()
            return
        if p.poll() is not None:
            break
        time.sleep(2)
    tail_txt = ""
    try:
        tail_txt = "\n".join(open("/content/comfy.log", encoding="utf-8", errors="replace").read().splitlines()[-35:])
    except Exception:
        pass
    raise RuntimeError(f"ComfyUI 启动失败：\n{tail_txt}")


def stop_comfy() -> None:
    p = _COMFY_PROC.get("proc")
    if p is not None and p.poll() is None:
        try:
            p.terminate()
            p.wait(timeout=10)
        except Exception:
            try:
                p.kill()
            except Exception:
                pass
    _COMFY_PROC["proc"] = None


def run_latentsync_job(rt: WorkerRuntime, d: str, job: Dict[str, Any], jl: JobLog) -> Dict[str, Any]:
    ensure_setup(rt, "latentsync")
    free_comfy_vram()
    rt.set_state(state="running", engine="latentsync", loading_started=None, main_ts=time.time())
    rt.write_hb()

    vid_fn = job.get("video")
    aud_fn = job.get("audio")
    if not vid_fn or not os.path.isfile(os.path.join(d, vid_fn)):
        raise JobError(f"找不到输入视频：{vid_fn!r}")
    if not aud_fn or not os.path.isfile(os.path.join(d, aud_fn)):
        raise JobError(f"找不到输入音频：{aud_fn!r}")

    params = job.get("params") or {}
    steps = int(job.get("steps") or params.get("steps") or 20)
    cfg = float(job.get("cfg") if job.get("cfg") is not None else params.get("cfg", 1.5))
    seeds = job.get("seeds") or [1247]

    work_tmp = f"/content/ls_work_{os.path.basename(d)}"
    os.makedirs(work_tmp, exist_ok=True)
    try:
        in_vid_25 = os.path.join(work_tmp, "in_25fps.mp4")
        in_wav = os.path.join(work_tmp, "in_audio.wav")
        subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error", "-i", os.path.join(d, vid_fn),
             "-r", "25", "-c:v", "libx264", "-crf", "16", "-pix_fmt", "yuv420p", "-an", in_vid_25],
            check=True, timeout=180,
        )
        subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error", "-i", os.path.join(d, aud_fn),
             "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", in_wav],
            check=True, timeout=120,
        )

        ls_env = dict(
            os.environ,
            USE_TF="0", USE_JAX="0", USE_FLAX="0", USE_TORCH="1",
            TF_CPP_MIN_LOG_LEVEL="3", MPLBACKEND="Agg",
        )
        seed_results = []
        for seed in seeds:
            rt.set_state(seed=seed, seed_started=time.time(), main_ts=time.time())
            rt.write_hb()
            t0 = time.time()
            out_fn = f"seed{seed}.mp4"
            out_mp4 = os.path.join(d, out_fn)
            seed_tmp = os.path.join(work_tmp, f"s_{seed}")
            r = subprocess.run(
                [
                    "/content/envs/latentsync/bin/python", "-m", "scripts.inference",
                    "--unet_config_path", "configs/unet/stage2_512.yaml",
                    "--inference_ckpt_path", "checkpoints/latentsync_unet.pt",
                    "--inference_steps", str(steps),
                    "--guidance_scale", str(cfg),
                    "--enable_deepcache",
                    "--seed", str(seed),
                    "--video_path", in_vid_25,
                    "--audio_path", in_wav,
                    "--video_out_path", out_mp4,
                    "--temp_dir", seed_tmp,
                ],
                cwd="/content/LatentSync",
                env=ls_env,
                capture_output=True, text=True, timeout=1800,
            )
            if r.returncode != 0 or not os.path.isfile(out_mp4):
                err_tail = "\n".join((r.stdout[-1500:] + "\n" + r.stderr[-2500:]).splitlines()[-30:])
                raise RuntimeError(f"LatentSync 种子 {seed} 失败（rc={r.returncode}）：\n{err_tail}")

            pv_info = make_video_strip(out_mp4, os.path.join(d, f"seed{seed}_preview.jpg"))
            elapsed = round(time.time() - t0, 2)
            jl.log(f"[latentsync] 种子 {seed} 完成：{out_fn} ({elapsed}s)")
            seed_results.append({
                "seed": int(seed),
                "ok": True,
                "file": out_fn,
                "steps": steps,
                "cfg": cfg,
                "bytes": os.path.getsize(out_mp4),
                "total_s": elapsed,
                **pv_info,
            })
    finally:
        shutil.rmtree(work_tmp, ignore_errors=True)

    return {
        "ok": True,
        "engine": "latentsync",
        "video": vid_fn,
        "audio": aud_fn,
        "seeds": seed_results,
    }


def run_h3_job(rt: WorkerRuntime, d: str, job: Dict[str, Any], jl: JobLog) -> Dict[str, Any]:
    ensure_comfy_running(rt)
    prompt = (job.get("prompt") or "").strip()
    if not prompt:
        raise JobError("h3 视频生成 prompt 不能为空")
    first_fn = job.get("first")
    last_fn = job.get("last")
    ref_fns: List[str] = list(job.get("refs") or [])
    if bool(first_fn) == bool(ref_fns):
        raise JobError("h3 必须二选一提供 first（首帧法）或 refs（1～3 张参考图法）")
    first_p = os.path.join(d, first_fn) if first_fn else None
    last_p = os.path.join(d, last_fn) if last_fn else None
    ref_ps = [os.path.join(d, x) for x in ref_fns]
    for p in ([first_p] if first_p else []) + ([last_p] if last_p else []) + ref_ps:
        if not os.path.isfile(p):
            raise JobError(f"输入图片不存在：{os.path.basename(p)}")

    params = job.get("params") or {}
    sec = float(job.get("sec") or params.get("sec") or 5.0)
    width = int(job.get("width") or params.get("width") or 1376)
    height = int(job.get("height") or params.get("height") or 768)
    steps = job.get("steps") or params.get("steps")
    lora_strength = float(params.get("lora_strength", 1.0))
    easycache = float(params.get("easycache", 0.0))
    seeds = job.get("seeds") or [1001, 2002]

    jl.log(f"[h3] 模式={'ref' if ref_ps else 'frames'} {width}x{height} sec={sec}s seeds={seeds}")
    seed_results = []
    for seed in seeds:
        rt.set_state(seed=seed, seed_started=time.time(), main_ts=time.time())
        rt.write_hb()
        out_fn = f"seed{seed}.mp4"
        out_mp4 = os.path.join(d, out_fn)
        r = run_h3_seed(
            prompt=prompt,
            out_mp4=out_mp4,
            seed=int(seed),
            first_img=first_p,
            last_img=last_p,
            ref_imgs=ref_ps,
            sec=sec,
            width=width,
            height=height,
            steps=int(steps) if steps is not None else None,
            lora_strength=lora_strength,
            easycache=easycache,
            on_tick=lambda: rt.set_state(main_ts=time.time()),
        )
        pv_info = make_video_strip(out_mp4, os.path.join(d, f"seed{seed}_preview.jpg"))
        r.update({"file": out_fn, **pv_info})
        jl.log(f"[h3] 种子 {seed} 完成：{out_fn} ({r['frames']} 帧, {r['total_s']}s)")
        seed_results.append(r)

    return {
        "ok": True,
        "engine": "h3",
        "prompt": prompt,
        "first": first_fn,
        "last": last_fn,
        "refs": ref_fns,
        "seeds": seed_results,
    }


def process_job(rt: WorkerRuntime, d: str, job: Dict[str, Any], jl: JobLog) -> Dict[str, Any]:
    engine = job.get("engine") or ("latentsync" if job.get("video") else "h3")
    if engine == "h3":
        return run_h3_job(rt, d, job, jl)
    if engine == "latentsync":
        return run_latentsync_job(rt, d, job, jl)
    raise JobError(f"不支持的视频引擎：{engine!r}")


def startup(rt: WorkerRuntime) -> None:
    default_eng = "h3"
    try:
        if os.path.isfile("/content/READY"):
            default_eng = json.load(open("/content/READY")).get("default_engine") or "h3"
    except Exception:
        pass
    if default_eng == "h3" and os.path.isfile("/content/models/minimax_h3/.ok"):
        ensure_comfy_running(rt)
    else:
        rt.set_state(engine=default_eng)


def main() -> int:
    rt = WorkerRuntime(kind="video", version="vid-1")
    return rt.serve(process_job, startup_fn=startup, shutdown_fn=stop_comfy)


if __name__ == "__main__":
    sys.exit(main())
