#!/bin/bash
# Colab VM 公共辅助函数：基础命令准备 + Drive 优先权重拉取（无 rclone 或限流时自动退回 Hugging Face）。
# 严禁隐式读取任何 HF token（免门禁模型专用）。

export MPLBACKEND=Agg
export HF_XET_HIGH_PERFORMANCE=1
export HF_HUB_DISABLE_IMPLICIT_TOKEN=1
export HF_HUB_DISABLE_TELEMETRY=1
export UV_LINK_MODE=copy
export PATH="/usr/local/bin:/root/.local/bin:$PATH"
unset HF_TOKEN HUGGING_FACE_HUB_TOKEN HUGGINGFACE_HUB_TOKEN

RCLONE_CONF="/root/.config/rclone/rclone.conf"

ensure_base_tools() {
  echo "=== [base] 检查基础工具（ffmpeg / uv / rclone）==="
  df -h /content || true
  nvidia-smi --query-gpu=name,memory.total,memory.free --format=csv,noheader || true

  local need_apt=()
  command -v ffmpeg >/dev/null 2>&1 || need_apt+=(ffmpeg)
  command -v unzip >/dev/null 2>&1 || need_apt+=(unzip)
  command -v curl >/dev/null 2>&1 || need_apt+=(curl)
  if [ "${#need_apt[@]}" -gt 0 ]; then
    DEBIAN_FRONTEND=noninteractive apt-get -qq update
    DEBIAN_FRONTEND=noninteractive apt-get -qq install -y "${need_apt[@]}"
  fi

  if ! command -v uv >/dev/null 2>&1; then
    pip install -q -U uv
  fi

  if [ -s /content/cq/rclone.conf ] && [ ! -s "$RCLONE_CONF" ]; then
    mkdir -p /root/.config/rclone
    cp /content/cq/rclone.conf "$RCLONE_CONF"
    chmod 600 "$RCLONE_CONF"
  fi

  if [ -s "$RCLONE_CONF" ]; then
    local rc_ver
    rc_ver=$(rclone version 2>/dev/null | sed -n '1p' || true)
    if ! command -v rclone >/dev/null 2>&1 || echo "$rc_ver" | grep -qE "v1\.([0-5]|6[0-7])\."; then
      echo "安装新版 rclone（当前：${rc_ver:-未安装}）..."
      if curl -fsSL https://downloads.rclone.org/rclone-current-linux-amd64.zip -o /tmp/rc.zip; then
        rm -rf /tmp/rc && unzip -qo /tmp/rc.zip -d /tmp/rc
        cp /tmp/rc/rclone-*/rclone /usr/local/bin/rclone
        chmod +x /usr/local/bin/rclone
        rm -rf /tmp/rc.zip /tmp/rc
      else
        python3 - <<'PY'
import io, os, urllib.request, zipfile
req = urllib.request.Request(
    "https://downloads.rclone.org/rclone-current-linux-amd64.zip",
    headers={"User-Agent": "curl/8.5.0"},
)
data = urllib.request.urlopen(req, timeout=60).read()
with zipfile.ZipFile(io.BytesIO(data)) as zf:
    member = [n for n in zf.namelist() if n.endswith("/rclone")][0]
    with open("/usr/local/bin/rclone", "wb") as f:
        f.write(zf.read(member))
    os.chmod("/usr/local/bin/rclone", 0o755)
PY
      fi
    fi
  fi
}

has_rclone() {
  [ -s "$RCLONE_CONF" ] && command -v rclone >/dev/null 2>&1
}

# clone_ok <目录> <标志文件> [git clone 参数...]
repo_ok() {
  local dir="$1" mark="$2"
  [ -d "$dir/.git" ] || return 1
  git -C "$dir" rev-parse --verify HEAD >/dev/null 2>&1 || return 1
  if [ "$mark" != "none" ] && [ ! -e "$dir/$mark" ]; then
    return 1
  fi
  return 0
}

clone_ok() {
  local dir="$1" mark="$2"
  shift 2
  if repo_ok "$dir" "$mark"; then
    echo "仓库已就绪：$dir"
    return 0
  fi
  if [ -e "$dir" ]; then
    echo "仓库 $dir 不完整，清理重拉..."
    rm -rf "$dir"
  fi
  git clone "$@" "$dir"
}

# weights_complete <本地目录> <python路径>
# 通用完整性校验：任何 *.index.json 里引用的分片都必须在且非空；
# model_index.json 里列出的组件目录都必须在；不能残留 rclone 的半截临时文件。
# 防止 Drive 限流只拉回一部分时，"目录存在"式的浅校验误判为完整。
weights_complete() {
  local d="$1" py_bin="$2"
  [ -d "$d" ] || return 1
  "$py_bin" - "$d" <<'PY'
import json, os, sys
root = sys.argv[1]
missing = []
for dp, dn, fns in os.walk(root):
    dn[:] = [x for x in dn if x != ".cache"]
    for fn in fns:
        full = os.path.join(dp, fn)
        if fn.endswith(".partial") or ".partial~" in fn:
            missing.append(os.path.relpath(full, root) + "（半截临时文件）")
        if not fn.endswith(".index.json"):
            continue
        try:
            wm = json.load(open(full, encoding="utf-8")).get("weight_map") or {}
        except Exception as e:
            missing.append(f"{os.path.relpath(full, root)}（读不了：{e}）")
            continue
        for shard in sorted(set(wm.values())):
            sp = os.path.join(dp, shard)
            if not os.path.isfile(sp) or os.path.getsize(sp) == 0:
                missing.append(os.path.relpath(sp, root))
mi = os.path.join(root, "model_index.json")
if os.path.isfile(mi):
    try:
        idx = json.load(open(mi, encoding="utf-8"))
    except Exception as e:
        idx = {}
        missing.append(f"model_index.json（读不了：{e}）")
    for k, v in idx.items():
        if k.startswith("_") or not isinstance(v, list) or not v or v[0] is None:
            continue
        if not os.path.isdir(os.path.join(root, k)):
            missing.append(k + "/")
if missing:
    print(f"权重不完整：{root} 缺 {len(missing)} 项，例如：" + "，".join(missing[:6]))
    sys.exit(1)
PY
}

# drive_copy_with_retry <drive_uri> <本地目录>
# Drive 每分钟请求数有配额（共享 client_id 尤其容易 403），限速 + 多轮重试；
# rclone copy 是增量的，每轮只补没拉完的文件。
# 并发参数是 2026-11-20 在 G4 上实测选的（同一 38GB 目录各拉 40 秒）：
#   4 文件 × 默认 4 段 ≈ 80 MiB/s；8 文件 × 8 段 + tpslimit 6 ≈ 225~290 MiB/s，两次都稳；
#   每文件 16 段 40 秒一字节没拉到，tpslimit 20 开头快随后卡住，都别用。
# 进度用 NOTICE 级别写进 setup.log，queue_ctl 的 wait_setup 会读出来显示"下载权重 x / y"。
drive_copy_with_retry() {
  local src="$1" dst="$2" attempt
  for attempt in 1 2 3; do
    if rclone --config "$RCLONE_CONF" copy "$src" "$dst" \
      --disable http2 --drive-chunk-size 64M \
      --transfers 8 --checkers 4 --tpslimit 6 --tpslimit-burst 6 \
      --multi-thread-streams 8 --multi-thread-cutoff 128M \
      --retries 3 --retries-sleep 20s --low-level-retries 10 \
      --timeout 60s --contimeout 15s \
      --exclude ".ready" --exclude ".cache/**" --exclude "*.lock" \
      --stats 10s --stats-one-line --stats-log-level NOTICE; then
      return 0
    fi
    echo "WARN: Drive 拉取第 ${attempt}/3 轮没拉全（多半是 Drive 限流 403），$((attempt * 30))s 后续拉..."
    sleep $((attempt * 30))
  done
  return 1
}

# sync_model_dir <drive相对models路径> <本地目录> <HF仓库> <python路径> <校验函数名>
# 完整 = 调用方的校验函数 && 通用分片完整性校验 都通过。
sync_model_dir() {
  local drive_sub="$1"
  local local_dir="$2"
  local hf_repo="$3"
  local py_bin="$4"
  local verify_fn="$5"
  local drive_uri="gdrive:models/$drive_sub"

  _model_ok() { "$verify_fn" "$local_dir" && weights_complete "$local_dir" "$py_bin"; }

  mkdir -p "$local_dir"
  if _model_ok; then
    echo "本地权重已完整：$local_dir"
    return 0
  fi

  local drive_had=0
  if has_rclone; then
    local entries
    entries=$(rclone --config "$RCLONE_CONF" --disable http2 lsf "$drive_uri" --max-depth 1 2>/dev/null | head -n 5 || true)
    if [ -n "$entries" ]; then
      drive_had=1
      echo "发现 Drive 权重缓存 $drive_uri，优先拉取..."
      if ! drive_copy_with_retry "$drive_uri" "$local_dir"; then
        echo "WARN: Drive 拉取多轮仍未完全成功。"
      fi
    fi
  fi

  if ! _model_ok; then
    echo "从 Hugging Face 补齐 $hf_repo -> $local_dir（已拉到的文件会按哈希跳过）..."
    "$py_bin" - "$hf_repo" "$local_dir" <<'PY'
import os, sys
for k in ("HF_TOKEN", "HUGGING_FACE_HUB_TOKEN", "HUGGINGFACE_HUB_TOKEN"):
    os.environ.pop(k, None)
os.environ["HF_HUB_DISABLE_IMPLICIT_TOKEN"] = "1"
from huggingface_hub import snapshot_download
repo_id, local_dir = sys.argv[1], sys.argv[2]
snapshot_download(repo_id=repo_id, local_dir=local_dir)
PY
    if ! _model_ok; then
      echo "ERROR: $hf_repo 下载后校验仍未通过：$local_dir"
      ls -la "$local_dir" || true
      return 1
    fi

    if has_rclone && [ "$drive_had" -eq 0 ]; then
      echo "首次下载完成，回存权重到 $drive_uri 供后续机器复用..."
      rclone --config "$RCLONE_CONF" copy "$local_dir" "$drive_uri" \
        --disable http2 --drive-chunk-size 64M \
        --transfers 3 --checkers 6 \
        --exclude ".cache/**" --exclude "*.lock" --exclude ".ready" \
        --timeout 60s --contimeout 20s --retries 3 --stats 15s --stats-one-line || true
      "$py_bin" - "$local_dir" "$hf_repo" <<'PY'
import json, os, sys, time
root, repo = sys.argv[1], sys.argv[2]
total = 0
cnt = 0
for dp, dn, fns in os.walk(root):
    dn[:] = [d for d in dn if d != ".cache"]
    for fn in fns:
        if fn.endswith(".lock") or fn == ".ready":
            continue
        total += os.path.getsize(os.path.join(dp, fn))
        cnt += 1
with open(os.path.join(root, ".ready"), "w", encoding="utf-8") as f:
    json.dump({"repo_id": repo, "file_count": cnt, "total_bytes": total,
               "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}, f, indent=2)
PY
      rclone --config "$RCLONE_CONF" --disable http2 copyto "$local_dir/.ready" "$drive_uri/.ready" || true
    fi
  fi
  return 0
}

# sync_single_file <drive相对models文件路径> <本地目标文件> <HF仓库> <HF内相对文件路径> <python路径>
sync_single_file() {
  local drive_rel="$1"
  local dst="$2"
  local hf_repo="$3"
  local hf_file="$4"
  local py_bin="$5"

  [ -s "$dst" ] && { echo "已有文件：$dst"; return 0; }
  mkdir -p "$(dirname "$dst")"

  if has_rclone; then
    if rclone --config "$RCLONE_CONF" --disable http2 copyto "gdrive:models/$drive_rel" "$dst" \
      --drive-chunk-size 64M --retries 2 --low-level-retries 3 -q 2>/dev/null && [ -s "$dst" ]; then
      echo "从 Drive 拉回：$drive_rel"
      return 0
    fi
  fi

  echo "从 Hugging Face 下载单文件 $hf_repo :: $hf_file -> $dst ..."
  "$py_bin" - "$hf_repo" "$hf_file" "$dst" <<'PY'
import os, shutil, sys
for k in ("HF_TOKEN", "HUGGING_FACE_HUB_TOKEN", "HUGGINGFACE_HUB_TOKEN"):
    os.environ.pop(k, None)
os.environ["HF_HUB_DISABLE_IMPLICIT_TOKEN"] = "1"
from huggingface_hub import hf_hub_download
repo_id, filename, dst = sys.argv[1], sys.argv[2], sys.argv[3]
p = hf_hub_download(repo_id=repo_id, filename=filename)
os.makedirs(os.path.dirname(dst), exist_ok=True)
shutil.copyfile(p, dst)
PY
  [ -s "$dst" ] || { echo "ERROR: 下载失败 $dst"; return 1; }

  if has_rclone; then
    rclone --config "$RCLONE_CONF" --disable http2 copyto "$dst" "gdrive:models/$drive_rel" --drive-chunk-size 64M -q || true
  fi
  return 0
}
