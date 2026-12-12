# -*- coding: utf-8 -*-
"""MiniMax-H3 ComfyUI API 调用与抽帧预览辅助模块（VM 端运行）。"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import time
import urllib.error
import urllib.request
from typing import Any, Callable, Dict, List, Optional

COMFY_API = "http://127.0.0.1:8188"


def comfy_alive() -> bool:
    try:
        with urllib.request.urlopen(f"{COMFY_API}/system_stats", timeout=4) as r:
            return r.status == 200
    except Exception:
        return False


def free_comfy_vram() -> None:
    if not comfy_alive():
        return
    try:
        req = urllib.request.Request(
            f"{COMFY_API}/free",
            data=json.dumps({"unload_models": True, "free_memory": True}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        urllib.request.urlopen(req, timeout=15).read()
    except Exception:
        pass


def make_video_strip(mp4_path: str, preview_path: str) -> Dict[str, Any]:
    """用 ffprobe 量时长与分辨率，抽首/中/尾三帧横拼成预览图供本地 sheet.png 使用。"""
    info: Dict[str, Any] = {}
    try:
        pr = subprocess.run(
            [
                "ffprobe", "-v", "error",
                "-select_streams", "v:0",
                "-show_entries", "stream=width,height,nb_frames",
                "-show_entries", "format=duration",
                "-of", "json", mp4_path,
            ],
            capture_output=True, text=True, timeout=20,
        )
        meta = json.loads(pr.stdout or "{}")
        dur = float((meta.get("format") or {}).get("duration") or 0.0)
        st = (meta.get("streams") or [{}])[0]
        info["duration_sec"] = round(dur, 2)
        if st.get("width"):
            info["width"] = int(st["width"])
        if st.get("height"):
            info["height"] = int(st["height"])
    except Exception:
        dur = 3.0

    tmp_dir = mp4_path + "_frames"
    os.makedirs(tmp_dir, exist_ok=True)
    try:
        from PIL import Image
        marks = [max(0.0, dur * r) for r in (0.08, 0.5, 0.9)] if dur > 0.3 else [0.0]
        thumbs = []
        for idx, t_sec in enumerate(marks):
            fp = os.path.join(tmp_dir, f"f{idx}.jpg")
            subprocess.run(
                ["ffmpeg", "-y", "-loglevel", "error", "-ss", f"{t_sec:.2f}", "-i", mp4_path, "-frames:v", "1", fp],
                check=False, timeout=20,
            )
            if os.path.isfile(fp):
                im = Image.open(fp).convert("RGB")
                h = 256
                w = max(128, round(im.width * h / max(1, im.height)))
                thumbs.append(im.resize((w, h), Image.LANCZOS))
        if thumbs:
            gap = 4
            cw = sum(t.width for t in thumbs) + gap * (len(thumbs) - 1)
            canvas = Image.new("RGB", (cw, 256), (20, 20, 20))
            x = 0
            for t in thumbs:
                canvas.paste(t, (x, 0))
                x += t.width + gap
            canvas.save(preview_path, quality=88)
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)
    return info


def run_h3_seed(
    *,
    prompt: str,
    out_mp4: str,
    seed: int,
    first_img: Optional[str] = None,
    last_img: Optional[str] = None,
    ref_imgs: Optional[List[str]] = None,
    sec: float = 5.0,
    width: int = 1376,
    height: int = 768,
    steps: Optional[int] = None,
    lora_strength: float = 1.0,
    easycache: float = 0.0,
    sampler: str = "euler",
    sched: str = "beta",
    on_tick: Optional[Callable[[], None]] = None,
) -> Dict[str, Any]:
    refs = list(ref_imgs or [])
    is_ref = bool(refs)
    eff_steps = int(steps if steps is not None else (4 if is_ref else 8))
    lora_name = (
        "minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors"
        if is_ref
        else "minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors"
    )
    unet_name = (
        "minimax_h3_ref2va_pruned_int8_convrot.safetensors"
        if is_ref
        else "minimax_h3_fl2va_pruned_int8_convrot.safetensors"
    )

    n_raw = max(5, round(float(sec) * 24))
    length = n_raw + (5 - n_raw % 17) % 17

    inp_dir = "/content/ComfyUI/input"
    os.makedirs(inp_dir, exist_ok=True)
    tag = f"{os.path.splitext(os.path.basename(out_mp4))[0]}_{int(time.time() * 1000) % 100000}"

    def stage_img(src_path: str, slot: str) -> str:
        ext = os.path.splitext(src_path)[1] or ".png"
        dst_name = f"{tag}_{slot}{ext}"
        shutil.copy2(src_path, os.path.join(inp_dir, dst_name))
        return dst_name

    g: Dict[str, Any] = {
        "unet": {"class_type": "UNETLoader", "inputs": {"unet_name": unet_name, "weight_dtype": "default"}},
        "lora": {"class_type": "LoraLoaderModelOnly", "inputs": {"model": ["unet", 0], "lora_name": lora_name, "strength_model": float(lora_strength)}},
        "clip": {"class_type": "CLIPLoader", "inputs": {"clip_name": "qwen3vl_32b_minimax_h3_int8_convrot.safetensors", "type": "minimax", "device": "default"}},
        "vae": {"class_type": "VAELoader", "inputs": {"vae_name": "minimax_h3_video_vae_fp16.safetensors"}},
        "noise": {"class_type": "RandomNoise", "inputs": {"noise_seed": int(seed)}},
        "sampler": {"class_type": "KSamplerSelect", "inputs": {"sampler_name": sampler}},
        "sched": {"class_type": "BasicScheduler", "inputs": {"model": ["lora", 0], "scheduler": sched, "steps": eff_steps, "denoise": 1.0}},
        "guider": {"class_type": "BasicGuider", "inputs": {"model": ["lora", 0], "conditioning": ["i2v", 0]}},
        "sca": {"class_type": "SamplerCustomAdvanced", "inputs": {"noise": ["noise", 0], "guider": ["guider", 0], "sampler": ["sampler", 0], "sigmas": ["sched", 0], "latent_image": ["i2v", 1]}},
        "dec": {"class_type": "VAEDecode", "inputs": {"samples": ["sca", 0], "vae": ["vae", 0]}},
        "save": {"class_type": "SaveImage", "inputs": {"images": ["dec", 0], "filename_prefix": f"h3frames/{tag}"}},
    }

    if easycache and float(easycache) > 0:
        g["ec"] = {
            "class_type": "EasyCache",
            "inputs": {"model": ["lora", 0], "reuse_threshold": float(easycache), "start_percent": 0.15, "end_percent": 0.95, "verbose": False},
        }
        g["sched"]["inputs"]["model"] = ["ec", 0]
        g["guider"]["inputs"]["model"] = ["ec", 0]

    if is_ref:
        g["i2v"] = {
            "class_type": "MiniMaxH3ReferenceToVideo",
            "inputs": {"clip": ["clip", 0], "vae": ["vae", 0], "prompt": prompt, "width": int(width), "height": int(height), "length": length, "ref_image_size": "match"},
        }
        for i, rpath in enumerate(refs):
            g[f"ref{i}"] = {"class_type": "LoadImage", "inputs": {"image": stage_img(rpath, f"r{i}")}}
            g["i2v"]["inputs"][f"ref_images.ref_image_{i}"] = [f"ref{i}", 0]
    else:
        if not first_img:
            raise ValueError("h3 首帧法缺少 first_img")
        g["img1"] = {"class_type": "LoadImage", "inputs": {"image": stage_img(first_img, "first")}}
        g["i2v"] = {
            "class_type": "MiniMaxH3ImageToVideo",
            "inputs": {"clip": ["clip", 0], "vae": ["vae", 0], "prompt": prompt, "width": int(width), "height": int(height), "length": length, "first_frame": ["img1", 0]},
        }
        if last_img:
            g["img2"] = {"class_type": "LoadImage", "inputs": {"image": stage_img(last_img, "last")}}
            g["i2v"]["inputs"]["last_frame"] = ["img2", 0]

    t0 = time.time()
    req = urllib.request.Request(
        f"{COMFY_API}/prompt",
        data=json.dumps({"prompt": g}).encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )
    try:
        pid = json.loads(urllib.request.urlopen(req, timeout=30).read().decode("utf-8"))["prompt_id"]
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")[:2000]
        raise RuntimeError(f"ComfyUI 提交失败 ({e.code})：{body}")

    imgs = None
    while True:
        time.sleep(1.0)
        if on_tick:
            on_tick()
        with urllib.request.urlopen(f"{COMFY_API}/history/{pid}", timeout=15) as hr:
            hist = json.loads(hr.read().decode("utf-8"))
        if pid in hist:
            st = hist[pid].get("status") or {}
            if st.get("status_str") != "success":
                raise RuntimeError(f"ComfyUI 推理失败：{json.dumps(st, ensure_ascii=False)[:2000]}")
            imgs = hist[pid]["outputs"]["save"]["images"]
            break
        if time.time() - t0 > 2400:
            raise RuntimeError("ComfyUI 单个种子推理超过 40 分钟超时")

    frame_dir = os.path.join("/content/ComfyUI/output", imgs[0]["subfolder"])
    os.makedirs(os.path.dirname(out_mp4), exist_ok=True)
    lst_path = os.path.join(frame_dir, f"{tag}_list.txt")
    try:
        with open(lst_path, "w", encoding="utf-8") as f:
            for im in imgs:
                fp = os.path.join(frame_dir, im["filename"])
                f.write(f"file '{fp}'\nduration {1 / 24:.8f}\n")
        subprocess.run(
            [
                "ffmpeg", "-y", "-loglevel", "error",
                "-f", "concat", "-safe", "0", "-i", lst_path,
                "-r", "24", "-c:v", "libx264", "-crf", "16", "-pix_fmt", "yuv420p",
                out_mp4,
            ],
            check=True, timeout=180,
        )
    finally:
        for im in imgs:
            try:
                os.remove(os.path.join(frame_dir, im["filename"]))
            except OSError:
                pass
        try:
            os.remove(lst_path)
        except OSError:
            pass

    elapsed = round(time.time() - t0, 2)
    return {
        "seed": int(seed),
        "ok": True,
        "frames": len(imgs),
        "steps": eff_steps,
        "method": "ref" if is_ref else "frames",
        "total_s": elapsed,
        "bytes": os.path.getsize(out_mp4),
    }
