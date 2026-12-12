#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""建一个图转 3D 的批次件：把 1～4 张视角图拷进 <批次>/jobs/<id>/，写好 job.json。

用法：
  python3 make_batch.py <批次目录> <id> 图1 [图2 图3 图4] [--seeds 1 2 3] [--param simplify=0.9 ...]
例子：
  python3 make_batch.py tmp/建模批次/B3_吹风机 hairdryer__shell front.png side.png back.png 34.png

规则和 colab_queue.py 的 push 检查一致：id 只许小写字母、数字、下划线；图 1～4 张，png/jpg/jpeg/webp。
同一件已经存在就拒绝（要换图或参数就换个 id，比如 xxx_v2）。
"""
import argparse
import json
import re
import shutil
import sys
from pathlib import Path

ID_RE = re.compile(r"^[a-z0-9_]+$")
IMG_EXT = {".png", ".jpg", ".jpeg", ".webp"}
PARAM_KEYS = {"ss_steps": int, "ss_cfg": float, "slat_steps": int, "slat_cfg": float,
              "simplify": float, "texture_size": int, "multiimage_algo": str}


def main():
    ap = argparse.ArgumentParser(description="建一个图转 3D 批次件（写 job.json）")
    ap.add_argument("batch", help="批次目录，比如 tmp/建模批次/B3_吹风机")
    ap.add_argument("id", help="<物品 id>__<零件 id>，只许小写字母、数字、下划线")
    ap.add_argument("images", nargs="+", help="1～4 张视角图（正、侧、背、斜 45° 之类）")
    ap.add_argument("--seeds", nargs="+", type=int, default=[1, 2, 3])
    ap.add_argument("--param", action="append", default=[], help="键=值，可多次；键见手册 job.json 一节")
    a = ap.parse_args()

    if not ID_RE.match(a.id):
        sys.exit(f"id 不合法：{a.id}（只许小写字母、数字、下划线）")
    if not 1 <= len(a.images) <= 4:
        sys.exit(f"图要 1～4 张，现在 {len(a.images)} 张")
    params = {}
    for kv in a.param:
        k, _, v = kv.partition("=")
        if k not in PARAM_KEYS:
            sys.exit(f"不认识的参数 {k}，只认：{', '.join(PARAM_KEYS)}")
        params[k] = PARAM_KEYS[k](v)
    if params.get("multiimage_algo") not in (None, "stochastic", "multidiffusion"):
        sys.exit("multiimage_algo 只能是 stochastic 或 multidiffusion")

    job_dir = Path(a.batch) / "jobs" / a.id
    if job_dir.exists():
        sys.exit(f"{job_dir} 已经存在；要重跑就换个 id（比如 {a.id}_v2）或另建批次")
    names = []
    for src in a.images:
        sp = Path(src)
        if not sp.is_file():
            sys.exit(f"找不到图：{src}")
        if sp.suffix.lower() not in IMG_EXT:
            sys.exit(f"图的后缀不支持：{src}（只认 png/jpg/jpeg/webp）")
        name = re.sub(r"[^A-Za-z0-9_.-]", "_", sp.name)
        if name in names:
            stem, ext = Path(name).stem, Path(name).suffix
            name = f"{stem}_{len(names)}{ext}"
        names.append(name)

    job_dir.mkdir(parents=True)
    for src, name in zip(a.images, names):
        shutil.copy2(src, job_dir / name)
    job = {"id": a.id, "images": names, "seeds": a.seeds}
    if params:
        job["params"] = params
    (job_dir / "job.json").write_text(json.dumps(job, ensure_ascii=False, indent=1), encoding="utf-8")
    mode = "多图" if len(names) > 1 else "单图"
    print(f"建好了：{job_dir}（{mode}，{len(names)} 张图，种子 {a.seeds}）")


if __name__ == "__main__":
    main()
