#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""本地建件脚本（兼容 macOS 自带 Python 3.9+）：校验参数与输入素材，写入 <batch>/jobs/<id>/job.json。

子命令：
  make_job.py image <batch> <id> ...
  make_job.py video <batch> <id> ...
  make_job.py audio <batch> <id> ...
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional

ID_RE = re.compile(r"^[a-z0-9_]+$")
IMG_EXTS = {".png", ".jpg", ".jpeg", ".webp"}
VID_EXTS = {".mp4", ".mov", ".mkv", ".webm"}
AUD_EXTS = {".wav", ".mp3", ".m4a", ".flac", ".ogg", ".aac"}


def fail(msg: str) -> "NoReturn":  # type: ignore[name-defined]
    print(f"建件出错：{msg}", file=sys.stderr)
    sys.exit(1)


def parse_kv_params(items: Optional[List[str]]) -> Dict[str, Any]:
    out: Dict[str, Any] = {}
    for raw in items or []:
        if "=" not in raw:
            fail(f"--param 格式应为 key=value：{raw!r}")
        k, v = raw.split("=", 1)
        k = k.strip()
        v_s = v.strip()
        if not k:
            fail(f"--param 键名不能为空：{raw!r}")
        if v_s.lower() in ("true", "false"):
            out[k] = v_s.lower() == "true"
        else:
            try:
                out[k] = int(v_s)
            except ValueError:
                try:
                    out[k] = float(v_s)
                except ValueError:
                    out[k] = v_s
    return out


def check_image_file(src: Path, label: str) -> None:
    if not src.is_file() or src.stat().st_size == 0:
        fail(f"{label} 文件不存在或为空：{src}")
    if src.suffix.lower() not in IMG_EXTS:
        fail(f"{label} 格式不支持（需 {sorted(IMG_EXTS)}）：{src.name}")
    try:
        from PIL import Image
        im = Image.open(src)
        im.load()
        if im.width < 32 or im.height < 32:
            fail(f"{label} 尺寸过小（{im.width}x{im.height}）：{src.name}")
    except ImportError:
        pass
    except Exception as e:
        fail(f"{label} 图片无法打开（{e}）：{src}")


def check_media_file(src: Path, allowed_exts: set, label: str) -> None:
    if not src.is_file() or src.stat().st_size == 0:
        fail(f"{label} 文件不存在或为空：{src}")
    if src.suffix.lower() not in allowed_exts:
        fail(f"{label} 扩展名不支持（需 {sorted(allowed_exts)}）：{src.name}")


def prepare_job_dir(batch: Path, jid: str) -> Path:
    if not ID_RE.match(jid):
        fail(f"id 只允许小写字母、数字、下划线：{jid!r}")
    job_dir = batch / "jobs" / jid
    if job_dir.exists():
        fail(f"{job_dir} 已存在；若要改参数重跑，请换新 id（如 {jid}_v2）或新批次目录")
    job_dir.mkdir(parents=True, exist_ok=False)
    return job_dir


def copy_into(src: Path, job_dir: Path, stem: str) -> str:
    ext = src.suffix.lower()
    dst_name = f"{stem}{ext}"
    shutil.copy2(src, job_dir / dst_name)
    return dst_name


def cmd_image(a: argparse.Namespace) -> int:
    batch = Path(a.batch).resolve()
    imgs_in = [Path(p).resolve() for p in (a.images or [])]
    engine = a.engine or ("qwen_edit" if imgs_in else "zimage")
    if engine not in ("zimage", "qwen_edit"):
        fail(f"image engine 只能是 zimage 或 qwen_edit：{engine!r}")
    prompt = (a.prompt or "").strip()
    if not prompt:
        fail("prompt 不能为空")
    if engine == "qwen_edit":
        if not 1 <= len(imgs_in) <= 3:
            fail("qwen_edit 必须提供 1～3 张参考/原图（images）")
        for idx, p in enumerate(imgs_in):
            check_image_file(p, f"参考图 #{idx + 1}")
    elif imgs_in:
        fail("zimage 是纯文生图，不收输入图片；若要基于原图修改，请用 imageEngine=qwen_edit")

    seeds = a.seeds or [1, 2]
    if any(s < 0 for s in seeds):
        fail("seeds 需为非负整数")
    params = parse_kv_params(a.param)

    job_dir = prepare_job_dir(batch, a.id)
    try:
        copied_imgs = [copy_into(p, job_dir, f"in_{i}") for i, p in enumerate(imgs_in)]
        job: Dict[str, Any] = {
            "id": a.id,
            "kind": "image",
            "engine": engine,
            "prompt": prompt,
            "images": copied_imgs,
            "files": copied_imgs,
            "seeds": seeds,
            "params": params,
        }
        if a.negative_prompt is not None:
            job["negative_prompt"] = a.negative_prompt
        if a.width is not None:
            if a.width < 256 or a.width > 2048:
                raise ValueError("width 需在 256～2048 之间")
            job["width"] = int(a.width)
        if a.height is not None:
            if a.height < 256 or a.height > 2048:
                raise ValueError("height 需在 256～2048 之间")
            job["height"] = int(a.height)
        if a.steps is not None:
            job["steps"] = int(a.steps)
        if a.cfg is not None:
            job["cfg"] = float(a.cfg)
        (job_dir / "job.json").write_text(json.dumps(job, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception as e:
        shutil.rmtree(job_dir, ignore_errors=True)
        fail(str(e))

    print(f"已建生图件：{job_dir}（引擎={engine}，输入图={len(copied_imgs)} 张，种子={seeds}）")
    return 0


def cmd_video(a: argparse.Namespace) -> int:
    batch = Path(a.batch).resolve()
    engine = a.engine or ("latentsync" if a.video else "h3")
    if engine not in ("h3", "latentsync"):
        fail(f"video engine 只能是 h3 或 latentsync：{engine!r}")
    params = parse_kv_params(a.param)

    if engine == "h3":
        prompt = (a.prompt or "").strip()
        if not prompt:
            fail("h3 生视频必须提供 prompt")
        refs_in = [Path(p).resolve() for p in (a.refs or [])]
        if bool(a.first) == bool(refs_in):
            fail("h3 必须二选一提供 --first（首帧法）或 --refs（1～3 张参考图法）")
        first_p = Path(a.first).resolve() if a.first else None
        last_p = Path(a.last).resolve() if a.last else None
        if last_p and not first_p:
            fail("--last 只能配合 --first 首帧法使用")
        if first_p:
            check_image_file(first_p, "首帧 first")
        if last_p:
            check_image_file(last_p, "尾帧 last")
        if refs_in:
            if not 1 <= len(refs_in) <= 3:
                fail("h3 参考图法需要 1～3 张图")
            for idx, rp in enumerate(refs_in):
                check_image_file(rp, f"参考图 #{idx + 1}")
        seeds = a.seeds or [1001, 2002]
        sec = float(a.sec if a.sec is not None else 5.0)
        if not 1.0 <= sec <= 15.0:
            fail("sec 需在 1～15 秒之间")

        job_dir = prepare_job_dir(batch, a.id)
        try:
            files: List[str] = []
            first_fn = copy_into(first_p, job_dir, "first") if first_p else None
            if first_fn:
                files.append(first_fn)
            last_fn = copy_into(last_p, job_dir, "last") if last_p else None
            if last_fn:
                files.append(last_fn)
            ref_fns = [copy_into(rp, job_dir, f"ref_{i}") for i, rp in enumerate(refs_in)]
            files.extend(ref_fns)
            job: Dict[str, Any] = {
                "id": a.id,
                "kind": "video",
                "engine": "h3",
                "prompt": prompt,
                "first": first_fn,
                "last": last_fn,
                "refs": ref_fns,
                "files": files,
                "sec": sec,
                "seeds": seeds,
                "params": params,
            }
            if a.width is not None:
                job["width"] = int(a.width)
            if a.height is not None:
                job["height"] = int(a.height)
            if a.steps is not None:
                job["steps"] = int(a.steps)
            (job_dir / "job.json").write_text(json.dumps(job, ensure_ascii=False, indent=2), encoding="utf-8")
        except Exception as e:
            shutil.rmtree(job_dir, ignore_errors=True)
            fail(str(e))
        mode_desc = f"参考图 {len(ref_fns)} 张" if ref_fns else ("首尾帧" if last_fn else "首帧")
        print(f"已建视频件：{job_dir}（引擎=h3，{mode_desc}，时长={sec}s，种子={seeds}）")
        return 0

    # latentsync
    if not a.video or not a.audio:
        fail("latentsync 口型同步必须同时提供 --video 和 --audio")
    vid_p = Path(a.video).resolve()
    aud_p = Path(a.audio).resolve()
    check_media_file(vid_p, VID_EXTS, "原视频 video")
    check_media_file(aud_p, AUD_EXTS, "配音音频 audio")
    seeds = a.seeds or [1247]

    job_dir = prepare_job_dir(batch, a.id)
    try:
        vid_fn = copy_into(vid_p, job_dir, "video_in")
        aud_fn = copy_into(aud_p, job_dir, "audio_in")
        job = {
            "id": a.id,
            "kind": "video",
            "engine": "latentsync",
            "video": vid_fn,
            "audio": aud_fn,
            "files": [vid_fn, aud_fn],
            "seeds": seeds,
            "params": params,
        }
        if a.steps is not None:
            job["steps"] = int(a.steps)
        if a.cfg is not None:
            job["cfg"] = float(a.cfg)
        (job_dir / "job.json").write_text(json.dumps(job, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception as e:
        shutil.rmtree(job_dir, ignore_errors=True)
        fail(str(e))
    print(f"已建口型同步件：{job_dir}（引擎=latentsync，种子={seeds}）")
    return 0


def cmd_audio(a: argparse.Namespace) -> int:
    batch = Path(a.batch).resolve()
    text = (a.text or "").strip()
    if not text:
        fail("text（合成台词）不能为空")
    ref_p = Path(a.ref_audio).resolve() if a.ref_audio else None
    ref_text = (a.ref_text or "").strip()
    instruct = (a.instruct or "").strip()
    engine = a.engine or ("cosyvoice3" if ref_p else "qwen3_tts")
    if engine not in ("cosyvoice3", "voxcpm2", "qwen3_tts"):
        fail(f"audio engine 只能是 cosyvoice3 / voxcpm2 / qwen3_tts：{engine!r}")

    if ref_p:
        check_media_file(ref_p, AUD_EXTS, "参考音频 refAudio")
    if engine in ("cosyvoice3", "voxcpm2") and not ref_p:
        fail(f"{engine} 必须提供 --ref-audio（3～15 秒干声参考音频）")
    if engine == "cosyvoice3" and not (ref_text or instruct):
        fail("cosyvoice3 必须提供 --ref-text（参考音原话）或 --instruct（表演指令）")
    if engine == "qwen3_tts":
        if ref_p and not ref_text:
            fail("qwen3_tts 参考音克隆模式需要提供 --ref-text（参考音原话）")
        if not ref_p and not instruct:
            fail("qwen3_tts 无参考音捏嗓音模式需要提供 --instruct（音色与情绪描述）")

    seeds = a.seeds or [1007, 2007]
    speed = float(a.speed if a.speed is not None else 1.0)
    if not 0.5 <= speed <= 2.0:
        fail("speed 需在 0.5～2.0 之间")
    params = parse_kv_params(a.param)

    job_dir = prepare_job_dir(batch, a.id)
    try:
        files: List[str] = []
        ref_fn = copy_into(ref_p, job_dir, "ref_audio") if ref_p else None
        if ref_fn:
            files.append(ref_fn)
        job: Dict[str, Any] = {
            "id": a.id,
            "kind": "audio",
            "engine": engine,
            "text": text,
            "ref_audio": ref_fn,
            "ref_text": ref_text,
            "instruct": instruct,
            "language": (a.language or "Chinese").strip(),
            "speed": speed,
            "files": files,
            "seeds": seeds,
            "params": params,
        }
        if a.steps is not None:
            job["steps"] = int(a.steps)
        if a.cfg is not None:
            job["cfg"] = float(a.cfg)
        (job_dir / "job.json").write_text(json.dumps(job, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception as e:
        shutil.rmtree(job_dir, ignore_errors=True)
        fail(str(e))
    print(f"已建语音件：{job_dir}（引擎={engine}，参考音={'有' if ref_fn else '无(VoiceDesign)'}，种子={seeds}）")
    return 0


def main(argv: List[str]) -> int:
    ap = argparse.ArgumentParser(description="构建生图/生视频/生音频批次任务件")
    sp = ap.add_subparsers(dest="kind")

    p_img = sp.add_parser("image")
    p_img.add_argument("batch")
    p_img.add_argument("id")
    p_img.add_argument("--engine", choices=["zimage", "qwen_edit"])
    p_img.add_argument("--prompt", required=True)
    p_img.add_argument("--negative-prompt")
    p_img.add_argument("--images", nargs="*")
    p_img.add_argument("--width", type=int)
    p_img.add_argument("--height", type=int)
    p_img.add_argument("--steps", type=int)
    p_img.add_argument("--cfg", type=float)
    p_img.add_argument("--seeds", nargs="+", type=int)
    p_img.add_argument("--param", action="append")

    p_vid = sp.add_parser("video")
    p_vid.add_argument("batch")
    p_vid.add_argument("id")
    p_vid.add_argument("--engine", choices=["h3", "latentsync"])
    p_vid.add_argument("--prompt")
    p_vid.add_argument("--first")
    p_vid.add_argument("--last")
    p_vid.add_argument("--refs", nargs="*")
    p_vid.add_argument("--sec", type=float)
    p_vid.add_argument("--width", type=int)
    p_vid.add_argument("--height", type=int)
    p_vid.add_argument("--video")
    p_vid.add_argument("--audio")
    p_vid.add_argument("--steps", type=int)
    p_vid.add_argument("--cfg", type=float)
    p_vid.add_argument("--seeds", nargs="+", type=int)
    p_vid.add_argument("--param", action="append")

    p_aud = sp.add_parser("audio")
    p_aud.add_argument("batch")
    p_aud.add_argument("id")
    p_aud.add_argument("--engine", choices=["cosyvoice3", "voxcpm2", "qwen3_tts"])
    p_aud.add_argument("--text", required=True)
    p_aud.add_argument("--ref-audio")
    p_aud.add_argument("--ref-text")
    p_aud.add_argument("--instruct")
    p_aud.add_argument("--language", default="Chinese")
    p_aud.add_argument("--speed", type=float)
    p_aud.add_argument("--steps", type=int)
    p_aud.add_argument("--cfg", type=float)
    p_aud.add_argument("--seeds", nargs="+", type=int)
    p_aud.add_argument("--param", action="append")

    a = ap.parse_args(argv)
    if a.kind == "image":
        return cmd_image(a)
    if a.kind == "video":
        return cmd_video(a)
    if a.kind == "audio":
        return cmd_audio(a)
    ap.print_help()
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
