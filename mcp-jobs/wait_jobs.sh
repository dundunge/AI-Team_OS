#!/bin/bash
# wait_jobs.sh —— 一次唤醒：等一个或多个 AI 后台任务结束，把结论整段打出来。
# 用法：
#   wait_jobs.sh [--jobs-dir <目录>] [--any] [--deadline-min <分钟，默认 180>] [--poll-sec <秒，默认 15>] <job_id>...
# 任务目录：--jobs-dir > 环境变量 AI_JOBS_DIR > 当前目录下的 tmp/ai-jobs；每个任务是 <任务目录>/<job_id>/。
# 只读 <任务目录>/<job_id>/ 下的 status.json、result.json、final.md，不写任务目录里任何文件。
# 多个任务用一个轮询循环：每轮把没结束的任务各看一遍，各自记失联次数和 final.md 宽限期；
# 下次唤醒取「普通轮询间隔、最近的 final 宽限截止、整体截止」三者里最早的，宽限期不会被长轮询拖住。
# 整体截止时间到了就停。--any 时谁先结束就返回，不等别的任务；同一轮有几个结束时优先挑 done 的。
# 退出码（多个任务取最大值）：0 done / 1 failed / 2 cancelled / 3 lost 或判定失联 /
#                              4 超过截止时间 / 5 用法错或任务目录不存在 / 6 结果不完整
# 自测：bash wait_jobs.sh --selftest（在 mktemp -d 临时目录里做，不碰真实任务目录）
set -u

PROG="wait_jobs.sh"
GRACE_SEC=10            # done / failed 之后再等 final.md 的秒数
STALE_QUEUED_SEC=60     # 没有 workerPid 时，createdAt 过去这么多秒就算失联

# ps 能不能用（判断 worker 失联靠它；有些沙箱不让执行 /bin/ps，这时退一步只看进程号在不在）
if /bin/ps -p $$ >/dev/null 2>&1; then PS_OK=1; else PS_OK=0; fi

SELF="$0"
case "${SELF}" in
  /*) ;;
  *) SELF="$(cd "$(dirname "${SELF}")" && pwd)/$(basename "${SELF}")" ;;
esac

usage() {
  cat <<'EOF'
用法：wait_jobs.sh [--jobs-dir <目录>] [--any] [--deadline-min <分钟，默认 180>] [--poll-sec <秒，默认 15>] <job_id>...
  --jobs-dir <目录>   任务目录（默认环境变量 AI_JOBS_DIR，再没有就用 ./tmp/ai-jobs）
  --any               任何一个任务结束就返回（其余的打印成 "<job_id> 仍在跑（<state>）"）；
                      同一轮有几个结束时优先挑 done 的，都结束了也照这个规则
  --deadline-min <分> 截止时间，默认 180 分钟（只接受 ^[0-9]+([.][0-9]+)?$）
  --poll-sec <秒>     轮询间隔，默认 15 秒（只接受 ^[0-9]+([.][0-9]+)?$）
退出码：0 done / 1 failed / 2 cancelled / 3 lost 或失联 / 4 超截止 / 5 用法错 / 6 结果不完整
EOF
}

now_cs() { python3 -c 'import time; print(int(time.time() * 100))'; }

# 连续空白压成一个、去掉首尾空白。ps 的 lstart 和 JSON 的 workerStart 都过这一道。
norm_ws() { printf '%s\n' "$1" | awk '{$1=$1; print}'; }

# 读 status.json，打印 KEY<TAB>VALUE；坏 JSON / 读不到就打 BAD<TAB>1
read_status_fields() {
  python3 - "$1" <<'PY'
import json, sys
p = sys.argv[1]
try:
    with open(p, 'r', encoding='utf-8', errors='replace') as f:
        st = json.load(f)
except Exception:
    print('BAD\t1')
    sys.exit(0)
if not isinstance(st, dict):
    print('BAD\t1')
    sys.exit(0)
for k in ('state', 'workerPid', 'workerStart', 'createdAt', 'startedAt', 'endedAt', 'error'):
    v = st.get(k)
    if v is None:
        v = ''
    elif isinstance(v, str):
        v = ' '.join(v.split())
    else:
        v = str(v)
    print('%s\t%s' % (k, v))
PY
}

# 读一次状态：设置 S_STATE（坏 JSON 时是空）、S_PID、S_START、S_CREATED、S_STARTED、S_ENDED、S_ERROR
load_status() {
  S_STATE=''; S_PID=''; S_START=''; S_CREATED=''; S_STARTED=''; S_ENDED=''; S_ERROR=''
  local f="$WORK/fields.txt"
  read_status_fields "$1" > "$f" 2>/dev/null || { S_STATE=''; return 0; }
  local k v
  while IFS="$(printf '\t')" read -r k v; do
    case "$k" in
      BAD) S_STATE='' ;;
      state) S_STATE="$v" ;;
      workerPid) S_PID="$v" ;;
      workerStart) S_START="$v" ;;
      createdAt) S_CREATED="$v" ;;
      startedAt) S_STARTED="$v" ;;
      endedAt) S_ENDED="$v" ;;
      error) S_ERROR="$v" ;;
    esac
  done < "$f"
  return 0
}

proc_start_time() {
  LC_ALL=C /bin/ps -o lstart= -p "$1" 2>/dev/null | awk '{$1=$1; print}'
}

# worker 是否还活着（活着返回 0，失联返回 1）
worker_alive() {
  local st age
  if [ -n "${S_PID}" ]; then
    if [ "${PS_OK}" = 1 ]; then
      st="$(proc_start_time "${S_PID}")"
      [ -n "${st}" ] || return 1                                   # 进程已经不在了
      if [ -n "${S_START}" ] && [ "${st}" != "$(norm_ws "${S_START}")" ]; then  # 进程号被别的进程复用了
        return 1
      fi
      return 0
    fi
    # ps 用不了（例如被执行沙箱禁掉）：只能看这个进程号还在不在
    kill -0 "${S_PID}" 2>/dev/null && return 0
    return 1
  fi
  # 没有 workerPid：看 createdAt 过去多久
  [ -n "${S_CREATED}" ] || return 0
  age="$(python3 - "${S_CREATED}" <<'PY'
import sys, datetime
s = sys.argv[1].strip().replace('Z', '+00:00')
try:
    t = datetime.datetime.fromisoformat(s)
except Exception:
    print(-1); raise SystemExit
if t.tzinfo is None:
    t = t.replace(tzinfo=datetime.timezone.utc)
now = datetime.datetime.now(datetime.timezone.utc)
print(int((now - t).total_seconds()))
PY
)"
  case "${age}" in ''|*[!0-9-]*) return 0 ;; esac
  [ "${age}" -ge "${STALE_QUEUED_SEC}" ] && return 1
  return 0
}

safe_id() { printf '%s' "$1" | tr -c 'A-Za-z0-9._-' '_'; }

# 每个任务自己的状态文件（都在本次运行的临时目录里）
rc_file()    { printf '%s/rc.%s' "$WORK" "$(safe_id "$1")"; }
state_file() { printf '%s/state.%s' "$WORK" "$(safe_id "$1")"; }
base_file()  { printf '%s/base.%s' "$WORK" "$(safe_id "$1")"; }
grace_file() { printf '%s/grace.%s' "$WORK" "$(safe_id "$1")"; }
streak_file(){ printf '%s/streak.%s' "$WORK" "$(safe_id "$1")"; }

# 轮询一个任务：结束了就写 rc.<id>；没结束就更新 state.<id>、失联次数、final.md 宽限期。
# 每个任务各自记账，互不等待。
poll_job() {
  local id="$1" dir="$JOBSDIR/$1" sid rf sf bf gf now n g
  sid="$(safe_id "$id")"
  rf="$(rc_file "$id")"; sf="$(state_file "$id")"; bf="$(base_file "$id")"; gf="$(grace_file "$id")"
  [ -f "${rf}" ] && return 0
  now="$(now_cs)"

  # 已经到终态、在等 final.md：宽限期各自算，不叠加
  if [ -f "${gf}" ]; then
    if [ -f "${dir}/final.md" ]; then
      cat "${bf}" > "${rf}"
    else
      g="$(cat "${gf}" 2>/dev/null)"
      case "${g}" in ''|*[!0-9]*) g="${now}" ;; esac
      [ "${now}" -ge "${g}" ] && printf '6\n' > "${rf}"
    fi
    return 0
  fi

  load_status "${dir}/status.json"
  [ -n "${S_STATE}" ] || return 0                    # 坏 JSON / 还没写出来：这轮当没读到
  printf '%s\n' "${S_STATE}" > "${sf}"
  case "${S_STATE}" in
    done)    printf '0\n' > "${bf}" ;;
    failed)  printf '1\n' > "${bf}" ;;
    cancelled) printf '2\n' > "${rf}"; return 0 ;;
    lost)      printf '3\n' > "${rf}"; return 0 ;;
    queued|running)
      if worker_alive; then rm -f "$(streak_file "$id")"; return 0; fi
      n=0
      [ -f "$(streak_file "$id")" ] && n="$(cat "$(streak_file "$id")" 2>/dev/null)"
      case "${n}" in ''|*[!0-9]*) n=0 ;; esac
      n=$((n + 1))
      printf '%s\n' "${n}" > "$(streak_file "$id")"
      if [ "${n}" -ge 2 ]; then printf '3\n' > "${rf}"; printf 'lost\n' > "${sf}"; fi
      return 0
      ;;
    *) return 0 ;;                                   # 认不出的状态：继续等
  esac

  # done / failed 之后再等 final.md；文件已经在了就直接结束
  if [ -f "${dir}/final.md" ]; then
    cat "${bf}" > "${rf}"
  else
    printf '%s\n' "$((now + GRACE_SEC * 100))" > "${gf}"
  fi
  return 0
}

# 下一次唤醒时间（百分之一秒）：普通轮询间隔、还在跑的任务的 final 宽限截止、整体截止，三者取最早。
# 已经有退出码的任务不再参与：它过去的宽限截止不能把睡眠压成 0.01 秒空转。
compute_wake() {
  local now="$1" wake id gf g
  wake=$((now + POLL_CS))
  [ "${DEADLINE_CS}" -lt "${wake}" ] && wake="${DEADLINE_CS}"
  for id in "${IDS[@]}"; do
    [ -f "$(rc_file "${id}")" ] && continue
    gf="$(grace_file "${id}")"
    [ -f "${gf}" ] || continue
    g="$(cat "${gf}" 2>/dev/null)"
    case "${g}" in ''|*[!0-9]*) continue ;; esac
    [ "${g}" -lt "${wake}" ] && wake="${g}"
  done
  printf '%s\n' "${wake}"
}

elapsed_min() {
  python3 - "$1" <<'PY'
import sys, os, json, datetime
d = sys.argv[1]
def parse(s):
    if not s or not isinstance(s, str):
        return None
    try:
        t = datetime.datetime.fromisoformat(s.strip().replace('Z', '+00:00'))
    except Exception:
        return None
    if t.tzinfo is None:
        t = t.replace(tzinfo=datetime.timezone.utc)
    return t
st = {}
try:
    with open(os.path.join(d, 'status.json'), 'r', encoding='utf-8', errors='replace') as f:
        st = json.load(f)
except Exception:
    st = {}
if not isinstance(st, dict):
    st = {}
a = parse(st.get('startedAt')) or parse(st.get('createdAt'))
b = parse(st.get('endedAt')) or datetime.datetime.now(datetime.timezone.utc)
print(0 if a is None else max(0, int((b - a).total_seconds() // 60)))
PY
}

# 打印 final.md 里的一节（标题这行到下一个 ## 之前），不截断
print_section() {
  awk -v h="$1" '
    index($0, h) == 1 { on = 1; print; next }
    on && /^## / { on = 0 }
    on { print }
  ' "$2"
}

print_result() {
  local id="$1" state="$2" rc="$3" dir="$JOBSDIR/$1" final="$JOBSDIR/$1/final.md"
  echo "== ${id} ${state} 退出码 ${rc} 用时 $(elapsed_min "${dir}") 分 =="
  if [ ! -f "${final}" ]; then
    load_status "${dir}/status.json"
    if [ -n "${S_ERROR}" ]; then
      echo "${S_ERROR}"
    else
      echo "（没有 final.md，状态 ${state}）"
    fi
    return 0
  fi
  local shown=0
  if grep -q '^## 结论' "${final}"; then print_section '## 结论' "${final}"; shown=1; fi
  if grep -q '^## 问题清单' "${final}"; then print_section '## 问题清单' "${final}"; shown=1; fi
  if [ "${shown}" = 0 ]; then head -30 "${final}"; fi
  grep '^\[dsh-mcp\]' "${final}"
  echo "全文：${final}"
}

is_number() {
  case "$1" in ''|*[!0-9.]*) return 1 ;; esac
  [[ "$1" =~ ^[0-9]+([.][0-9]+)?$ ]] || return 1
  return 0
}

# ============================== 自测 ==============================
selftest() {
  local n=0 bad=0 TMP
  TMP="$(mktemp -d)" || { echo "自测：建临时目录失败"; exit 1; }
  trap 'rm -rf "${TMP}"' EXIT
  JOBS="${TMP}/jobs"
  mkdir -p "${JOBS}"

  ok()   { n=$((n + 1)); echo "OK   $1"; }
  no()   { n=$((n + 1)); bad=$((bad + 1)); echo "BAD  $1"; }
  isoago() {   # $1 = 秒数（负数是将来）；打印 ISO8601 UTC
    python3 -c "import datetime; print((datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(seconds=$1)).isoformat())"
  }
  mkjob() {    # $1 = 目录名 $2 = state $3 = 附加 json（比如 ,"workerPid":123）
    mkdir -p "${JOBS}/$1"
    printf '{"id":"%s","state":"%s","createdAt":"%s","startedAt":"%s"%s}\n' \
      "$1" "$2" "$(isoago 30)" "$(isoago 30)" "${3:-}" > "${JOBS}/$1/status.json"
  }
  # 一个已经死掉的进程号
  ( exit 0 ) & DEADPID=$!
  wait "${DEADPID}" 2>/dev/null
  LIVE=""
  cleanup_live() { [ -n "${LIVE}" ] && kill "${LIVE}" 2>/dev/null; return 0; }
  trap 'cleanup_live; rm -rf "${TMP}"' EXIT
  sleep 600 & LIVE=$!
  disown "${LIVE}" 2>/dev/null
  LIVESTART=""
  if [ "${PS_OK}" = 1 ]; then
    LIVESTART="$(LC_ALL=C /bin/ps -o lstart= -p "${LIVE}" | awk '{$1=$1; print}')"
  fi
  [ "${PS_OK}" = 1 ] || echo "（提示：这个环境不让执行 /bin/ps，worker 存活只看进程号，进程号复用那条判不了）"

  # --- 1. done，有 ## 结论，也有 ## 问题清单 和 [dsh-mcp] 行 ---
  mkjob job-done done ',"endedAt":"'"$(isoago 10)"'"'
  cat > "${JOBS}/job-done/final.md" <<'EOT'
# 结果
## 结论
第一行结论
第二行结论
## 问题清单
- 问题一
## 别的
不该打印的
[dsh-mcp] model: gpt-6.1-sol
EOT
  OUT="$(bash "${SELF}" --jobs-dir "${JOBS}" --poll-sec 0.2 --deadline-min 1 job-done 2>&1)"; RC=$?
  if [ "${RC}" = 0 ] \
     && printf '%s\n' "${OUT}" | grep -q '^== job-done done 退出码 0 用时 ' \
     && printf '%s\n' "${OUT}" | grep -q '^第二行结论$' \
     && printf '%s\n' "${OUT}" | grep -q '^## 问题清单$' \
     && printf '%s\n' "${OUT}" | grep -q '^- 问题一$' \
     && printf '%s\n' "${OUT}" | grep -q '^\[dsh-mcp\] model: gpt-6.1-sol$' \
     && printf '%s\n' "${OUT}" | grep -q '^全文：' \
     && ! printf '%s\n' "${OUT}" | grep -q '不该打印的'; then
    ok "done 且有 ## 结论：退出 0，结论 / 问题清单整节打印，[dsh-mcp] 行也打印"
  else
    no "done 且有 ## 结论：应退出 0 并整节打印（实际退出 ${RC}）：${OUT}"
  fi

  # --- 2. failed / cancelled / lost 的退出码 ---
  mkjob job-failed failed ',"endedAt":"'"$(isoago 5)"'"'
  printf '## 结论\n炸了\n' > "${JOBS}/job-failed/final.md"
  bash "${SELF}" --jobs-dir "${JOBS}" --poll-sec 0.2 --deadline-min 1 job-failed >/dev/null 2>&1
  if [ $? = 1 ]; then ok "failed → 退出 1"; else no "failed 应退出 1"; fi
  mkjob job-cancel cancelled ',"error":"cancelled by caller"'
  bash "${SELF}" --jobs-dir "${JOBS}" --poll-sec 0.2 --deadline-min 1 job-cancel >/dev/null 2>&1
  if [ $? = 2 ]; then ok "cancelled → 退出 2"; else no "cancelled 应退出 2"; fi
  mkjob job-lost lost ',"error":"worker gone"'
  bash "${SELF}" --jobs-dir "${JOBS}" --poll-sec 0.2 --deadline-min 1 job-lost >/dev/null 2>&1
  if [ $? = 3 ]; then ok "lost → 退出 3"; else no "lost 应退出 3"; fi

  # --- 3. running，但 worker 进程已经死了：两次轮询内退出 3 ---
  mkjob job-deadworker running ",\"workerPid\":${DEADPID},\"workerStart\":\"Mon Jan  1 00:00:00 2024\""
  T0="$(now_cs)"
  bash "${SELF}" --jobs-dir "${JOBS}" --poll-sec 0.2 --deadline-min 1 job-deadworker >/dev/null 2>&1; RC=$?
  T1="$(now_cs)"
  if [ "${RC}" = 3 ] && [ $((T1 - T0)) -lt 500 ]; then
    ok "running 但 worker 已死：$(($((T1 - T0)) / 100)) 秒内退出 3"
  else
    no "running 但 worker 已死：应很快退出 3（实际退出 ${RC}，用了 $((T1 - T0)) 百分之一秒）"
  fi

  # --- 4. running，worker 活着，截止 0.05 分钟 → 4 ---
  mkjob job-alive running ",\"workerPid\":${LIVE},\"workerStart\":\"${LIVESTART}\""
  bash "${SELF}" --jobs-dir "${JOBS}" --poll-sec 0.2 --deadline-min 0.05 job-alive >/dev/null 2>&1; RC=$?
  if [ "${RC}" = 4 ]; then ok "running 且 worker 活着，截止 0.05 分钟 → 退出 4"; else no "截止 0.05 分钟应退出 4（实际 ${RC}）"; fi

  # --- 4b. 日期是个位数：两边都压空白后应当相等 ---
  W1="$(norm_ws 'Sun Nov  1 00:00:00 2024')"
  W2="$(norm_ws 'Sun Nov 1 00:00:00 2024')"
  if [ "${W1}" = "${W2}" ] && [ "${W1}" = "Sun Nov 1 00:00:00 2024" ]; then
    ok "空白归一：'Sun Nov  1' 和 'Sun Nov 1' 都变成同一种写法"
  else
    no "空白归一对不上（'${W1}' vs '${W2}'）"
  fi

  # --- 4c. workerStart 里多几个空格也算同一个进程（不被误判成失联） ---
  LIVESTART_WS="$(printf '%s' "${LIVESTART}" | sed 's/ /  /')"
  mkjob job-alive-ws running ",\"workerPid\":${LIVE},\"workerStart\":\"${LIVESTART_WS}\""
  bash "${SELF}" --jobs-dir "${JOBS}" --poll-sec 0.2 --deadline-min 0.05 job-alive-ws >/dev/null 2>&1; RC=$?
  if [ "${RC}" = 4 ]; then ok "workerStart 多空格 → 仍算活着（截止到点退出 4，不是误判失联 3）"; else no "workerStart 多空格被误判了（实际 ${RC}）"; fi

  # --- 5. running，2 秒后被改成 done → 0 ---
  mkjob job-flip running ",\"workerPid\":${LIVE},\"workerStart\":\"${LIVESTART}\""
  ( sleep 2
    printf '## 结论\n后来成功了\n' > "${JOBS}/job-flip/final.md"
    printf '{"id":"job-flip","state":"done","createdAt":"%s","endedAt":"%s"}\n' "$(isoago 60)" "$(isoago 0)" > "${JOBS}/job-flip/status.json" ) &
  bash "${SELF}" --jobs-dir "${JOBS}" --poll-sec 0.2 --deadline-min 1 job-flip >/dev/null 2>&1; RC=$?
  wait $! 2>/dev/null
  if [ "${RC}" = 0 ]; then ok "running，2 秒后改成 done → 退出 0"; else no "轮询中变成 done 应退出 0（实际 ${RC}）"; fi

  # --- 6. status.json 先写坏、再修好 → 不崩，最后 0 ---
  mkjob job-bad running
  printf '{"state": "run' > "${JOBS}/job-bad/status.json"
  ( sleep 1
    printf '## 结论\n修好了\n' > "${JOBS}/job-bad/final.md"
    printf '{"id":"job-bad","state":"done","createdAt":"%s","endedAt":"%s"}\n' "$(isoago 60)" "$(isoago 0)" > "${JOBS}/job-bad/status.json" ) &
  OUT="$(bash "${SELF}" --jobs-dir "${JOBS}" --poll-sec 0.2 --deadline-min 1 job-bad 2>&1)"; RC=$?
  wait $! 2>/dev/null
  if [ "${RC}" = 0 ] && printf '%s\n' "${OUT}" | grep -q '修好了'; then
    ok "status.json 先坏后好：不崩，最后退出 0"
  else
    no "status.json 先坏后好：应不崩并最终退出 0（实际 ${RC}）：${OUT}"
  fi

  # --- 7. done 但一直没有 final.md → 6 ---
  mkjob job-nofinal done ',"endedAt":"'"$(isoago 5)"'"'
  bash "${SELF}" --jobs-dir "${JOBS}" --poll-sec 0.2 --deadline-min 1 job-nofinal >/dev/null 2>&1; RC=$?
  if [ "${RC}" = 6 ]; then ok "done 但一直没有 final.md → 退出 6"; else no "done 但没有 final.md 应退出 6（实际 ${RC}）"; fi

  # --- 7b. 两个 done 都没有 final.md：两段宽限期并行，不串行叠加 ---
  mkjob job-nf1 done ',"endedAt":"'"$(isoago 5)"'"'
  mkjob job-nf2 done ',"endedAt":"'"$(isoago 5)"'"'
  T0="$(now_cs)"
  bash "${SELF}" --jobs-dir "${JOBS}" --poll-sec 0.2 --deadline-min 1 job-nf1 job-nf2 >/dev/null 2>&1; RC=$?
  T1="$(now_cs)"
  if [ "${RC}" = 6 ] && [ $((T1 - T0)) -lt 1600 ]; then
    ok "两个 done 都没 final.md：一起等 10 秒（$(( (T1 - T0) / 100 )) 秒）后都退出 6，没有串行变 20 秒"
  else
    no "两个 done 没 final.md 应并行宽限、总时长 <16 秒（实际退出 ${RC}，$((T1 - T0)) 百分之一秒）"
  fi

  # --- 7c. 默认轮询（15 秒）+ done 无 final → 约 10 秒就判不完整，不被轮询间隔拖到 15 秒 ---
  mkjob job-nf-def done ',"endedAt":"'"$(isoago 5)"'"'
  T0="$(now_cs)"
  bash "${SELF}" --jobs-dir "${JOBS}" --deadline-min 1 job-nf-def >/dev/null 2>&1; RC=$?
  T1="$(now_cs)"
  EL=$((T1 - T0))
  if [ "${RC}" = 6 ] && [ "${EL}" -ge 900 ] && [ "${EL}" -lt 1400 ]; then
    ok "默认轮询 + done 无 final：$((EL / 100)) 秒判不完整（6），没被 15 秒轮询拖住"
  else
    no "默认轮询 + done 无 final 应约 10 秒判 6（实际退出 ${RC}，$((EL / 100)) 秒）"
  fi

  # --- 7d. --poll-sec 60 也一样：宽限期到点就醒，不睡满 60 秒 ---
  mkjob job-nf-60 done ',"endedAt":"'"$(isoago 5)"'"'
  T0="$(now_cs)"
  bash "${SELF}" --jobs-dir "${JOBS}" --poll-sec 60 --deadline-min 2 job-nf-60 >/dev/null 2>&1; RC=$?
  T1="$(now_cs)"
  EL=$((T1 - T0))
  if [ "${RC}" = 6 ] && [ "${EL}" -ge 900 ] && [ "${EL}" -lt 1400 ]; then
    ok "--poll-sec 60 + done 无 final：$((EL / 100)) 秒判不完整（6），宽限期到点就醒"
  else
    no "--poll-sec 60 + done 无 final 应约 10 秒判 6（实际退出 ${RC}，$((EL / 100)) 秒）"
  fi

  # --- 8. --any：一个 done、一个 running → 很快返回 0，打印"仍在跑" ---
  mkjob job-anydone done ',"endedAt":"'"$(isoago 5)"'"'
  printf '## 结论\n先完的\n' > "${JOBS}/job-anydone/final.md"
  mkjob job-anyrun running ",\"workerPid\":${LIVE},\"workerStart\":\"${LIVESTART}\""
  T0="$(now_cs)"
  OUT="$(bash "${SELF}" --jobs-dir "${JOBS}" --poll-sec 0.2 --deadline-min 1 --any job-anyrun job-anydone 2>&1)"; RC=$?
  T1="$(now_cs)"
  if [ "${RC}" = 0 ] && printf '%s\n' "${OUT}" | grep -q 'job-anyrun 仍在跑（running）' && [ $((T1 - T0)) -lt 900 ]; then
    ok "--any：一个 done 一个 running → 很快退出 0，并打印\"仍在跑\""
  else
    no "--any 应很快退出 0 并打印仍在跑（实际退出 ${RC}）：${OUT}"
  fi

  # --- 8b. 混合状态：A 一直跑、B 已失联 → --any 在两轮内报 B 失联，不等 A ---
  mkjob job-mixA running ",\"workerPid\":${LIVE},\"workerStart\":\"${LIVESTART}\""
  mkjob job-mixB running ",\"workerPid\":${DEADPID},\"workerStart\":\"Mon Jan  1 00:00:00 2024\""
  T0="$(now_cs)"
  OUT="$(bash "${SELF}" --jobs-dir "${JOBS}" --poll-sec 0.2 --deadline-min 1 --any job-mixA job-mixB 2>&1)"; RC=$?
  T1="$(now_cs)"
  if [ "${RC}" = 3 ] && [ $((T1 - T0)) -lt 500 ] && printf '%s\n' "${OUT}" | grep -q 'job-mixA 仍在跑（running）'; then
    ok "A 一直在跑、B 已失联：--any 在 $(( (T1 - T0) / 100 )) 秒内报 B 失联（3），A 打印仍在跑"
  else
    no "混合状态应很快报 B 失联、不等 A（实际退出 ${RC}，$((T1 - T0)) 百分之一秒）：${OUT}"
  fi

  # --- 8c. --any：两个任务在开始前都已终态（一个 failed、一个 done）→ 返回 done 的 0 ---
  mkjob job-anyfail2 failed ',"endedAt":"'"$(isoago 5)"'"'
  printf '## 结论\n失败了\n' > "${JOBS}/job-anyfail2/final.md"
  mkjob job-anydone2 done ',"endedAt":"'"$(isoago 5)"'"'
  printf '## 结论\n完成了\n' > "${JOBS}/job-anydone2/final.md"
  OUT="$(bash "${SELF}" --jobs-dir "${JOBS}" --poll-sec 0.2 --deadline-min 1 --any job-anyfail2 job-anydone2 2>&1)"; RC=$?
  if [ "${RC}" = 0 ] && printf '%s\n' "${OUT}" | grep -q '^== job-anydone2 done 退出码 0 ' \
     && printf '%s\n' "${OUT}" | grep -q 'job-anyfail2 仍在跑（failed）'; then
    ok "--any：开始前就已终态的 failed + done → 返回 done 的 0，不是取最大退出码 1"
  else
    no "--any 开始前就都终态时应返回 done 的 0（实际退出 ${RC}）：${OUT}"
  fi

  # --- 9. 两个任务，一个 done 一个 failed → 退出 1 ---
  bash "${SELF}" --jobs-dir "${JOBS}" --poll-sec 0.2 --deadline-min 1 job-done job-failed >/dev/null 2>&1; RC=$?
  if [ "${RC}" = 1 ]; then ok "两个任务 done + failed → 退出 1（取最大值）"; else no "done + failed 应退出 1（实际 ${RC}）"; fi

  # --- 10. 任务目录不存在 → 5 ---
  bash "${SELF}" --jobs-dir "${TMP}/没有这个目录" --poll-sec 0.2 --deadline-min 1 job-x >/dev/null 2>&1
  if [ $? = 5 ]; then ok "任务目录不存在 → 退出 5"; else no "任务目录不存在应退出 5"; fi
  bash "${SELF}" --jobs-dir "${JOBS}" --poll-sec 0.2 --deadline-min 1 没有这个任务 >/dev/null 2>&1
  if [ $? = 5 ]; then ok "任务目录里没有这个任务 → 退出 5"; else no "任务不存在应退出 5"; fi

  # --- 11. 数字参数：`.`、`1.2.3` 一律退出 5 ---
  R1=0; R2=0; R3=0
  bash "${SELF}" --jobs-dir "${JOBS}" --poll-sec 0.2 --deadline-min . job-done >/dev/null 2>&1; R1=$?
  bash "${SELF}" --jobs-dir "${JOBS}" --poll-sec 0.2 --deadline-min 1.2.3 job-done >/dev/null 2>&1; R2=$?
  bash "${SELF}" --jobs-dir "${JOBS}" --poll-sec 1.2.3 --deadline-min 1 job-done >/dev/null 2>&1; R3=$?
  if [ "${R1}" = 5 ] && [ "${R2}" = 5 ] && [ "${R3}" = 5 ]; then
    ok "数字参数 . / 1.2.3 → 都退出 5"
  else
    no "无效数字参数应退出 5（实际 ${R1}/${R2}/${R3}）"
  fi

  # --- 12. 唤醒时间跳过已完成任务：A 已过宽限、B 还在跑 → 不会 0.01 秒空转 ---
  WORK="${TMP}/wakework"; mkdir -p "${WORK}"
  IDS=(任务A 任务B)
  POLL_CS=1500
  DEADLINE_CS=$(( $(now_cs) + 100000 ))
  printf '6\n' > "$(rc_file 任务A)"
  printf '%s\n' "$(( $(now_cs) - 500 ))" > "$(grace_file 任务A)"
  printf '%s\n' "$(( $(now_cs) + 500 ))" > "$(grace_file 任务B)"
  NOW="$(now_cs)"
  WAKE="$(compute_wake "${NOW}")"
  LEFT=$((WAKE - NOW))
  rm -f "$(rc_file 任务A)"
  WAKE2="$(compute_wake "${NOW}")"
  LEFT2=$((WAKE2 - NOW))
  if [ "${LEFT}" -ge 300 ] && [ "${LEFT}" -le 1600 ] && [ "${LEFT2}" -lt 0 ]; then
    ok "A 已过宽限、B 还在跑：唤醒取 B 的宽限（${LEFT} 百分之一秒），没被 A 的旧截止压成 0.01 秒"
  else
    no "唤醒时间应跳过已完成任务（有退出码时 ${LEFT}、去掉退出码时 ${LEFT2} 百分之一秒）"
  fi

  cleanup_live
  if [ "${bad}" = 0 ]; then echo "== 自测通过：${n} 项 =="; exit 0; fi
  echo "== 自测不过：${n} 项里 ${bad} 项不对 =="
  exit 1
}

# ============================== 正常跑 ==============================
JOBSDIR="${AI_JOBS_DIR:-$(pwd)/tmp/ai-jobs}"
ANY=0
DEADLINE_MIN=180
POLL_SEC=15
IDS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --selftest) selftest ;;
    --jobs-dir) [ $# -ge 2 ] || { echo "${PROG}：--jobs-dir 后面缺目录" >&2; usage >&2; exit 5; }; JOBSDIR="$2"; shift 2 ;;
    --jobs-dir=*) JOBSDIR="${1#--jobs-dir=}"; shift ;;
    --any) ANY=1; shift ;;
    --deadline-min) [ $# -ge 2 ] || { echo "${PROG}：--deadline-min 后面缺数字" >&2; usage >&2; exit 5; }; DEADLINE_MIN="$2"; shift 2 ;;
    --deadline-min=*) DEADLINE_MIN="${1#--deadline-min=}"; shift ;;
    --poll-sec) [ $# -ge 2 ] || { echo "${PROG}：--poll-sec 后面缺数字" >&2; usage >&2; exit 5; }; POLL_SEC="$2"; shift 2 ;;
    --poll-sec=*) POLL_SEC="${1#--poll-sec=}"; shift ;;
    -h|--help) usage; exit 0 ;;
    -*) echo "${PROG}：认不出的选项 $1" >&2; usage >&2; exit 5 ;;
    *) IDS+=("$1"); shift ;;
  esac
done

if [ ${#IDS[@]} = 0 ]; then echo "${PROG}：至少给一个 job_id" >&2; usage >&2; exit 5; fi
if [ ! -d "${JOBSDIR}" ]; then echo "${PROG}：任务目录不存在：${JOBSDIR}" >&2; exit 5; fi
JOBSDIR="$(cd "${JOBSDIR}" && pwd)"
for id in "${IDS[@]}"; do
  if [ ! -d "${JOBSDIR}/${id}" ]; then echo "${PROG}：任务目录不存在：${JOBSDIR}/${id}" >&2; exit 5; fi
done
if ! is_number "${DEADLINE_MIN}"; then echo "${PROG}：--deadline-min 不是数字：${DEADLINE_MIN}" >&2; exit 5; fi
if ! is_number "${POLL_SEC}"; then echo "${PROG}：--poll-sec 不是数字：${POLL_SEC}" >&2; exit 5; fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/wait_jobs.XXXXXX")" || { echo "${PROG}：建临时目录失败" >&2; exit 5; }
trap 'rm -rf "${WORK}"' EXIT
POLL_CS="$(python3 -c "print(max(1, int(float('${POLL_SEC}') * 100)))" 2>/dev/null)" || { echo "${PROG}：--poll-sec 转不成数字：${POLL_SEC}" >&2; exit 5; }
DEADLINE_CS="$(python3 -c "import time; print(int(time.time() * 100) + int(float('${DEADLINE_MIN}') * 6000))" 2>/dev/null)" || { echo "${PROG}：--deadline-min 转不成数字：${DEADLINE_MIN}" >&2; exit 5; }
case "${POLL_CS}" in ''|*[!0-9]*) echo "${PROG}：--poll-sec 转不成数字：${POLL_SEC}" >&2; exit 5 ;; esac
case "${DEADLINE_CS}" in ''|*[!0-9]*) echo "${PROG}：--deadline-min 转不成数字：${DEADLINE_MIN}" >&2; exit 5 ;; esac

# ---------- 统一轮询：每轮把所有没结束的任务各看一遍 ----------
while :; do
  PENDING=0
  for id in "${IDS[@]}"; do
    poll_job "${id}"
    [ -f "$(rc_file "${id}")" ] || PENDING=1
  done
  # --any：先处理"有任务完成"，再判断"全部完成"（同一轮里全部结束时也要走这里）
  # 同一轮有多个完成时优先挑 done（退出码 0）的，没有就按给出的顺序挑第一个。
  if [ "${ANY}" = 1 ]; then
    FIRST=''
    for id in "${IDS[@]}"; do
      [ -f "$(rc_file "${id}")" ] || continue
      [ -n "${FIRST}" ] || FIRST="${id}"
      [ "$(cat "$(rc_file "${id}")")" = 0 ] && { FIRST="${id}"; break; }
    done
    if [ -n "${FIRST}" ]; then
      FR="$(cat "$(rc_file "${FIRST}")")"
      FS="$(cat "$(state_file "${FIRST}")" 2>/dev/null)"
      [ -n "${FS}" ] || FS='unknown'
      print_result "${FIRST}" "${FS}" "${FR}"
      for id in "${IDS[@]}"; do
        [ "${id}" = "${FIRST}" ] && continue
        load_status "${JOBSDIR}/${id}/status.json"
        echo "${id} 仍在跑（${S_STATE:-unknown}）"
      done
      exit "${FR}"
    fi
  fi

  [ "${PENDING}" = 0 ] && break

  NOW="$(now_cs)"
  if [ "${NOW}" -ge "${DEADLINE_CS}" ]; then
    for id in "${IDS[@]}"; do
      [ -f "$(rc_file "${id}")" ] || printf '4\n' > "$(rc_file "${id}")"
    done
    break
  fi
  # 下次唤醒：普通轮询间隔、还在跑的任务的 final 宽限截止、整体截止，三者取最早
  WAKE="$(compute_wake "${NOW}")"
  LEFT=$((WAKE - NOW))
  [ "${LEFT}" -lt 1 ] && LEFT=1
  sleep "$(python3 -c "print(max(0.01, ${LEFT} / 100.0))")"
done

MAXRC=0
for id in "${IDS[@]}"; do
  RC="$(cat "$(rc_file "${id}")" 2>/dev/null)"
  STATE="$(cat "$(state_file "${id}")" 2>/dev/null)"
  [ -n "${STATE}" ] || STATE='unknown'
  print_result "${id}" "${STATE}" "${RC}"
  [ "${RC}" -gt "${MAXRC}" ] && MAXRC="${RC}"
done
exit "${MAXRC}"
