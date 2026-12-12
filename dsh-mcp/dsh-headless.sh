#!/bin/zsh
# 在当前目录用源码版 DSH 的 headless profile 跑一个任务（~/.dsh，凭据由 DSH 自己读）。
# 用法：dsh-headless.sh [模型文件名，默认 cn_deepseek-v4.1-flash] -- [--json] "任务"
# 路径可用 DSH_ROOT（默认 ~/dsh）、DSH_CLI_PATH、DSH_NODE_PATH（默认 PATH 里的 node）覆盖。
# 自动换模型（限流回退）只在 MCP 桥接 server.mjs 里做；这个脚本只跑指定的一个模型。
set -euo pipefail
here=${0:A:h}
model=cn_deepseek-v4.1-flash
if [[ $# -gt 0 && $1 != -- ]]; then model=$1; shift; fi
[[ ${1:-} == -- ]] && shift
unset DSH_HOME
dsh_root=${DSH_ROOT:-$HOME/dsh}
exec ${DSH_NODE_PATH:-node} \
  ${DSH_CLI_PATH:-$dsh_root/apps/cli/lib/bin.js} --profile headless \
  --patch "$here/models/$model.yml" "$@"
