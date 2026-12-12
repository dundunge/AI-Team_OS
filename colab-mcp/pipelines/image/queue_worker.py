#!/content/envs/image/bin/python
# -*- coding: utf-8 -*-
"""Colab VM 生图与改图常驻排队工人（运行在 /content/envs/image）。

支持引擎：
  - zimage：Tongyi-MAI/Z-Image-Turbo（Apache-2.0，8 NFE 快速中英文文生图）
  - qwen_edit：Qwen/Qwen-Image-Edit-2511（Apache-2.0，单图/多参考图指令改图，24G/40G 自动 4bit+offload，80G BF16+offload，96G+ BF16 全常驻显存）
同一台机器可混排两种任务：工人优先清空当前已加载引擎的件，切换引擎前先释放显存并按需补拉权重。
"""
from __future__ import annotations

import gc
import inspect
import json
import os
import subprocess
import sys
import time
from typing import Any, Dict, List, Optional

sys.path.insert(0, "/content/cq")
from worker_runtime import JobError, JobLog, WorkerRuntime, log  # noqa: E402

os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")

import torch  # noqa: E402
from PIL import Image, ImageOps, ImageStat  # noqa: E402

ZIMAGE_DIR = "/content/models/z_image_turbo"
QWEN_EDIT_DIR = "/content/models/qwen_image_edit"

_CURRENT: Dict[str, Any] = {"engine": None, "pipe": None}


def _dtype() -> torch.dtype:
    if torch.cuda.is_available() and torch.cuda.is_bf16_supported():
        return torch.bfloat16
    return torch.float16


def _ensure_weights_on_disk(engine: str) -> str:
    target = ZIMAGE_DIR if engine == "zimage" else QWEN_EDIT_DIR
    if os.path.isfile(os.path.join(target, "model_index.json")) and os.path.isdir(os.path.join(target, "transformer")):
        return target
    log(f"本地尚未缓存 {engine} 权重，按需调用 setup_vm.sh 拉取...")
    env = dict(os.environ, IMAGE_ENGINE=engine, ONLY_WEIGHTS="1")
    r = subprocess.run(
        ["bash", "/content/cq/setup_vm.sh"],
        env=env, capture_output=True, text=True, timeout=3600,
    )
    if r.returncode != 0 or not os.path.isfile(os.path.join(target, "model_index.json")):
        tail = "\n".join((r.stdout + "\n" + r.stderr).splitlines()[-35:])
        raise RuntimeError(f"补拉 {engine} 权重失败（rc={r.returncode}）：\n{tail}")
    return target


def _release_cuda_cache() -> None:
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()


def unload_engine() -> None:
    if _CURRENT["pipe"] is not None:
        old = _CURRENT["engine"]
        log(f"释放当前显存模型：{old}")
        _CURRENT["pipe"] = None
        _CURRENT["engine"] = None
        _release_cuda_cache()


def ensure_engine(rt: WorkerRuntime, engine: str) -> Any:
    if _CURRENT["engine"] == engine and _CURRENT["pipe"] is not None:
        return _CURRENT["pipe"]
    unload_engine()
    rt.set_state(state="loading", engine=engine, loading_started=time.time(), main_ts=time.time())
    rt.write_hb()
    t0 = time.time()
    model_dir = _ensure_weights_on_disk(engine)
    dt = _dtype()

    if engine == "zimage":
        from diffusers import ZImagePipeline
        pipe = ZImagePipeline.from_pretrained(model_dir, torch_dtype=dt, low_cpu_mem_usage=False)
        pipe.to("cuda")
    elif engine == "qwen_edit":
        import diffusers
        cls = getattr(diffusers, "QwenImageEditPlusPipeline", None) or getattr(diffusers, "QwenImageEditPipeline")
        free_b, total_b = torch.cuda.mem_get_info() if torch.cuda.is_available() else (0, 0)
        total_gb = total_b / (1024 ** 3)
        if total_gb < 52.0:
            # 24GB L4 / 40GB A100：20B BF16 主干单独占 ~38GB，必须 4-bit NF4 量化 + CPU offload 防 OOM
            from diffusers import BitsAndBytesConfig as DiffusersBitsAndBytesConfig
            from diffusers import PipelineQuantizationConfig
            qcfg = PipelineQuantizationConfig(
                quant_mapping={
                    "transformer": DiffusersBitsAndBytesConfig(
                        load_in_4bit=True,
                        bnb_4bit_compute_dtype=dt,
                        bnb_4bit_quant_type="nf4",
                        llm_int8_skip_modules=["time_text_embed", "img_in"],
                    )
                }
            )
            log(f"[qwen_edit] 显存 {total_gb:.1f} GiB < 52 GiB，启用 4-bit NF4 量化 + model CPU offload")
            pipe = cls.from_pretrained(model_dir, quantization_config=qcfg, torch_dtype=dt)
            pipe.enable_model_cpu_offload()
        elif total_gb < 85.0:
            # 52~85GB（如 H100 80GB）：无损 BF16 + model CPU offload
            log(f"[qwen_edit] 显存 {total_gb:.1f} GiB，启用无损 BF16 + model CPU offload")
            pipe = cls.from_pretrained(model_dir, torch_dtype=dt)
            pipe.enable_model_cpu_offload()
        else:
            # >=85GB（如 G4 RTX PRO 6000 96GB）：全套无损 BF16 直接常驻 GPU，免 offload 搬运开销
            log(f"[qwen_edit] 显存 {total_gb:.1f} GiB >= 85 GiB，启用无损 BF16 全常驻显存")
            pipe = cls.from_pretrained(model_dir, torch_dtype=dt)
            pipe.to("cuda")
    else:
        raise JobError(f"不支持的生图引擎：{engine!r}")

    _CURRENT["engine"] = engine
    _CURRENT["pipe"] = pipe
    elapsed = round(time.time() - t0, 1)
    log(f"引擎 {engine} 加载完毕（{elapsed}s）")
    rt.set_state(state="running", engine=engine, loading_started=None, load_s=elapsed, main_ts=time.time())
    rt.write_hb()
    return pipe


def _round16(v: int) -> int:
    return max(256, min(2048, int(round(v / 16.0)) * 16))


def _save_preview(out_img: Image.Image, path: str, in_imgs: Optional[List[Image.Image]] = None) -> None:
    """生成紧凑预览图供本地拼 sheet.png。改图模式下左拼输入参考、右放输出。"""
    h = 384
    ow = max(128, round(out_img.width * h / max(1, out_img.height)))
    out_thumb = out_img.convert("RGB").resize((ow, h), Image.LANCZOS)
    if not in_imgs:
        out_thumb.save(path, quality=90)
        return
    thumbs = []
    for im in in_imgs[:2]:
        iw = max(96, round(im.width * h / max(1, im.height)))
        thumbs.append(im.convert("RGB").resize((iw, h), Image.LANCZOS))
    gap = 8
    total_w = sum(t.width for t in thumbs) + gap * len(thumbs) + out_thumb.width
    canvas = Image.new("RGB", (total_w, h), (245, 245, 245))
    x = 0
    for t in thumbs:
        canvas.paste(t, (x, 0))
        x += t.width + gap
    canvas.paste(out_thumb, (x, 0))
    canvas.save(path, quality=90)


def process_job(rt: WorkerRuntime, d: str, job: Dict[str, Any], jl: JobLog) -> Dict[str, Any]:
    engine = job.get("engine") or ("qwen_edit" if job.get("images") else "zimage")
    if engine not in ("zimage", "qwen_edit"):
        raise JobError(f"未知生图引擎：{engine!r}")
    prompt = (job.get("prompt") or "").strip()
    if not prompt:
        raise JobError("prompt 不能为空")
    seeds = job.get("seeds") or [1, 2]
    if not isinstance(seeds, list) or not seeds or not all(isinstance(s, int) for s in seeds):
        raise JobError(f"seeds 必须是非空整数列表：{seeds!r}")

    in_imgs: List[Image.Image] = []
    img_names = job.get("images") or []
    if engine == "qwen_edit":
        if not img_names or not 1 <= len(img_names) <= 3:
            raise JobError("qwen_edit 需要 1～3 张输入图片")
        for fn in img_names:
            p = os.path.join(d, fn)
            if not os.path.isfile(p):
                raise JobError(f"找不到输入图片：{fn}")
            im = ImageOps.exif_transpose(Image.open(p)).convert("RGB")
            if max(im.size) > 1536:
                im.thumbnail((1536, 1536), Image.LANCZOS)
            sd = ImageStat.Stat(im).stddev
            if max(sd) < 1.0:
                raise JobError(f"输入图片 {fn} 几乎是纯色，请检查原图")
            in_imgs.append(im)

    pipe = ensure_engine(rt, engine)
    params = job.get("params") or {}
    seed_results = []

    if engine == "zimage":
        w = _round16(int(job.get("width") or params.get("width") or 1024))
        h = _round16(int(job.get("height") or params.get("height") or 1024))
        steps = int(job.get("steps") or params.get("steps") or 9)
        cfg = float(job.get("cfg") if job.get("cfg") is not None else params.get("cfg", 0.0))
        jl.log(f"[zimage] 分辨率 {w}x{h} steps={steps} cfg={cfg} seeds={seeds}")
        for seed in seeds:
            rt.set_state(seed=seed, seed_started=time.time(), main_ts=time.time())
            rt.write_hb()
            t0 = time.time()
            gen = torch.Generator("cuda").manual_seed(int(seed))
            try:
                out = pipe(
                    prompt=prompt,
                    width=w,
                    height=h,
                    num_inference_steps=steps,
                    guidance_scale=cfg,
                    generator=gen,
                ).images[0]
            finally:
                _release_cuda_cache()
            fn = f"seed{seed}.png"
            out_path = os.path.join(d, fn)
            out.save(out_path)
            _save_preview(out, os.path.join(d, f"seed{seed}_preview.jpg"))
            sec = round(time.time() - t0, 2)
            jl.log(f"种子 {seed} 完成：{fn} ({out.width}x{out.height}, {sec}s)")
            seed_results.append({
                "seed": seed, "ok": True, "file": fn,
                "width": out.width, "height": out.height,
                "bytes": os.path.getsize(out_path), "total_s": sec,
            })
    else:
        steps = int(job.get("steps") or params.get("steps") or 28)
        cfg = float(job.get("cfg") if job.get("cfg") is not None else params.get("cfg", 4.0))
        neg = job.get("negative_prompt") if job.get("negative_prompt") is not None else params.get("negative_prompt", " ")
        sig = inspect.signature(pipe.__call__).parameters
        jl.log(f"[qwen_edit] 参考图 {len(in_imgs)} 张 steps={steps} cfg={cfg} seeds={seeds}")
        for seed in seeds:
            rt.set_state(seed=seed, seed_started=time.time(), main_ts=time.time())
            rt.write_hb()
            t0 = time.time()
            gen = torch.Generator("cuda").manual_seed(int(seed))
            call_kw: Dict[str, Any] = {
                "prompt": prompt,
                "num_inference_steps": steps,
                "generator": gen,
            }
            # QwenImageEditPlusPipeline 支持列表输入；单图版 QwenImageEditPipeline 传单张 PIL Image
            cls_name = type(pipe).__name__
            call_kw["image"] = in_imgs if ("Plus" in cls_name and len(in_imgs) > 1) else in_imgs[0]
            if "true_cfg_scale" in sig:
                call_kw["true_cfg_scale"] = cfg
            elif "guidance_scale" in sig:
                call_kw["guidance_scale"] = cfg
            if "negative_prompt" in sig and neg is not None:
                call_kw["negative_prompt"] = neg
            if job.get("width") and "width" in sig:
                call_kw["width"] = _round16(int(job["width"]))
            if job.get("height") and "height" in sig:
                call_kw["height"] = _round16(int(job["height"]))

            try:
                out = pipe(**call_kw).images[0]
            finally:
                _release_cuda_cache()
            fn = f"seed{seed}.png"
            out_path = os.path.join(d, fn)
            out.save(out_path)
            _save_preview(out, os.path.join(d, f"seed{seed}_preview.jpg"), in_imgs=in_imgs)
            sec = round(time.time() - t0, 2)
            jl.log(f"种子 {seed} 完成：{fn} ({out.width}x{out.height}, {sec}s)")
            seed_results.append({
                "seed": seed, "ok": True, "file": fn,
                "width": out.width, "height": out.height,
                "bytes": os.path.getsize(out_path), "total_s": sec,
            })

    return {
        "ok": True,
        "engine": engine,
        "prompt": prompt,
        "images": img_names,
        "seeds": seed_results,
    }


def startup(rt: WorkerRuntime) -> None:
    default_eng = None
    try:
        if os.path.isfile("/content/READY"):
            default_eng = json.load(open("/content/READY")).get("default_engine")
    except Exception:
        pass
    if default_eng == "qwen_edit" and os.path.isfile(os.path.join(QWEN_EDIT_DIR, "model_index.json")):
        ensure_engine(rt, "qwen_edit")
    elif os.path.isfile(os.path.join(ZIMAGE_DIR, "model_index.json")):
        ensure_engine(rt, "zimage")


def main() -> int:
    rt = WorkerRuntime(kind="image", version="img-1")
    return rt.serve(process_job, startup_fn=startup, shutdown_fn=unload_engine)


if __name__ == "__main__":
    sys.exit(main())
