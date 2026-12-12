#!/bin/bash
# 生音频与声音克隆 VM 环境安装：
#   - cosyvoice3：FunAudioLLM/Fun-CosyVoice3-0.5B-2512（零样本克隆 & instruct2，Apache-2.0）
#   - voxcpm2：openbmb/VoxCPM2（续写克隆 & 情绪括号引导克隆，Apache-2.0）
#   - qwen3_tts：Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign + Base（自然语言捏嗓音 & 零样本克隆，Apache-2.0）
# 三个引擎使用各自独立的虚拟环境（/content/envs/<engine>），互不冲突；权重优先走 Drive，失败退回 HF。
set -euo pipefail

T0=$(date +%s)
source /content/cq/rclone_helper.sh

ENGINE="${TTS_ENGINE:-cosyvoice3}"
ONLY_SETUP="${ONLY_SETUP:-0}"
SYS_PY=$(command -v python3)
GPU_NAME=$(nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null | head -n 1 || echo "")

if [ "$ONLY_SETUP" != "1" ]; then
  echo "=== STEP 1/3 基础工具检查 ==="
  ensure_base_tools
fi

verify_cosyvoice3() {
  local d="$1"
  for f in cosyvoice3.yaml campplus.onnx speech_tokenizer_v3.onnx llm.pt flow.pt hift.pt; do
    [ -s "$d/$f" ] || return 1
  done
  [ -d "$d/CosyVoice-BlankEN" ] && ls "$d/CosyVoice-BlankEN"/*.safetensors >/dev/null 2>&1
}

verify_voxcpm2() {
  local d="$1"
  for f in config.json model.safetensors audiovae.pth tokenizer.json; do
    [ -s "$d/$f" ] || return 1
  done
}

verify_qwen_tts_dir() {
  local d="$1"
  [ -s "$d/config.json" ] && [ -s "$d/model.safetensors" ] && [ -d "$d/speech_tokenizer" ]
}

setup_cosyvoice3() {
  echo "=== STEP 2a 安装 CosyVoice3 (/content/envs/cosyvoice3) ==="
  if [ ! -d /content/CosyVoice/.git ]; then
    rm -rf /content/CosyVoice
    git clone --recursive -q https://github.com/FunAudioLLM/CosyVoice.git /content/CosyVoice
  else
    git -C /content/CosyVoice submodule update --init --recursive -q
  fi

  local VENV="/content/envs/cosyvoice3"
  local PY="$VENV/bin/python"
  local ok=0
  if [ -x "$PY" ] && [ -f "$VENV/.ok" ]; then
    if "$PY" -c 'import sys; sys.path.extend(["/content/CosyVoice", "/content/CosyVoice/third_party/Matcha-TTS"]); import torch, soundfile, onnxruntime, wetext, pynini; from cosyvoice.cli.cosyvoice import AutoModel; assert torch.cuda.is_available()' >/dev/null 2>&1; then
      ok=1
    fi
  fi

  if [ "$ok" -eq 0 ]; then
    rm -rf "$VENV"
    uv venv "$VENV" --python 3.10
    if echo "$GPU_NAME" | grep -qiE "G4|B200|B100|RTX 50|Blackwell"; then
      uv pip install --python "$PY" torch==2.7.1 torchaudio==2.7.1 --index-url https://download.pytorch.org/whl/cu128
      cat > /content/cosy3_constraints.txt <<'EOF'
torch==2.7.1
torchaudio==2.7.1
numpy==1.26.4
transformers==4.51.3
EOF
    else
      uv pip install --python "$PY" torch==2.6.0 torchaudio==2.6.0 --index-url https://download.pytorch.org/whl/cu124
      cat > /content/cosy3_constraints.txt <<'EOF'
torch==2.6.0
torchaudio==2.6.0
numpy==1.26.4
transformers==4.51.3
EOF
    fi

    uv pip install --python "$PY" -c /content/cosy3_constraints.txt "setuptools<81" wheel
    uv pip install --python "$PY" -c /content/cosy3_constraints.txt --only-binary pynini pynini==2.1.6
    uv pip install --python "$PY" -c /content/cosy3_constraints.txt --only-binary pynini "wetext==0.0.4" \
      || uv pip install --python "$PY" -c /content/cosy3_constraints.txt --only-binary pynini wetext \
      || uv pip install --python "$PY" --no-deps "wetext==0.0.4"

    uv pip install --python "$PY" -c /content/cosy3_constraints.txt \
      "openai-whisper>=20240930" conformer==0.3.2 diffusers==0.29.0 hydra-core==1.3.2 \
      HyperPyYAML==1.2.3 inflect==7.3.1 librosa==0.10.2 lightning==2.2.4 matplotlib==3.7.5 \
      "modelscope>=1.20.0" networkx==3.1 numpy==1.26.4 omegaconf==2.3.0 onnx==1.16.0 \
      onnxruntime-gpu==1.21.1 protobuf==4.25 pyarrow==18.1.0 pydantic==2.7.0 pyworld==0.3.4 \
      regex rich==13.7.1 soundfile transformers==4.51.3 x-transformers==2.11.24 wget==3.2 \
      "huggingface-hub[cli,hf_xet]>=0.32,<1.0"
    touch "$VENV/.ok"
  fi

  sync_model_dir \
    "cosyvoice3/Fun-CosyVoice3-0.5B-2512" \
    "/content/models/cosyvoice3/Fun-CosyVoice3-0.5B-2512" \
    "FunAudioLLM/Fun-CosyVoice3-0.5B-2512" \
    "$PY" verify_cosyvoice3
  touch /content/models/cosyvoice3/.ok
}

setup_voxcpm2() {
  echo "=== STEP 2b 安装 VoxCPM2 (/content/envs/voxcpm2) ==="
  local VENV="/content/envs/voxcpm2"
  local PY="$VENV/bin/python"
  if [ ! -f "$VENV/.ok" ] || ! "$PY" -c "import torch, soundfile, voxcpm; assert torch.cuda.is_available()" >/dev/null 2>&1; then
    rm -rf "$VENV"
    uv venv "$VENV" --python 3.12
    uv pip install --python "$PY" voxcpm soundfile "huggingface-hub[cli,hf_xet]>=0.32,<1.0"
    if echo "$GPU_NAME" | grep -qiE "G4|B200|B100|RTX 50|Blackwell"; then
      uv pip install --python "$PY" --upgrade torch==2.7.1 torchaudio==2.7.1 --index-url https://download.pytorch.org/whl/cu128
    fi
    "$PY" -c "import torch, voxcpm; assert torch.cuda.is_available(); print('VoxCPM2 OK:', torch.cuda.get_device_name(0))"
    touch "$VENV/.ok"
  fi

  sync_model_dir "voxcpm2" "/content/models/voxcpm2" "openbmb/VoxCPM2" "$PY" verify_voxcpm2
  touch /content/models/voxcpm2/.ok
}

setup_qwen3_tts() {
  echo "=== STEP 2c 安装 Qwen3-TTS (/content/envs/qwen3_tts) ==="
  local VENV="/content/envs/qwen3_tts"
  local PY="$VENV/bin/python"
  if [ ! -f "$VENV/.ok" ] || ! "$PY" -c "import torch, soundfile; from qwen_tts import Qwen3TTSModel; assert torch.cuda.is_available()" >/dev/null 2>&1; then
    rm -rf "$VENV"
    uv venv "$VENV" --python 3.11
    uv pip install --python "$PY" torch==2.7.1 torchaudio==2.7.1 --index-url https://download.pytorch.org/whl/cu128
    uv pip install --python "$PY" -U qwen-tts soundfile "huggingface-hub[cli,hf_xet]>=0.32,<1.0"
    "$PY" -c "import torch; from qwen_tts import Qwen3TTSModel; assert torch.cuda.is_available(); print('Qwen3-TTS OK:', torch.cuda.get_device_name(0))"
    touch "$VENV/.ok"
  fi

  sync_model_dir \
    "qwen3_tts/Qwen3-TTS-12Hz-1.7B-VoiceDesign" \
    "/content/models/qwen3_tts/Qwen3-TTS-12Hz-1.7B-VoiceDesign" \
    "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign" \
    "$PY" verify_qwen_tts_dir

  sync_model_dir \
    "qwen3_tts/Qwen3-TTS-12Hz-1.7B-Base" \
    "/content/models/qwen3_tts/Qwen3-TTS-12Hz-1.7B-Base" \
    "Qwen/Qwen3-TTS-12Hz-1.7B-Base" \
    "$PY" verify_qwen_tts_dir
  touch /content/models/qwen3_tts/.ok
}

LOADED_ENGINES=()
if [ "$ENGINE" = "cosyvoice3" ] || [ "$ENGINE" = "all" ]; then
  setup_cosyvoice3
  LOADED_ENGINES+=("cosyvoice3")
fi
if [ "$ENGINE" = "voxcpm2" ] || [ "$ENGINE" = "all" ]; then
  setup_voxcpm2
  LOADED_ENGINES+=("voxcpm2")
fi
if [ "$ENGINE" = "qwen3_tts" ] || [ "$ENGINE" = "all" ]; then
  setup_qwen3_tts
  LOADED_ENGINES+=("qwen3_tts")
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
    "kind": "audio",
    "seconds": sec,
    "engines": engs,
    "default_engine": engs[0] if engs else "cosyvoice3",
    "gpu": gpu or "unknown",
    "wheel_cache_used": False,
}
with open("/content/READY", "w", encoding="utf-8") as f:
    json.dump(ready, f, ensure_ascii=False, indent=2)
PY
fi

echo "SETUP_DONE"
