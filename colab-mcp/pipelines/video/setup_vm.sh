#!/bin/bash
# 生视频与口型同步 VM 环境安装：
#   - h3：MiniMax-H3（ComfyUI v0.44.0 + int8 剪枝权重，首尾帧 / 参考图生视频）
#   - latentsync：ByteDance LatentSync 1.6（独立 Python 3.10 环境，口型同步）
# 幂等可重跑；权重优先走 gdrive:models/{minimax_h3,latentsync}，失败自动退回 Hugging Face。
set -euo pipefail

T0=$(date +%s)
source /content/cq/rclone_helper.sh

ENGINE="${VIDEO_ENGINE:-h3}"
ONLY_SETUP="${ONLY_SETUP:-0}"
SYS_PY=$(command -v python3)

if [ "$ONLY_SETUP" != "1" ]; then
  echo "=== STEP 1/3 基础工具检查 ==="
  ensure_base_tools
fi

setup_h3() {
  echo "=== STEP 2a 安装 MiniMax-H3 (ComfyUI v0.44.0) ==="
  clone_ok /content/ComfyUI main.py -q --depth 1 --branch v0.44.0 https://github.com/Comfy-Org/ComfyUI.git
  pip install -q -r /content/ComfyUI/requirements.txt "huggingface-hub[cli,hf_xet]>=0.32,<1.0" pillow 2>&1 | tail -n 5
  if pip install -q sageattention==1.0.6 >/dev/null 2>&1 && "$SYS_PY" -c "import sageattention" >/dev/null 2>&1; then
    touch /content/ComfyUI/.sage_ok
    echo "sageattention 已启用"
  else
    rm -f /content/ComfyUI/.sage_ok
    echo "sageattention 未匹配当前环境，使用 PyTorch 原生 SDPA"
  fi

  local MR="/content/models/minimax_h3"
  mkdir -p "$MR"
  local H3_FILES=(
    "vae/minimax_h3_video_vae_fp16.safetensors"
    "loras/minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors"
    "loras/minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors"
    "diffusion_models/minimax_h3_fl2va_pruned_int8_convrot.safetensors"
    "diffusion_models/minimax_h3_ref2va_pruned_int8_convrot.safetensors"
    "text_encoders/qwen3vl_32b_minimax_h3_int8_convrot.safetensors"
  )
  for f in "${H3_FILES[@]}"; do
    sync_single_file "minimax_h3/$f" "$MR/$f" "Comfy-Org/MiniMax-H3" "$f" "$SYS_PY"
  done

  cat > /content/ComfyUI/extra_model_paths.yaml <<YAML
h3:
  base_path: $MR
  diffusion_models: diffusion_models
  loras: loras
  text_encoders: text_encoders
  vae: vae
YAML
  touch /content/models/minimax_h3/.ok
}

setup_latentsync() {
  echo "=== STEP 2b 安装 LatentSync 1.6 (/content/envs/latentsync) ==="
  clone_ok /content/LatentSync scripts/inference.py -q --depth 1 https://github.com/bytedance/LatentSync.git
  local LS_ENV="/content/envs/latentsync"
  local LS_PY="$LS_ENV/bin/python"
  if [ ! -f "$LS_ENV/.ok" ] || ! "$LS_PY" -c "import torch, decord, omegaconf, insightface, diffusers; assert torch.cuda.is_available()" >/dev/null 2>&1; then
    rm -rf "$LS_ENV"
    uv venv -q "$LS_ENV" --python 3.10
    uv pip install -q --python "$LS_PY" \
      torch==2.7.1 torchvision==0.22.1 --index-url https://download.pytorch.org/whl/cu128 2>&1 | tail -n 3
    grep -v -E "^(torch|torchvision|--extra-index-url|gradio)" /content/LatentSync/requirements.txt \
      | sed 's/^opencv-python==.*/opencv-python-headless==4.9.0.80/' > /content/ls_req.txt
    uv pip install -q --python "$LS_PY" -r /content/ls_req.txt "huggingface-hub[cli,hf_xet]>=0.32,<1.0" "setuptools<81" 2>&1 | tail -n 5
    "$LS_PY" -c "import torch, decord, omegaconf, insightface, diffusers; assert torch.cuda.is_available(); print('LatentSync env OK:', torch.cuda.get_device_name(0))"
    touch "$LS_ENV/.ok"
  else
    echo "已验证 LatentSync 虚拟环境：$LS_ENV"
  fi

  local CKPT="/content/LatentSync/checkpoints"
  mkdir -p "$CKPT/whisper"
  for f in "latentsync_unet.pt" "whisper/tiny.pt"; do
    sync_single_file "latentsync/$f" "$CKPT/$f" "ByteDance/LatentSync-1.6" "$f" "$LS_PY"
  done
  touch "$CKPT/.ok"
}

LOADED_ENGINES=()
if [ "$ENGINE" = "h3" ] || [ "$ENGINE" = "both" ]; then
  setup_h3
  LOADED_ENGINES+=("h3")
fi
if [ "$ENGINE" = "latentsync" ] || [ "$ENGINE" = "both" ]; then
  setup_latentsync
  LOADED_ENGINES+=("latentsync")
fi

if [ "$ONLY_SETUP" != "1" ]; then
  echo "=== STEP 3/3 写入 READY ==="
  ELAPSED=$(( $(date +%s) - T0 ))
  "$SYS_PY" - "$ELAPSED" "${LOADED_ENGINES[*]}" <<'PY'
import json, subprocess, sys
sec = int(sys.argv[1])
engs = sys.argv[2].split() if len(sys.argv) > 2 and sys.argv[2] else []
gpu = subprocess.run(["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"], capture_output=True, text=True).stdout.strip()
ready = {
    "kind": "video",
    "seconds": sec,
    "engines": engs,
    "default_engine": engs[0] if engs else "h3",
    "gpu": gpu or "unknown",
    "wheel_cache_used": False,
}
with open("/content/READY", "w", encoding="utf-8") as f:
    json.dump(ready, f, ensure_ascii=False, indent=2)
PY
fi

echo "SETUP_DONE"
