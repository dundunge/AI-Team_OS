#!/content/envs/voxcpm2/bin/python
# -*- coding: utf-8 -*-
"""VoxCPM2 常驻推理子进程：支持续写克隆（ref_wav + ref_text）与情绪可控克隆（ref_wav + (instruct)text）。"""
from __future__ import annotations

import inspect
import json
import math
import os
import sys
import time
import traceback
from typing import Any, Dict

import numpy as np
import soundfile as sf
import torch
from voxcpm import VoxCPM

MODEL_DIR = "/content/models/voxcpm2"
READY_MARK = "__ENGINE_READY__"
RES_MARK = "__ENGINE_RES__"


def calc_metrics(wav_np: np.ndarray, sr: int) -> Dict[str, Any]:
    arr = np.asarray(wav_np, dtype=np.float32).reshape(-1)
    dur = float(len(arr) / sr) if sr > 0 else 0.0
    rms = float(np.sqrt(np.mean(arr ** 2) + 1e-12)) if arr.size else 0.0
    rms_dbfs = 20.0 * math.log10(max(rms, 1e-9))
    peak = float(np.max(np.abs(arr))) if arr.size else 0.0
    return {
        "duration_sec": round(dur, 3),
        "rms": round(rms, 6),
        "rms_dbfs": round(rms_dbfs, 2),
        "peak": round(peak, 4),
    }


def ensure_mono(wav: Any) -> np.ndarray:
    arr = np.asarray(wav, dtype=np.float32)
    if arr.ndim == 2:
        arr = arr.mean(axis=1) if arr.shape[1] <= 8 else arr.mean(axis=0)
    return arr.reshape(-1)


def main() -> int:
    t0 = time.time()
    try:
        model = VoxCPM.from_pretrained(MODEL_DIR, load_denoiser=False, local_files_only=True, optimize=True)
    except Exception:
        model = VoxCPM.from_pretrained(MODEL_DIR, load_denoiser=False, local_files_only=True, optimize=False)
    sr = int(model.tts_model.sample_rate)
    has_seed = "seed" in inspect.signature(model._generate).parameters
    print(READY_MARK + json.dumps({"engine": "voxcpm2", "sample_rate": sr, "load_s": round(time.time() - t0, 2)}), flush=True)

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            if req.get("cmd") == "quit":
                return 0
            seed = int(req["seed"])
            np.random.seed(seed)
            torch.manual_seed(seed)
            if torch.cuda.is_available():
                torch.cuda.manual_seed_all(seed)

            text = req["text"]
            ref_wav = req["ref_wav"]
            ref_text = (req.get("ref_text") or "").strip()
            instruct = (req.get("instruct") or "").strip()
            cfg = float(req.get("cfg", 2.0))
            steps = int(req.get("steps", 15))

            if instruct and not ref_text:
                mode = "controllable_clone"
                eff_text = text if text.startswith("(") else f"({instruct}){text}"
                kw: Dict[str, Any] = dict(
                    text=eff_text,
                    prompt_wav_path=None,
                    prompt_text=None,
                    reference_wav_path=ref_wav,
                    cfg_value=cfg,
                    inference_timesteps=steps,
                    normalize=False,
                    denoise=False,
                )
            elif instruct and req.get("prefer_ctrl"):
                mode = "controllable_clone"
                eff_text = text if text.startswith("(") else f"({instruct}){text}"
                kw = dict(
                    text=eff_text,
                    prompt_wav_path=None,
                    prompt_text=None,
                    reference_wav_path=ref_wav,
                    cfg_value=cfg,
                    inference_timesteps=steps,
                    normalize=False,
                    denoise=False,
                )
            else:
                mode = "continuation_clone"
                kw = dict(
                    text=text,
                    prompt_wav_path=ref_wav,
                    prompt_text=ref_text or None,
                    reference_wav_path=None if ref_text else ref_wav,
                    cfg_value=cfg,
                    inference_timesteps=steps,
                    normalize=False,
                    denoise=False,
                )
            if has_seed:
                kw["seed"] = seed

            ts0 = time.time()
            wav_np = ensure_mono(model.generate(**kw))
            elapsed = time.time() - ts0
            out_wav = req["out_wav"]
            sf.write(out_wav, wav_np, sr, subtype="PCM_16")
            m = calc_metrics(wav_np, sr)
            print(RES_MARK + json.dumps({
                "ok": True,
                "mode": mode,
                "sample_rate": sr,
                "total_s": round(elapsed, 3),
                "bytes": os.path.getsize(out_wav),
                **m,
            }), flush=True)
        except Exception as e:
            print(RES_MARK + json.dumps({
                "ok": False,
                "error": repr(e),
                "traceback": traceback.format_exc()[-2000:],
            }), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
