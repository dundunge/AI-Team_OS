#!/bin/bash
# CQ1：在 Colab L4 上装 TRELLIS 第一版（Python 3.10 + torch 2.4.0 cu121 的独立 venv）。
# 从 tmp/ai_shell/trellis/colab/setup_vm.sh（11-04 跑通的版本）拷来改。
#
# 由本地 `colab_queue.sh up` 在后台起：日志 /content/setup.log；装完写 /content/READY（JSON）。
# 重复跑：有 /content/READY 就直接退出；每一步也先看装没装过，不重装。
# 轮子缓存：/content/wheels/ 里有上次编好的 nvdiffrast、diff_gaussian_rasterization 轮子（up 从本地
#   tmp/colab_cache/wheels/ 传上来），且 manifest.txt 跟本机版本对得上，就直接装轮子，跳过 CUDA 12.1
#   工具链、gcc-12 和编译；否则照旧编译，编出来的轮子放 /content/wheels_built/，up 会拉回本地。
set -ex
cd /content
if [ -f /content/READY ]; then echo "已经装好（/content/READY 在），不重装"; exit 0; fi
step() { echo "=== STEP $1 $(date +%s)"; }
T0=$(date +%s)
echo "$T0" > /content/SETUP_STARTED
WH=/content/wheels
WB=/content/wheels_built
mkdir -p "$WB"
WANT="torch=2.4.0+cu121 python=3.10 arch=8.0;8.9;9.0"

# CQ1c（CQ1-10）：克隆按 git 状态判断完不完整（有 HEAD、工作区没缺文件、子模块都初始化了），坏了就删掉重来。
# 只看目录在不在的话，上次克隆半截断网，重跑会跳过克隆，后面一直报错。
repo_ok() {  # $1 目录；$2=sub 时还要查子模块
  [ -d "$1/.git" ] || [ -f "$1/.git" ] || return 1
  git -C "$1" rev-parse --verify -q HEAD >/dev/null || return 1
  [ -z "$(git -C "$1" ls-files --deleted 2>/dev/null | head -1)" ] || return 1
  if [ "$2" = sub ] && [ -f "$1/.gitmodules" ]; then
    git -C "$1" submodule status --recursive 2>/dev/null | grep -q '^[-U]' && return 1
  fi
  return 0
}
clone_ok() {  # $1 目录；$2 sub 或 none；其余是 git clone 的参数
  local dir="$1" mode="$2"; shift 2
  if [ -e "$dir" ] && ! repo_ok "$dir" "$mode"; then
    echo "$dir 不完整（上次克隆半截？），删掉重来"
    rm -rf "$dir"
  fi
  [ -e "$dir" ] || git clone "$@" "$dir"
  repo_ok "$dir" "$mode" || { echo "$dir 克隆完还是不完整"; exit 1; }
}

# 1. 仓库
step clone
clone_ok TRELLIS sub --recurse-submodules https://github.com/microsoft/TRELLIS.git
# DINOv2 先克隆进 torch hub 缓存：torch.hub.load 看到缓存就不去调 GitHub API（匿名每小时 60 次，共享 IP 容易被限）
HUB=/root/.cache/torch/hub
mkdir -p "$HUB"
clone_ok "$HUB/facebookresearch_dinov2_main" none --depth 1 https://github.com/facebookresearch/dinov2.git

# 2. venv（系统是 py3.13 + torch cu130，和 TRELLIS 不兼容）
step venv
[ -d tv ] || uv venv tv --python 3.10
PY=/content/tv/bin/python
PIP="uv pip install --python $PY"
step torch
$PIP torch==2.4.0 torchvision==0.19.0 --index-url https://download.pytorch.org/whl/cu121
step pydeps
$PIP pillow imageio imageio-ffmpeg tqdm easydict opencv-python-headless scipy ninja rembg onnxruntime trimesh open3d xatlas pyvista pymeshfix igraph transformers==4.44.2 huggingface_hub "numpy<2" setuptools wheel
$PIP git+https://github.com/EasternJournalist/utils3d.git@9a4eb15e4021b67b12c460c7057d642626897ec8
step xformers
$PIP xformers==0.0.27.post2 --index-url https://download.pytorch.org/whl/cu121
step flash_attn
$PIP https://github.com/Dao-AILab/flash-attention/releases/download/v2.7.4.post1/flash_attn-2.7.4.post1+cu12torch2.4cxx11abiFALSE-cp310-cp310-linux_x86_64.whl || echo "flash-attn 装失败，改用 xformers 后端"
step spconv
$PIP spconv-cu120
step kaolin
$PIP kaolin -f https://nvidia-kaolin.s3.us-east-2.amazonaws.com/torch-2.4.0_cu121.html || echo "kaolin 装失败（只影响部分渲染，不影响 to_glb）"

# 3. nvdiffrast（to_glb 烘贴图）和 diff-gaussian-rasterization（渲高斯、烘贴图）
USED_CACHE=0
# CQ1c（CQ1-10）：每种轮子必须正好一个（up 传之前会先清远端旧轮子；万一还有多个就不用缓存，照旧编）
n_nv=$(ls "$WH"/nvdiffrast-*.whl 2>/dev/null | wc -l)
n_dg=$(ls "$WH"/diff_gaussian_rasterization-*.whl 2>/dev/null | wc -l)
if [ -f "$WH/manifest.txt" ] && [ "$(head -1 "$WH/manifest.txt")" = "$WANT" ] && [ "$n_nv" -eq 1 ] && [ "$n_dg" -eq 1 ]; then
  step wheels_from_cache
  $PIP "$WH"/nvdiffrast-*.whl "$WH"/diff_gaussian_rasterization-*.whl
  USED_CACHE=1
else
  step cuda_toolchain
  # CUDA 12.1 工具链（系统 nvcc 是 13.0，和 torch cu121 不匹配）
  if [ ! -x /content/cu121/bin/nvcc ]; then
    [ -x /content/bin/micromamba ] || curl -Ls https://micro.mamba.pm/api/micromamba/linux-64/latest | tar -xj -C /content bin/micromamba
    /content/bin/micromamba create -y -p /content/cu121 -c nvidia/label/cuda-12.1.0 cuda-nvcc cuda-cudart-dev cuda-libraries-dev cuda-nvrtc-dev cuda-cccl
  fi
  export CUDA_HOME=/content/cu121 PATH=/content/cu121/bin:$PATH TORCH_CUDA_ARCH_LIST="8.0;8.9;9.0"
  nvcc --version | tail -2
  # 系统 gcc 13 超出 CUDA 12.1 支持范围，装 gcc-12
  step gcc12
  apt-get install -y -qq gcc-12 g++-12 >/dev/null || { apt-get update -qq && apt-get install -y -qq gcc-12 g++-12 >/dev/null; }
  export CC=gcc-12 CXX=g++-12 CUDAHOSTCXX=g++-12
  # 用 pip wheel 编：编一次，轮子既拿来装，也留一份拉回本地
  $PIP pip
  rm -f "$WB"/*.whl
  step build_nvdiffrast
  clone_ok nvdiffrast none https://github.com/NVlabs/nvdiffrast.git
  $PY -m pip wheel --no-build-isolation --no-deps -w "$WB" ./nvdiffrast
  step build_diff_gauss
  mkdir -p /tmp/extensions
  clone_ok /tmp/extensions/mip-splatting none https://github.com/autonomousvision/mip-splatting.git
  $PY -m pip wheel --no-build-isolation --no-deps -w "$WB" /tmp/extensions/mip-splatting/submodules/diff-gaussian-rasterization/
  $PIP "$WB"/nvdiffrast-*.whl "$WB"/diff_gaussian_rasterization-*.whl
  {
    echo "$WANT"
    echo "nvdiffrast_commit=$(git -C nvdiffrast rev-parse HEAD)"
    echo "mip_splatting_commit=$(git -C /tmp/extensions/mip-splatting rev-parse HEAD)"
    echo "built=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  } > "$WB/manifest.txt"
fi

# 4. 自检：两个编译件在 GPU 上真能用
step selfcheck
$PY -c "import torch, nvdiffrast.torch as dr; dr.RasterizeCudaContext(); print('nvdiffrast ok', torch.__version__, torch.cuda.get_device_name(0))"
$PY -c "import diff_gaussian_rasterization; print('diff_gaussian_rasterization ok')"
echo SETUP_DONE

# 5. 写 READY（JSON）
T1=$(date +%s)
TC=$(git -C /content/TRELLIS rev-parse HEAD)
GPU=$(nvidia-smi --query-gpu=name --format=csv,noheader | head -1)
FA=0; [ -d /content/tv/lib/python3.10/site-packages/flash_attn ] && FA=1
cat > /content/READY.tmp <<EOF
{"started": $T0, "finished": $T1, "seconds": $((T1 - T0)), "wheel_cache_used": $USED_CACHE, "trellis_commit": "$TC", "gpu": "$GPU", "flash_attn": $FA}
EOF
mv /content/READY.tmp /content/READY
step done
