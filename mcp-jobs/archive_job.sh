#!/bin/bash
# archive_job.sh —— 把任务原文（或任意文件）原样追加进 AUDIT 文件，规划会话不用手抄。
# 用法：
#   archive_job.sh [--jobs-dir <目录>] (<job_id> | --file <路径> --key <键>) <AUDIT 文件> <标题>
# 任务目录：--jobs-dir > 环境变量 AI_JOBS_DIR > 当前目录下的 tmp/ai-jobs；原文取 <任务目录>/<job_id>/final.md。
# 幂等：AUDIT 里已经有整行 "<!-- archived-job: <键> -->" 就只打印"已存过"，文件一个字节都不改。
#       幂等标记写在每一块的最后一行：追加中途断了只会留下没标记的半块，重试会再追加一整块。
#       已知限制：原文里如果正好有一整行本任务自己的完成标记，会被误判成"已存过"（P2 挂账，几乎不会发生）。
# 并发：用 mkdir 在 <AUDIT 文件>.archive.lock 上建锁，最多等 30 秒；锁里写本次令牌，退出时只删自己的锁。
#       建锁成功后立刻记"已建锁"；令牌写失败（空 / 只写了一半）时 cleanup 也会把这次建的锁删掉。
# 自测：bash archive_job.sh --selftest（在 mktemp -d 临时目录里做）
set -u

PROG="archive_job.sh"
LOCK_WAIT_SEC=30

SELF="$0"
case "${SELF}" in
  /*) ;;
  *) SELF="$(cd "$(dirname "${SELF}")" && pwd)/$(basename "${SELF}")" ;;
esac

usage() {
  cat <<'EOF'
用法：archive_job.sh [--jobs-dir <目录>] (<job_id> | --file <路径> --key <键>) <AUDIT 文件> <标题>
  --jobs-dir <目录>  任务目录（默认环境变量 AI_JOBS_DIR，再没有就用 ./tmp/ai-jobs）
  --file <路径>      直接存档这个文件，键用 --key 给
  --key <键>         和 --file 一起用，写进 "<!-- archived-job: <键> -->"；键里有换行会被拒绝
退出码：0 成功或已存过 / 1 原文不存在或为空（AUDIT 文件不改）/ 2 键里有换行 / 5 用法错或写失败
说明：存档标记写在每一块的最后一行。如果追加中途被打断，只会留下没标记的半块，再跑一次会补上一整块
      （允许留一段重复的半块）。已知限制：原文里如果正好有一整行 "<!-- archived-job: <键> -->"，
      重试时会把它当成完成标记、误判"已存过"（P2 挂账，现实中几乎不会发生）。
EOF
}

iso_now() {
  python3 -c 'import datetime; print(datetime.datetime.now(datetime.timezone.utc).astimezone().isoformat(timespec="seconds"))'
}

new_token() {
  python3 -c 'import os,time,random; print("%d-%d-%06x" % (int(time.time()), os.getpid(), random.SystemRandom().randrange(1 << 24)))' 2>/dev/null
}

abspath() {   # $1 路径 -> 绝对路径（不要求存在）
  case "$1" in
    /*) printf '%s' "$1" ;;
    *) printf '%s/%s' "$(pwd)" "$1" ;;
  esac
}

# ============================== 自测 ==============================
selftest() {
  local n=0 bad=0 TMP
  TMP="$(mktemp -d)" || { echo "自测：建临时目录失败"; exit 1; }
  trap 'rm -rf "${TMP}"' EXIT
  JOBS="${TMP}/jobs"
  mkdir -p "${JOBS}/job-a" "${JOBS}/job-b" "${JOBS}/job-empty" "${JOBS}/job-g" "${JOBS}/job-quote"
  printf 'AAA1\nAAA2\nAAA3\n' > "${JOBS}/job-a/final.md"
  printf 'BBB1\nBBB2\nBBB3\n' > "${JOBS}/job-b/final.md"
  printf 'GGG1\n' > "${JOBS}/job-g/final.md"
  printf '引用一行：<!-- archived-job: job-quote --> 不是整行标记\n正文\n' > "${JOBS}/job-quote/final.md"
  : > "${JOBS}/job-empty/final.md"
  AUDIT="${TMP}/AUDIT_自测.md"

  ok() { n=$((n + 1)); echo "OK   $1"; }
  no() { n=$((n + 1)); bad=$((bad + 1)); echo "BAD  $1"; }
  size() { wc -c < "$1" | tr -d ' '; }
  hash() { shasum "$1" | cut -d' ' -f1; }

  # --- 1. 新建 AUDIT 文件（job_id 模式）；标记在原文之后、块的最后一行 ---
  OUT="$(bash "${SELF}" --jobs-dir "${JOBS}" job-a "${AUDIT}" 标题甲 2>&1)"; RC=$?
  ML="$(grep -nF '<!-- archived-job: job-a -->' "${AUDIT}" 2>/dev/null | head -1 | cut -d: -f1)"
  SL="$(grep -n '^AAA3$' "${AUDIT}" 2>/dev/null | head -1 | cut -d: -f1)"
  if [ "${RC}" = 0 ] && [ -f "${AUDIT}" ] \
     && grep -q '^## 标题甲$' "${AUDIT}" \
     && grep -qxF '<!-- archived-job: job-a -->' "${AUDIT}" \
     && grep -qF "${JOBS}/job-a/final.md" "${AUDIT}" \
     && grep -q '^AAA2$' "${AUDIT}" \
     && [ -n "${ML}" ] && [ -n "${SL}" ] && [ "${ML}" -gt "${SL}" ] \
     && [ "$(tail -n 1 "${AUDIT}")" = "<!-- archived-job: job-a -->" ] \
     && printf '%s\n' "${OUT}" | grep -q '^已存档：job-a → ' \
     && ! printf '%s\n' "${OUT}" | grep -q 'AAA1'; then
    ok "新建 AUDIT：标记在原文之后、是块的最后一行；输出只有一行且不含原文"
  else
    no "新建 AUDIT 不对（退出 ${RC}，标记行 ${ML}，原文末行 ${SL}）：${OUT}"
  fi

  # --- 2. 同一个键存两次，文件字节不变 ---
  B1="$(size "${AUDIT}")"; H1="$(hash "${AUDIT}")"
  OUT="$(bash "${SELF}" --jobs-dir "${JOBS}" job-a "${AUDIT}" 标题甲 2>&1)"; RC=$?
  B2="$(size "${AUDIT}")"; H2="$(hash "${AUDIT}")"
  if [ "${RC}" = 0 ] && [ "${B1}" = "${B2}" ] && [ "${H1}" = "${H2}" ] \
     && printf '%s\n' "${OUT}" | grep -q '^已存过：job-a$'; then
    ok "同一个键存两次：打印\"已存过\"，文件 ${B1} 字节一个字节都没变"
  else
    no "同一个键存两次应不改文件（退出 ${RC}，${B1}→${B2} 字节）：${OUT}"
  fi

  # --- 3. 换一个键追加，原有内容一个字节都不变（前缀比对） ---
  cp "${AUDIT}" "${TMP}/before.md"; OLD="$(size "${AUDIT}")"
  bash "${SELF}" --jobs-dir "${JOBS}" job-b "${AUDIT}" 标题乙 >/dev/null 2>&1; RC=$?
  PREFIX_SAME=0
  head -c "${OLD}" "${AUDIT}" | cmp -s - "${TMP}/before.md" && PREFIX_SAME=1
  if [ "${RC}" = 0 ] && [ "${PREFIX_SAME}" = 1 ] \
     && grep -q '^## 标题乙$' "${AUDIT}" && grep -q '^BBB3$' "${AUDIT}"; then
    ok "换键追加：原有 ${OLD} 字节前缀完全一致，新的一段也进去了"
  else
    no "换键追加时原有内容变了（退出 ${RC}，前缀一致=${PREFIX_SAME}）"
  fi

  # --- 4. 原文不存在 / 为空：退出 1，AUDIT 不变 ---
  H1="$(hash "${AUDIT}")"
  bash "${SELF}" --jobs-dir "${JOBS}" job-没有这个 "${AUDIT}" 标题丙 >/dev/null 2>&1; RC1=$?
  bash "${SELF}" --jobs-dir "${JOBS}" job-empty "${AUDIT}" 标题丁 >/dev/null 2>&1; RC2=$?
  H2="$(hash "${AUDIT}")"
  if [ "${RC1}" = 1 ] && [ "${RC2}" = 1 ] && [ "${H1}" = "${H2}" ]; then
    ok "原文不存在 / 为空：都退出 1，AUDIT 一个字节都没变"
  else
    no "原文不存在 / 为空应退出 1 且不改文件（实际 ${RC1} / ${RC2}）"
  fi

  # --- 5. 两个不同的键同时存档：各出现一次、内容完整、没有互相穿插 ---
  AUDIT2="${TMP}/AUDIT_并发.md"
  bash "${SELF}" --jobs-dir "${JOBS}" job-a "${AUDIT2}" 标题甲 >/dev/null 2>&1 &
  P1=$!
  bash "${SELF}" --jobs-dir "${JOBS}" job-b "${AUDIT2}" 标题乙 >/dev/null 2>&1 &
  P2=$!
  wait "${P1}"; R1=$?
  wait "${P2}"; R2=$?
  CA="$(grep -c '^## 标题甲$' "${AUDIT2}")"
  CB="$(grep -c '^## 标题乙$' "${AUDIT2}")"
  MA="$(grep -cF '<!-- archived-job: job-a -->' "${AUDIT2}")"
  MB="$(grep -cF '<!-- archived-job: job-b -->' "${AUDIT2}")"
  # 每段原文必须是连着三行（没被另一段插进来）
  CONTIG=1
  for f in "AAA1:AAA2:AAA3" "BBB1:BBB2:BBB3"; do
    l1="${f%%:*}"; rest="${f#*:}"; l2="${rest%%:*}"; l3="${rest#*:}"
    printf '%s\n' "$(cat "${AUDIT2}")" | grep -A2 -x "${l1}" | tr '\n' ':' | grep -qF "${l1}:${l2}:${l3}:" || CONTIG=0
  done
  if [ "${R1}" = 0 ] && [ "${R2}" = 0 ] && [ "${CA}" = 1 ] && [ "${CB}" = 1 ] \
     && [ "${MA}" = 1 ] && [ "${MB}" = 1 ] && [ "${CONTIG}" = 1 ]; then
    ok "两个键同时存档：两段各一次、原文连着三行、没有互相穿插"
  else
    no "并发存档不对（退出 ${R1}/${R2}，标题 ${CA}/${CB}，标记 ${MA}/${MB}，连续=${CONTIG}）"
  fi

  # --- 6. --file 加 --key ---
  AUDIT3="${TMP}/AUDIT_文件模式.md"
  printf 'FF1\nFF2\n' > "${TMP}/原文.txt"
  OUT="$(bash "${SELF}" --file "${TMP}/原文.txt" --key 手工键 "${AUDIT3}" 标题戊 2>&1)"; RC=$?
  if [ "${RC}" = 0 ] && grep -qxF '<!-- archived-job: 手工键 -->' "${AUDIT3}" \
     && grep -q '^FF2$' "${AUDIT3}" && grep -qF "${TMP}/原文.txt" "${AUDIT3}" \
     && printf '%s\n' "${OUT}" | grep -q '^已存档：手工键 → '; then
    ok "--file 加 --key：能存档，标记用给的键"
  else
    no "--file 加 --key 不对（退出 ${RC}）：${OUT}"
  fi
  bash "${SELF}" --file "${TMP}/原文.txt" --key 手工键 "${AUDIT3}" 标题戊 >/dev/null 2>&1
  if [ $? = 0 ] && [ "$(grep -cxF '<!-- archived-job: 手工键 -->' "${AUDIT3}")" = 1 ]; then
    ok "--file 模式同一个键存两次也只有一段"
  else
    no "--file 模式同一个键存两次应只有一段"
  fi

  # --- 7. 正文里只是"包含"标记的半行，不能当成已存过（整行匹配） ---
  OUT="$(bash "${SELF}" --jobs-dir "${JOBS}" job-quote "${AUDIT}" 标题己 2>&1)"; RC=$?
  QN="$(grep -cxF '<!-- archived-job: job-quote -->' "${AUDIT}" 2>/dev/null)"
  OUT2="$(bash "${SELF}" --jobs-dir "${JOBS}" job-quote "${AUDIT}" 标题己 2>&1)"; RC2=$?
  if [ "${RC}" = 0 ] && [ "${QN}" = 1 ] && [ "${RC2}" = 0 ] \
     && printf '%s\n' "${OUT2}" | grep -q '^已存过：job-quote$'; then
    ok "正文里含标记的半行不算已存过；第二次才打\"已存过\""
  else
    no "半行标记被误判了（第一次退出 ${RC}，整行标记 ${QN} 个，第二次退出 ${RC2}）：${OUT2}"
  fi

  # --- 8. 已存过但原文件被清理：先判幂等，不能先报"原文不存在" ---
  bash "${SELF}" --jobs-dir "${JOBS}" job-g "${AUDIT}" 标题庚 >/dev/null 2>&1
  rm -f "${JOBS}/job-g/final.md"
  OUT="$(bash "${SELF}" --jobs-dir "${JOBS}" job-g "${AUDIT}" 标题庚 2>&1)"; RC=$?
  if [ "${RC}" = 0 ] && printf '%s\n' "${OUT}" | grep -q '^已存过：job-g$'; then
    ok "已存过但原文件被清理：仍打印\"已存过\"并退出 0"
  else
    no "已存过时应先判幂等（退出 ${RC}）：${OUT}"
  fi

  # --- 9. 键里有换行 → 退出 2，AUDIT 不变 ---
  H1="$(hash "${AUDIT}")"
  BADKEY="$(printf 'a\nb')"
  OUT="$(bash "${SELF}" --file "${TMP}/原文.txt" --key "${BADKEY}" "${AUDIT}" 标题辛 2>&1)"; RC=$?
  H2="$(hash "${AUDIT}")"
  if [ "${RC}" = 2 ] && [ "${H1}" = "${H2}" ]; then
    ok "键里有换行 → 退出 2，AUDIT 一个字节都没变"
  else
    no "键里有换行应退出 2 且不改文件（实际 ${RC}）"
  fi

  # --- 10. 等锁时收到 TERM → 退出 143，别人的锁不动 ---
  AUDIT4="${TMP}/AUDIT_信号.md"
  mkdir "${AUDIT4}.archive.lock" || no "信号测试：建别人的锁失败"
  printf '别人的令牌\n' > "${AUDIT4}.archive.lock/token"
  bash "${SELF}" --file "${TMP}/原文.txt" --key 信号键 "${AUDIT4}" 标题壬 >/dev/null 2>&1 &
  SPID=$!
  sleep 0.5
  kill -TERM "${SPID}" 2>/dev/null
  wait "${SPID}" 2>/dev/null; SRC_RC=$?
  if [ "${SRC_RC}" = 143 ] && [ -d "${AUDIT4}.archive.lock" ] && [ ! -f "${AUDIT4}" ]; then
    ok "等锁时收到 TERM → 退出 143，没追加、没删别人的锁"
  else
    no "信号处理不对（退出 ${SRC_RC}，别人的锁还在=$([ -d "${AUDIT4}.archive.lock" ] && echo 是 || echo 否)，AUDIT 已建=$([ -f "${AUDIT4}" ] && echo 是 || echo 否)）"
  fi
  rm -rf "${AUDIT4}.archive.lock"

  # --- 11. --help 写明"标记在最后一行 / 断了会补一整块" ---
  OUT="$(bash "${SELF}" --help 2>&1)"
  if printf '%s\n' "${OUT}" | grep -q '最后一行' && printf '%s\n' "${OUT}" | grep -q '半块'; then
    ok "--help 写明了标记在块的最后一行、断了会补一整块"
  else
    no "--help 没写清楚标记位置和中断重试（${OUT}）"
  fi

  # --- 12. 写锁令牌失败 → 退出 5，这次建的锁目录要撤掉（不然后面 30 秒都进不来） ---
  AUDIT5="${TMP}/AUDIT_令牌失败.md"
  OUT="$(ARCHIVE_JOB_TEST_FAULT=token_fail bash "${SELF}" --file "${TMP}/原文.txt" --key 令牌失败键 "${AUDIT5}" 标题癸 2>&1)"; RC=$?
  if [ "${RC}" = 5 ] && [ ! -e "${AUDIT5}.archive.lock" ] && [ ! -f "${AUDIT5}" ]; then
    ok "写锁令牌失败 → 退出 5，锁目录撤掉了、AUDIT 没建"
  else
    no "写锁令牌失败应退出 5 并撤掉锁（实际退出 ${RC}，锁还在=$([ -e "${AUDIT5}.archive.lock" ] && echo 是 || echo 否)，AUDIT 已建=$([ -f "${AUDIT5}" ] && echo 是 || echo 否)）：${OUT}"
  fi

  # --- 12b. 信号正好落在 mkdir 返回、LOCK_HELD=1 之前：记下信号，登记完再清理退出 ---
  AUDIT6="${TMP}/AUDIT_初始化信号.md"
  OUT="$(ARCHIVE_JOB_TEST_FAULT=signal_after_mkdir bash "${SELF}" --file "${TMP}/原文.txt" --key 初始化信号键 "${AUDIT6}" 标题子 2>&1)"; RC=$?
  if [ "${RC}" = 143 ] && [ ! -e "${AUDIT6}.archive.lock" ] && [ ! -f "${AUDIT6}" ]; then
    ok "初始化（mkdir 到登记所有权）期间收到 TERM → 退出 143，锁目录撤掉了、AUDIT 没建"
  else
    no "初始化期间收到 TERM 应记下信号、登记后清理退出 143（实际 ${RC}，锁还在=$([ -e "${AUDIT6}.archive.lock" ] && echo 是 || echo 否)，AUDIT 已建=$([ -f "${AUDIT6}" ] && echo 是 || echo 否)）：${OUT}"
  fi

  # --- 13. 锁目录不许残留 ---
  if [ -e "${AUDIT3}.archive.lock" ] || [ -e "${AUDIT}.archive.lock" ]; then
    no "自测跑完还留着锁目录"
  else
    ok "跑完没有残留的 .archive.lock 锁目录"
  fi

  if [ "${bad}" = 0 ]; then echo "== 自测通过：${n} 项 =="; exit 0; fi
  echo "== 自测不过：${n} 项里 ${bad} 项不对 =="
  exit 1
}

# ============================== 正常跑 ==============================
JOBSDIR="${AI_JOBS_DIR:-$(pwd)/tmp/ai-jobs}"
JOB_ID=''
SRC=''
KEY=''
POS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --selftest) selftest ;;
    --jobs-dir) [ $# -ge 2 ] || { echo "${PROG}：--jobs-dir 后面缺目录" >&2; usage >&2; exit 5; }; JOBSDIR="$2"; shift 2 ;;
    --jobs-dir=*) JOBSDIR="${1#--jobs-dir=}"; shift ;;
    --file) [ $# -ge 2 ] || { echo "${PROG}：--file 后面缺路径" >&2; usage >&2; exit 5; }; SRC="$2"; shift 2 ;;
    --file=*) SRC="${1#--file=}"; shift ;;
    --key) [ $# -ge 2 ] || { echo "${PROG}：--key 后面缺键" >&2; usage >&2; exit 5; }; KEY="$2"; shift 2 ;;
    --key=*) KEY="${1#--key=}"; shift ;;
    -h|--help) usage; exit 0 ;;
    -*) echo "${PROG}：认不出的选项 $1" >&2; usage >&2; exit 5 ;;
    *) POS+=("$1"); shift ;;
  esac
done

if [ -n "${SRC}" ]; then
  [ -n "${KEY}" ] || { echo "${PROG}：--file 要配 --key" >&2; usage >&2; exit 5; }
  [ ${#POS[@]} = 2 ] || { echo "${PROG}：要两个参数：<AUDIT 文件> <标题>" >&2; usage >&2; exit 5; }
  AUDIT="${POS[0]}"
  TITLE="${POS[1]}"
else
  [ ${#POS[@]} = 3 ] || { echo "${PROG}：要三个参数：<job_id> <AUDIT 文件> <标题>（或者 --file + --key）" >&2; usage >&2; exit 5; }
  JOB_ID="${POS[0]}"
  AUDIT="${POS[1]}"
  TITLE="${POS[2]}"
  KEY="${JOB_ID}"
  SRC="${JOBSDIR}/${JOB_ID}/final.md"
fi

# 键要写进一行 HTML 注释：有换行就拒绝，免得把幂等标记拆成两行
case "${KEY}" in
  *$'\n'*) echo "${PROG}：键里有换行，拒绝存档" >&2; exit 2 ;;
esac

SRC_ABS="$(abspath "${SRC}")"
AUDIT_DIR="$(dirname "${AUDIT}")"
[ -d "${AUDIT_DIR}" ] || mkdir -p "${AUDIT_DIR}" || { echo "${PROG}：建不了目录：${AUDIT_DIR}" >&2; exit 5; }
LOCK="${AUDIT}.archive.lock"
LOCK_HELD=0
LOCK_TOKEN=''
TMPF=''
INIT_PHASE=0          # 1 = 从 mkdir 到令牌登记完；这期间收到信号只记标志
PENDING_SIGNAL=''

cleanup() {
  if [ -n "${TMPF}" ]; then rm -f "${TMPF}"; TMPF=''; fi
  if [ "${LOCK_HELD}" = 1 ]; then
    # 这个锁目录是这次 mkdir 出来的：令牌文件没写出来 / 是空的 / 只写了一半 / 就是自己的，都删掉；
    # 只有"看起来是别人的完整令牌"才不碰（说明锁被 break 掉、又被别人重新建了）。
    local TK=''
    [ -f "${LOCK}/token" ] && TK="$(cat "${LOCK}/token" 2>/dev/null)"
    case "${TK}" in
      ''|"${LOCK_TOKEN}") rm -rf "${LOCK}" 2>/dev/null ;;
      *-*-*) : ;;
      *) rm -rf "${LOCK}" 2>/dev/null ;;
    esac
    LOCK_HELD=0
  fi
}

# 写本次锁令牌：先写临时名再 mv，令牌文件要么不存在、要么是完整的一行。
# ARCHIVE_JOB_TEST_FAULT=token_fail 只给 --selftest 做"令牌写入失败"的故障注入。
write_token() {
  [ "${ARCHIVE_JOB_TEST_FAULT:-}" = "token_fail" ] && return 1
  printf '%s\n' "${LOCK_TOKEN}" > "${LOCK}/token.tmp.$$" 2>/dev/null || return 1
  mv "${LOCK}/token.tmp.$$" "${LOCK}/token" 2>/dev/null || return 1
  return 0
}
# 初始化（mkdir 到登记所有权）期间收到 INT/TERM 只记一个标志：信号可能正好落在
# mkdir 返回、LOCK_HELD=1 之前，立刻 cleanup 会因为还没记“已建锁”而漏删。
# 等令牌写完（所有权登记完）再检查标志、统一清理退出。
on_int() { if [ "${INIT_PHASE}" = 1 ]; then PENDING_SIGNAL=INT; return 0; fi; cleanup; exit 130; }
on_term() { if [ "${INIT_PHASE}" = 1 ]; then PENDING_SIGNAL=TERM; return 0; fi; cleanup; exit 143; }
trap cleanup EXIT
trap on_int INT
trap on_term TERM

# ---------- 加锁（mkdir 原子；最多等 30 秒） ----------
i=0
while :; do
  INIT_PHASE=1
  if mkdir "${LOCK}" 2>/dev/null; then
    # 故障注入：模拟 TERM 正好落在 mkdir 返回、LOCK_HELD=1 之前
    if [ "${ARCHIVE_JOB_TEST_FAULT:-}" = "signal_after_mkdir" ]; then kill -TERM $$ 2>/dev/null; fi
    LOCK_HELD=1          # mkdir 一成功立刻记"已建锁"，后面令牌写失败/被信号打断都靠它撤锁
    break
  fi
  INIT_PHASE=0
  if [ -n "${PENDING_SIGNAL}" ]; then
    if [ "${PENDING_SIGNAL}" = INT ]; then cleanup; exit 130; fi
    cleanup; exit 143
  fi
  i=$((i + 1))
  if [ "${i}" -gt $((LOCK_WAIT_SEC * 10)) ]; then
    echo "${PROG}：等锁超时（${LOCK_WAIT_SEC} 秒）：${LOCK}" >&2
    exit 5
  fi
  sleep 0.1
done
LOCK_TOKEN="$(new_token)"
[ -n "${LOCK_TOKEN}" ] || LOCK_TOKEN="$$-$(date +%s)-${RANDOM}"
if ! write_token; then
  echo "${PROG}：写锁令牌失败，放弃这次存档" >&2
  exit 5
fi
INIT_PHASE=0
if [ -n "${PENDING_SIGNAL}" ]; then
  if [ "${PENDING_SIGNAL}" = INT ]; then cleanup; exit 130; fi
  cleanup; exit 143
fi

# ---------- 幂等：已经有这个键就什么都不做（整行匹配，且先于读原文） ----------
if [ -f "${AUDIT}" ] && grep -qxF -- "<!-- archived-job: ${KEY} -->" "${AUDIT}"; then
  echo "已存过：${KEY}"
  exit 0
fi

# ---------- 准备阶段：每一步都检查返回值，失败就退出、不追加 ----------
if [ ! -f "${SRC}" ]; then echo "${PROG}：原文不存在：${SRC}" >&2; exit 1; fi
if [ ! -s "${SRC}" ]; then echo "${PROG}：原文是空的：${SRC}" >&2; exit 1; fi
if ! grep -q '[^[:space:]]' "${SRC}" 2>/dev/null; then echo "${PROG}：原文只有空白：${SRC}" >&2; exit 1; fi

STAMP="$(iso_now)"
if [ -z "${STAMP}" ]; then echo "${PROG}：取存档时间失败" >&2; exit 5; fi
TMPF="$(mktemp "${TMPDIR:-/tmp}/archive_job.XXXXXX")" || { echo "${PROG}：建临时文件失败" >&2; exit 5; }
if ! : > "${TMPF}"; then echo "${PROG}：清空临时文件失败" >&2; exit 5; fi
if ! printf '\n## %s\n' "${TITLE}" >> "${TMPF}"; then echo "${PROG}：写临时文件失败（标题）" >&2; exit 5; fi
if ! printf '> 来源：%s，存档时间：%s\n\n' "${SRC_ABS}" "${STAMP}" >> "${TMPF}"; then echo "${PROG}：写临时文件失败（来源）" >&2; exit 5; fi
if ! cat -- "${SRC}" >> "${TMPF}"; then echo "${PROG}：读原文失败：${SRC}" >&2; exit 5; fi
# 标记放在块的最后一行：追加断了只会留下没标记的半块，重试会再补一整块
if ! printf '\n<!-- archived-job: %s -->\n' "${KEY}" >> "${TMPF}"; then echo "${PROG}：写临时文件失败（标记）" >&2; exit 5; fi

BYTES="$(wc -c < "${TMPF}" | tr -d ' ')"
if ! cat -- "${TMPF}" >> "${AUDIT}" 2>/dev/null; then
  echo "${PROG}：写不进 ${AUDIT}（可能只写了半块；重试会补一整块）" >&2
  exit 5
fi
echo "已存档：${KEY} → ${AUDIT}（${BYTES} 字节）"
exit 0
