#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把一张 2×2 四视角图裁成四张，喂 TRELLIS 多图模式。

用法：
  python3 split_grid.py <四视角图.png> <输出目录> [--names front side back 34] [--pad 0.06]
四格顺序：左上、右上、左下、右下（默认对应 front、side、back、34）。
每格先按“非白色像素”找物体的框，再四周留 --pad（占边长的比例）白边，补成正方形，白底。
要 Pillow（macOS 自带的 /usr/bin/python3 已经有）。
"""
import argparse
import sys
from pathlib import Path

try:
    from PIL import Image, ImageChops
except ImportError:
    sys.exit("缺 Pillow：用 /usr/bin/python3 跑，或者 pip install pillow")


def crop_obj(cell, pad, thresh=245):
    rgb = cell.convert("RGB")
    white = Image.new("RGB", rgb.size, (255, 255, 255))
    diff = ImageChops.difference(rgb, white).convert("L").point(lambda v: 255 if v > 255 - thresh else 0)
    box = diff.getbbox()
    if not box:
        return None
    x0, y0, x1, y1 = box
    side = max(x1 - x0, y1 - y0)
    side = int(side * (1 + 2 * pad))
    out = Image.new("RGB", (side, side), (255, 255, 255))
    obj = rgb.crop(box)
    out.paste(obj, ((side - obj.width) // 2, (side - obj.height) // 2))
    return out


def main():
    ap = argparse.ArgumentParser(description="2×2 四视角图裁成四张")
    ap.add_argument("sheet")
    ap.add_argument("out_dir")
    ap.add_argument("--names", nargs=4, default=["front", "side", "back", "34"])
    ap.add_argument("--pad", type=float, default=0.06)
    a = ap.parse_args()

    im = Image.open(a.sheet)
    w, h = im.size
    cells = [(0, 0, w // 2, h // 2), (w // 2, 0, w, h // 2), (0, h // 2, w // 2, h), (w // 2, h // 2, w, h)]
    out = Path(a.out_dir)
    out.mkdir(parents=True, exist_ok=True)
    bad = 0
    for name, box in zip(a.names, cells):
        res = crop_obj(im.crop(box), a.pad)
        if res is None:
            print(f"  {name}：这一格是空的（全白），跳过")
            bad += 1
            continue
        p = out / f"{name}.png"
        res.save(p)
        print(f"  {name}：{p}（{res.width}×{res.height}）")
    if bad:
        sys.exit(1)


if __name__ == "__main__":
    main()
