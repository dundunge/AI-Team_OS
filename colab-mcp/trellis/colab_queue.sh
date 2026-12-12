#!/bin/bash
# CQ1：管 Colab 上跑 TRELLIS 第一版的那台 L4。用法见插件 colab-3d 的 skills/colab-3d/references/流水线手册.md。
#   bash colab_queue.sh [-s 会话名] up|push <批次目录>|status|pull <批次目录>|down|guard|guard-start|guard-stop
# 逻辑都在同目录的 colab_queue.py（本机 python3 就能跑，拼总表要 Pillow）。退出码：0 成功，1 出错，2 没有会话。
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec "${CQ_PYTHON:-python3}" "$DIR/colab_queue.py" "$@"
