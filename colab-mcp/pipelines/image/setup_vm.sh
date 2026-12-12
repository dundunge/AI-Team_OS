#!/bin/bash
# 生图与改图 VM 环境安装（Z-Image-Turbo 文生图 + Qwen-Image-Edit 指令改图）。
# 支持幂等重跑，也支持 ONLY_WEIGHTS=1 按需补拉另一套权重。
set -euo pipefail

T0=$(date +%s)
source /content/cq/rclone_helper.sh

ENGINE="${IMAGE_ENGINE:-zimage}"
ONLY_WEIGHTS="${ONLY_WEIGHTS:-0}"
VENV="/content/envs/image"
PY="$VENV/bin/python"

check_image_venv() {
  [ -x "$PY" ] || return 1
  "$PY" - <<'PY' >/dev/null 2>&1
import torch, transformers, accelerate, bitsandbytes, safetensors, PIL
from diffusers import ZImagePipeline
assert torch.cuda.is_available(), "CUDA unavailable"
PY
}

if [ "$ONLY_WEIGHTS" != "1" ]; then
  echo "=== STEP 1/3 基础工具检查 ==="
  ensure_base_tools

  echo "=== STEP 2/3 Python 3.11 生图环境 (/content/envs/image) ==="
  if ! check_image_venv; then
    rm -rf "$VENV"
    uv venv "$VENV" --python 3.11
    uv pip install --python "$PY" \
      torch==2.7.1 torchvision==0.22.1 --index-url https://download.pytorch.org/whl/cu128
    uv pip install --python "$PY" \
      "diffusers>=0.35.0" "transformers>=4.51.0" "accelerate>=1.4.0" \
      "bitsandbytes>=0.45.0" safetensors sentencepiece protobuf pillow \
      "huggingface-hub[cli,hf_xet]>=0.32,<1.0"
    if ! "$PY" -c "from diffusers import ZImagePipeline" >/dev/null 2>&1 || \
       ! "$PY" -c "import diffusers; assert hasattr(diffusers, 'QwenImageEditPlusPipeline') or hasattr(diffusers, 'QwenImageEditPipeline')" >/dev/null 2>&1; then
      echo "升级最新版 diffusers（git main，支持 ZImagePipeline 与 QwenImageEditPlusPipeline）..."
      uv pip install --python "$PY" -U "git+https://github.com/huggingface/diffusers.git"
    fi
    "$PY" -c "import torch, diffusers; print('torch:', torch.__version__, 'diffusers:', diffusers.__version__, 'gpu:', torch.cuda.get_device_name(0))"
    touch "$VENV/.ok"
  else
    echo "已验证生图虚拟环境：$VENV"
  fi
fi

verify_zimage() {
  local d="$1"
  [ -s "$d/model_index.json" ] && [ -d "$d/transformer" ] && [ -d "$d/vae" ]
}

verify_qwen_edit() {
  local d="$1"
  [ -s "$d/model_index.json" ] && [ -d "$d/transformer" ] && [ -d "$d/vae" ]
}

echo "=== STEP 3/3 同步生图权重 (IMAGE_ENGINE=$ENGINE) ==="
LOADED_ENGINES=()

if [ "$ENGINE" = "zimage" ] || [ "$ENGINE" = "both" ]; then
  sync_model_dir "z_image_turbo" "/content/models/z_image_turbo" "Tongyi-MAI/Z-Image-Turbo" "$PY" verify_zimage
  LOADED_ENGINES+=("zimage")
fi

if [ "$ENGINE" = "qwen_edit" ] || [ "$ENGINE" = "both" ]; then
  if ! sync_model_dir "qwen_image_edit" "/content/models/qwen_image_edit" "Qwen/Qwen-Image-Edit-2511" "$PY" verify_qwen_edit; then
    echo "WARN: Qwen-Image-Edit-2511 拉取失败，回退 Qwen/Qwen-Image-Edit..."
    sync_model_dir "qwen_image_edit" "/content/models/qwen_image_edit" "Qwen/Qwen-Image-Edit" "$PY" verify_qwen_edit
  fi
  LOADED_ENGINES+=("qwen_edit")
fi

if [ "$ONLY_WEIGHTS" != "1" ]; then
  ELAPSED=$(( $(date +%s) - T0 ))
  "$PY" - "$ELAPSED" "${LOADED_ENGINES[*]}" <<'PY'
import json, sys, torch
sec = int(sys.argv[1])
engs = sys.argv[2].split() if len(sys.argv) > 2 and sys.argv[2] else []
ready = {
    "kind": "image",
    "seconds": sec,
    "engines": engs,
    "default_engine": engs[0] if engs else "zimage",
    "gpu": torch.cuda.get_device_name(0) if torch.cuda.is_available() else "unknown",
    "wheel_cache_used": False,
}
with open("/content/READY", "w", encoding="utf-8") as f:
    json.dump(ready, f, ensure_ascii=False, indent=2)
PY
fi

echo "SETUP_DONE"
