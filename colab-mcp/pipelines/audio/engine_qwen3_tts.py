#!/content/envs/qwen3_tts/bin/python
# -*- coding: utf-8 -*-
"""Qwen3-TTS 常驻推理子进程：按请求自动加载或切换 VoiceDesign（捏嗓音）与 Base（零样本克隆）。"""
from __future__ import annotations

import gc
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
from qwen_tts import Qwen3TTSModel

VD_DIR = "/content/models/qwen3_tts/Qwen3-TTS-12Hz-1.7B-VoiceDesign"
BASE_DIR = "/content/models/qwen3_tts/Qwen3-TTS-12Hz-1.7B-Base"
READY_MARK = "__ENGINE_READY__"
RES_MARK = "__ENGINE_RES__"

_STATE: Dict[str, Any] = {"variant": None, "model": None}


def _dtype() -> torch.dtype:
    if torch.cuda.is_available() and torch.cuda.is_bf16_supported():
        return torch.bfloat16
    return torch.float16


def get_model(variant: str) -> Any:
    if _STATE["variant"] == variant and _STATE["model"] is not None:
        return _STATE["model"]
    if _STATE["model"] is not None:
        _STATE["model"] = None
        _STATE["variant"] = None
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    path = BASE_DIR if variant == "base" else VD_DIR
    m = Qwen3TTSModel.from_pretrained(
        path,
        device_map="cuda:0",
        dtype=_dtype(),
        attn_implementation="sdpa",
    )
    _STATE["variant"] = variant
    _STATE["model"] = m
    return m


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


def main() -> int:
    t0 = time.time()
    init_var = "base" if os.environ.get("QWEN_INIT_VARIANT") == "base" else "voice_design"
    get_model(init_var)
    print(READY_MARK + json.dumps({"engine": "qwen3_tts", "variant": init_var, "load_s": round(time.time() - t0, 2)}), flush=True)

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            if req.get("cmd") == "quit":
                return 0
            seed = int(req["seed"])
            torch.manual_seed(seed)
            if torch.cuda.is_available():
                torch.cuda.manual_seed_all(seed)

            text = req["text"]
            lang = req.get("language") or "Chinese"
            ref_wav = req.get("ref_wav")
            ref_text = req.get("ref_text") or ""
            instruct = req.get("instruct") or ""

            ts0 = time.time()
            if ref_wav:
                mode = "voice_clone"
                m = get_model("base")
                wavs, sr = m.generate_voice_clone(
                    text=text,
                    language=lang,
                    ref_audio=ref_wav,
                    ref_text=ref_text,
                )
            else:
                mode = "voice_design"
                m = get_model("voice_design")
                wavs, sr = m.generate_voice_design(
                    text=text,
                    language=lang,
                    instruct=instruct or "自然清晰的人声口语表达",
                )
            elapsed = time.time() - ts0
            wav_np = np.asarray(wavs[0], dtype=np.float32).reshape(-1)
            out_wav = req["out_wav"]
            sf.write(out_wav, wav_np, int(sr), subtype="PCM_16")
            metrics = calc_metrics(wav_np, int(sr))
            print(RES_MARK + json.dumps({
                "ok": True,
                "mode": mode,
                "sample_rate": int(sr),
                "total_s": round(elapsed, 3),
                "bytes": os.path.getsize(out_wav),
                **metrics,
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
