#!/content/envs/cosyvoice3/bin/python
# -*- coding: utf-8 -*-
"""CosyVoice3 常驻推理子进程：通过 stdin/stdout 单行 JSON 处理多条克隆/指令合成，免重复加载。"""
from __future__ import annotations

import inspect
import json
import math
import os
import random
import sys
import time
import traceback
from typing import Any, Dict

for p in ("/content/CosyVoice", "/content/CosyVoice/third_party/Matcha-TTS"):
    if p not in sys.path:
        sys.path.insert(0, p)

import numpy as np  # noqa: E402
import soundfile as sf  # noqa: E402
import torch  # noqa: E402
from cosyvoice.cli.cosyvoice import AutoModel  # noqa: E402
from cosyvoice.utils.common import set_all_random_seed  # noqa: E402

MODEL_DIR = "/content/models/cosyvoice3/Fun-CosyVoice3-0.5B-2512"
PROMPT_PREFIX = "You are a helpful assistant.<|endofprompt|>"
READY_MARK = "__ENGINE_READY__"
RES_MARK = "__ENGINE_RES__"


def set_seed(seed: int) -> None:
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(seed)
    set_all_random_seed(seed)


def calc_metrics(wav_np: np.ndarray, sr: int) -> Dict[str, Any]:
    arr = np.asarray(wav_np, dtype=np.float32).reshape(-1)
    dur = float(len(arr) / sr) if sr > 0 else 0.0
    rms = float(np.sqrt(np.mean(arr ** 2) + 1e-12)) if arr.size else 0.0
    rms_dbfs = 20.0 * math.log10(max(rms, 1e-9))
    peak = float(np.max(np.abs(arr))) if arr.size else 0.0
    max_sil = 0.0
    win = max(1, int(0.02 * sr))
    n_frames = len(arr) // win
    if n_frames >= 3:
        frames = arr[: n_frames * win].reshape(n_frames, win)
        frame_rms = np.sqrt(np.mean(frames ** 2, axis=1) + 1e-12)
        speech = (20.0 * np.log10(frame_rms)) > -40.0
        if np.any(speech):
            first = int(np.argmax(speech))
            last = int(len(speech) - 1 - np.argmax(speech[::-1]))
            cur = 0
            best = 0
            for is_sil in ~speech[first : last + 1]:
                if is_sil:
                    cur += 1
                    best = max(best, cur)
                else:
                    cur = 0
            max_sil = round(best * 0.02, 3)
    return {
        "duration_sec": round(dur, 3),
        "rms": round(rms, 6),
        "rms_dbfs": round(rms_dbfs, 2),
        "peak": round(peak, 4),
        "max_internal_silence_sec": max_sil,
    }


def synth_one(
    model: Any,
    *,
    text: str,
    ref_wav: str,
    ref_text: str,
    instruct: str,
    speed: float,
    text_frontend: bool,
    seed: int,
) -> tuple[np.ndarray, float, str]:
    set_seed(seed)
    if torch.cuda.is_available():
        torch.cuda.synchronize()
    t0 = time.time()

    chunks = []
    if instruct and not ref_text and hasattr(model, "inference_instruct2"):
        mode = "instruct2"
        sig = inspect.signature(model.inference_instruct2).parameters
        kw: Dict[str, Any] = {
            "tts_text": text,
            "instruct_text": PROMPT_PREFIX + instruct if "<|endofprompt|>" not in instruct else instruct,
            "stream": False,
            "speed": speed,
            "text_frontend": text_frontend,
        }
        if "prompt_wav" in sig:
            kw["prompt_wav"] = ref_wav
        elif "prompt_speech_16k" in sig:
            kw["prompt_speech_16k"] = ref_wav
        for seg in model.inference_instruct2(**kw):
            chunks.append(seg["tts_speech"].detach().cpu().float())
    else:
        mode = "zero_shot"
        sig = inspect.signature(model.inference_zero_shot).parameters
        full_prompt = ref_text if "<|endofprompt|>" in ref_text else f"{PROMPT_PREFIX}{ref_text}"
        kw = {
            "tts_text": text,
            "prompt_text": full_prompt,
            "stream": False,
            "speed": speed,
            "text_frontend": text_frontend,
        }
        if "prompt_wav" in sig:
            kw["prompt_wav"] = ref_wav
        elif "prompt_speech_16k" in sig:
            kw["prompt_speech_16k"] = ref_wav
        if "zero_shot_spk_id" in sig:
            kw["zero_shot_spk_id"] = ""
        for seg in model.inference_zero_shot(**kw):
            chunks.append(seg["tts_speech"].detach().cpu().float())

    if torch.cuda.is_available():
        torch.cuda.synchronize()
    elapsed = time.time() - t0
    if not chunks:
        raise RuntimeError("CosyVoice3 返回空音频")
    full = torch.cat(chunks, dim=1) if len(chunks) > 1 else chunks[0]
    wav_np = full.squeeze().numpy()
    if wav_np.ndim > 1:
        wav_np = wav_np[0]
    return wav_np.astype(np.float32, copy=False), elapsed, mode


def main() -> int:
    t0 = time.time()
    model = AutoModel(model_dir=MODEL_DIR, load_trt=False, load_vllm=False, fp16=False)
    sr = int(model.sample_rate)
    print(READY_MARK + json.dumps({"engine": "cosyvoice3", "sample_rate": sr, "load_s": round(time.time() - t0, 2)}), flush=True)

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            if req.get("cmd") == "quit":
                return 0
            wav_np, elapsed, mode = synth_one(
                model,
                text=req["text"],
                ref_wav=req["ref_wav"],
                ref_text=req.get("ref_text") or "",
                instruct=req.get("instruct") or "",
                speed=float(req.get("speed", 1.0)),
                text_frontend=bool(req.get("text_frontend", True)),
                seed=int(req["seed"]),
            )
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
