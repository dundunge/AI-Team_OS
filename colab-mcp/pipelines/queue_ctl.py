#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""多模态 Colab 队列与多机集群控制器（兼容 macOS 自带 Python 3.9+）。

支持模态（--kind）：
  - image：Z-Image-Turbo 文生图 + Qwen-Image-Edit 指令改图
  - video：MiniMax-H3 首尾帧/参考图生视频 + LatentSync 1.6 口型同步
  - audio：CosyVoice3 / VoxCPM2 / Qwen3-TTS 语音合成与克隆

支持单机（-s <会话>）与多机并行多开（--machines N 或 --sessions s1,s2,...）：
  - up：并发开机、上传显式指定的 rclone 配置（可选）与 VM 脚本、后台装环境并拉起常驻工人
  - push：本地严格校验，跨多机去重，按引擎亲和度与队列长度智能分片并发入队，并写入 <batch>/.sessions.json
  - status：并发查询单机或集群队列、显存、心跳与账户余额
  - pull：从单机或集群并发拉回完成件与失败日志，自动生成总表 sheet.png 与 manifest.json
  - sheet：离线重拼 sheet.png 与 manifest.json
  - down：并发关机并核对 colab sessions，汇总开机时长与消耗计算单元
  - guard / guard-start / guard-stop：每台机器独立的 macOS launchd 空闲/超时自动关机看门狗
  - restart-worker：优雅通知工人做完当前件后换新脚本重启（绝不 pkill）
"""
from __future__ import annotations

import argparse
import concurrent.futures
import fcntl
import hashlib
import io
import json
import os
import plistlib
import re
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import uuid
from contextlib import contextmanager, redirect_stdout
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

HERE = Path(__file__).resolve().parent
ROOT = Path(os.environ.get("CQ_ROOT") or os.getcwd()).resolve()
CACHE = ROOT / "tmp" / "colab_cache"
LOGS = CACHE / "logs"

# 与 trellis 共用同一个运行目录（位于 ~/Documents 外，避免 macOS TCC 拦截 launchd）
RUN_DIR = Path(
    os.environ.get("CQ_RUN_DIR")
    or (
        Path.home() / "Library" / "Application Support" / "cq-colab-queue"
        if sys.platform == "darwin"
        else ROOT / "tmp" / "colab_run"
    )
)
PROVISION_LOCK = RUN_DIR / ".colab_provision.lock"
COLAB = os.environ.get("COLAB_BIN") or shutil.which("colab") or str(Path.home() / ".local/bin/colab")
_rclone_path = os.environ.get("COLAB_RCLONE_CONF", "").strip()
RCLONE_CONF_LOCAL = Path(_rclone_path).expanduser() if _rclone_path else None

MARK = "__CQ__"
ID_RE = re.compile(r"^[a-z0-9_]+$")
SESSION_RE = re.compile(r"^[A-Za-z0-9_.\-]+$")
BATCH_SEP = "--"
STATES = ("incoming", "queue", "running", "out", "failed")
GUARD_LABEL_BASE = "org.ai-team.cq.guard"

KIND_SPECS: Dict[str, Dict[str, Any]] = {
    "image": {
        "default_session": "image",
        "default_gpu": "L4",
        "gpus": ("T4", "L4", "G4", "A100", "H100"),
        "worker_py": "/content/envs/image/bin/python",
        "engine_env": "IMAGE_ENGINE",
        "default_engine": "zimage",
        "engines": ("zimage", "qwen_edit", "both"),
        "has_sheet": True,
    },
    "video": {
        "default_session": "video",
        "default_gpu": "G4",
        "gpus": ("T4", "L4", "G4", "A100", "H100"),
        "worker_py": "python3",
        "engine_env": "VIDEO_ENGINE",
        "default_engine": "h3",
        "engines": ("h3", "latentsync", "both"),
        "has_sheet": True,
    },
    "audio": {
        "default_session": "audio",
        "default_gpu": "L4",
        "gpus": ("T4", "L4", "G4", "A100", "H100"),
        "worker_py": "python3",
        "engine_env": "TTS_ENGINE",
        "default_engine": "cosyvoice3",
        "engines": ("cosyvoice3", "voxcpm2", "qwen3_tts", "all"),
        "has_sheet": False,
    },
}

GPU_ALIASES: Dict[str, Tuple[str, ...]] = {
    "T4": ("T4",),
    "L4": ("L4",),
    "G4": ("G4", "RTX PRO 6000", "BLACKWELL"),
    "A100": ("A100",),
    "H100": ("H100",),
}


def _gpu_matches(want_gpu: str, gpu_actual: str) -> bool:
    want = (want_gpu or "").strip().upper()
    actual = (gpu_actual or "").upper()
    if not want or not actual:
        return False
    tokens = GPU_ALIASES.get(want, (want,))
    return any(tok in actual for tok in tokens)

_PRINT_LOCK = threading.Lock()


def tprint(msg: str, prefix: str = "") -> None:
    with _PRINT_LOCK:
        if prefix:
            for ln in str(msg).splitlines():
                print(f"[{prefix}] {ln}", flush=True)
        else:
            print(msg, flush=True)


class CQError(Exception):
    """常规错误（退出码 1）。"""


class NoSession(Exception):
    """目标会话不存在（退出码 2）。"""


def now_str(t: Optional[float] = None) -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(t or time.time()))


def tail(text: str, n: int = 25) -> str:
    lines = (text or "").strip().splitlines()
    return "\n".join(lines[-n:])


_RCLONE_STATS = re.compile(
    r"([\d.]+ ?[KMGTP]?i?B) / ([\d.]+ ?[KMGTP]?i?B), (\d+%|-), ([\d.]+ ?[KMGTP]?i?B/s), ETA (\S+)"
)


def fmt_rclone_progress(line: Optional[str]) -> Optional[str]:
    """把 rclone --stats-one-line 的一行进度翻成中文；认不出就返回 None。"""
    m = _RCLONE_STATS.search(line or "")
    if not m:
        return None
    done, total, pct, speed, eta = m.groups()
    pct = "" if pct == "-" else f"（{pct}）"
    eta = "" if eta == "-" else f"，约剩 {eta}"
    return f"下载权重 {done} / {total}{pct}，{speed}{eta}"


def fmt_age(sec: Optional[float]) -> str:
    if sec is None:
        return "没有心跳"
    s = int(sec)
    if s < 120:
        return f"{s} 秒前"
    if s < 7200:
        return f"{s // 60} 分钟前"
    return f"{s / 3600:.1f} 小时前"


def batch_key(jid: str, batch_name: str) -> str:
    h = hashlib.sha1(batch_name.encode("utf-8")).hexdigest()[:8]
    return f"{jid}{BATCH_SEP}{h}"


def key_id(key: str) -> str:
    return key.split(BATCH_SEP, 1)[0]


def parse_mark_line(line: str) -> Optional[Dict[str, Any]]:
    s = line.strip()
    if not s.startswith(MARK):
        return None
    try:
        obj = json.loads(s[len(MARK):])
    except ValueError:
        return None
    return obj if isinstance(obj, dict) else None


def find_mark(text: str) -> Optional[Dict[str, Any]]:
    for line in reversed((text or "").splitlines()):
        obj = parse_mark_line(line)
        if obj is not None:
            return obj
    return None


def _sfx(name: str) -> str:
    return "" if name == "trellis" else "_" + name


def guard_pid_path(name: str) -> Path:
    return RUN_DIR / f"guard{_sfx(name)}.pid"


def guard_log_path(name: str) -> Path:
    return RUN_DIR / f"guard{_sfx(name)}.log"


def guard_out_path(name: str) -> Path:
    return RUN_DIR / f"guard{_sfx(name)}.out"


def guard_plist_path(name: str) -> Path:
    return RUN_DIR / f"guard{_sfx(name)}.launchd.plist"


def guard_code_dir(name: str) -> Path:
    return RUN_DIR / f"code{_sfx(name)}"


def guard_label(name: str) -> str:
    return GUARD_LABEL_BASE if name == "trellis" else f"{GUARD_LABEL_BASE}.{name}"


def lock_file(session: Optional[str]) -> Path:
    return RUN_DIR / ".colab.lock" if session in (None, "trellis") else RUN_DIR / f".colab_{session}.lock"


def state_path(name: str) -> Path:
    return RUN_DIR / f".state_{name}.json"


def pending_path(name: str) -> Path:
    return RUN_DIR / f".pending_{name}.json"


def load_state(name: str) -> Optional[Dict[str, Any]]:
    try:
        return json.loads(state_path(name).read_text(encoding="utf-8"))
    except Exception:
        return None


def save_state(name: str, st: Dict[str, Any]) -> None:
    RUN_DIR.mkdir(parents=True, exist_ok=True)
    state_path(name).write_text(json.dumps(st, ensure_ascii=False, indent=1), encoding="utf-8")


@contextmanager
def file_lock(path: Path, wait_s: int = 900, use: bool = True):
    if not use:
        yield
        return
    RUN_DIR.mkdir(parents=True, exist_ok=True)
    f = open(path, "a+")
    t0 = time.time()
    while True:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except OSError:
            if time.time() - t0 > wait_s:
                f.close()
                raise CQError(f"等待锁 {path.name} 超过 {wait_s} 秒")
            time.sleep(0.5)
    try:
        yield
    finally:
        fcntl.flock(f, fcntl.LOCK_UN)
        f.close()


def _args_session(args: List[str]) -> Optional[str]:
    for i, x in enumerate(args[:-1]):
        if x == "-s":
            return args[i + 1]
    return None


def _reader(stream: Any, buf: List[str]) -> None:
    for line in iter(stream.readline, ""):
        buf.append(line)


class Result:
    def __init__(self, returncode: Optional[int], stdout: str, stderr: str, killed: Optional[str] = None) -> None:
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr
        self.killed = killed


def colab(args: List[str], timeout: int = 180, check: bool = True, marker: Optional[str] = None) -> Result:
    cmd = [COLAB] + list(args)
    env = dict(os.environ, PYTHONUNBUFFERED="1")
    sess = _args_session(args)

    def has_marker(lines: List[str]) -> bool:
        if marker == MARK:
            return any(parse_mark_line(l) is not None for l in lines)
        return bool(marker) and any(marker in l for l in lines)

    with file_lock(lock_file(sess), use=sess is not None):
        p = subprocess.Popen(
            cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            stdin=subprocess.DEVNULL, text=True, bufsize=1, env=env,
        )
        out: List[str] = []
        err: List[str] = []
        readers = [
            threading.Thread(target=_reader, args=(s, b), daemon=True)
            for s, b in ((p.stdout, out), (p.stderr, err))
        ]
        for t in readers:
            t.start()
        t0 = time.time()
        last_n, last_change, marker_at, killed = 0, t0, None, None
        try:
            while p.poll() is None:
                now = time.time()
                n = len(out) + len(err)
                if n != last_n:
                    last_n, last_change = n, now
                if marker and marker_at is None and has_marker(list(out)):
                    marker_at = now
                if marker_at and now - marker_at > 5:
                    killed = "拿到结果后卡在退出"
                elif any("Traceback" in l for l in err + out) and now - last_change > 20:
                    killed = "报错后卡在退出"
                elif now - t0 > timeout:
                    killed = f"超过 {timeout} 秒"
                if killed:
                    p.kill()
                    break
                time.sleep(0.3)
        finally:
            if p.poll() is None and not killed:
                p.kill()
        try:
            p.wait(timeout=10)
        except subprocess.TimeoutExpired:
            pass
        for t in readers:
            t.join(timeout=3)

    r = Result(p.returncode, "".join(out), "".join(err), killed)
    got_marker = bool(marker and has_marker(r.stdout.splitlines()))
    if killed and not got_marker:
        msg = f"`colab {' '.join(args[:3])}` {killed}：\n{tail(r.stdout + r.stderr)}"
        if check:
            raise CQError(msg)
        r.returncode = r.returncode if r.returncode not in (None, 0) else -9
    elif check and r.returncode != 0 and not got_marker:
        raise CQError(f"`colab {' '.join(args[:3])}` 退出码 {r.returncode}：\n{tail(r.stdout + r.stderr)}")
    return r


def list_sessions() -> Tuple[List[str], str]:
    p = colab(["sessions"], timeout=120)
    names = re.findall(r"^\[([^\]]+)\]\s+\S+\s*\|\s*Hardware:", p.stdout, re.M)
    return names, p.stdout


def require_session(name: str) -> None:
    names, _ = list_sessions()
    if name not in names:
        raise NoSession(f"没有会话 {name}（colab sessions 里没有它）")


def usage() -> Dict[str, Any]:
    p = colab(["usage"], timeout=90)
    out = p.stdout
    m1 = re.search(r"balance:\s*([\d.]+)", out)
    m2 = re.search(r"rate:\s*([\d.]+)", out)
    m3 = re.search(r"assignments:\s*(\d+)", out)
    return {
        "balance": float(m1.group(1)) if m1 else None,
        "rate": float(m2.group(1)) if m2 else None,
        "assignments": int(m3.group(1)) if m3 else None,
    }


def _safe_usage() -> Dict[str, Any]:
    try:
        return usage()
    except Exception as e:
        return {"balance": None, "rate": None, "assignments": None, "error": str(e).splitlines()[0] if str(e) else repr(e)}


def pyval(obj: Any) -> str:
    return f"json.loads({json.dumps(json.dumps(obj))})"


def code(snippet: str, args: Optional[Dict[str, Any]] = None) -> str:
    return "import json\nARGS = " + pyval(args or {}) + "\n" + snippet


def rexec(name: str, py_code: str, timeout: int = 90, tries: int = 3) -> Dict[str, Any]:
    with tempfile.NamedTemporaryFile("w", suffix=".py", delete=False, encoding="utf-8") as f:
        f.write(py_code)
        path = f.name
    last = ""
    try:
        for k in range(tries):
            p = colab(["exec", "-s", name, "-f", path, "--timeout", str(timeout)], timeout=timeout + 60, check=False, marker=MARK)
            out = p.stdout + "\n" + p.stderr
            res = find_mark(p.stdout)
            if res is not None:
                return res
            if "appears to be lost" in out or "Session not found" in out:
                raise NoSession(f"会话 {name} 不在了：\n{tail(out, 8)}")
            last = f"（第 {k + 1} 次，退出码 {p.returncode}{'，' + p.killed if p.killed else ''}）：\n{tail(out, 12)}"
            if k + 1 < tries:
                time.sleep(4 + 8 * k)
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass
    raise CQError(f"VM ({name}) 代码执行 {tries} 次均未返回标记" + last)


def _retry(fn: Any, tries: int = 3) -> Any:
    for k in range(tries):
        try:
            return fn()
        except CQError:
            if k + 1 == tries:
                raise
            time.sleep(4 + 8 * k)


def upload(name: str, local: Path, remote: str, timeout: int = 600) -> None:
    _retry(lambda: colab(["upload", "-s", name, str(local), remote], timeout=timeout))


def download(name: str, remote: str, local: Path, timeout: int = 900) -> None:
    def once() -> None:
        colab(["download", "-s", name, remote, str(local)], timeout=timeout)
        if not Path(local).exists():
            raise CQError(f"下载 {remote} 后本地未见文件")
    _retry(once)


# ---------------------------------------------------------------- 多机目标会话解析

def parse_session_list(raw: Optional[str]) -> List[str]:
    if not raw:
        return []
    out: List[str] = []
    for part in re.split(r"[\s,]+", raw.strip()):
        if part and part not in out:
            if not SESSION_RE.match(part):
                raise CQError(f"会话名不合法：{part!r}")
            out.append(part)
    return out


def batch_sessions_file(batch: Path) -> Path:
    return batch / ".sessions.json"


def read_batch_sessions(batch: Optional[Path]) -> List[str]:
    if not batch:
        return []
    fp = batch_sessions_file(batch)
    if not fp.is_file():
        return []
    try:
        obj = json.loads(fp.read_text(encoding="utf-8"))
        ss = obj.get("sessions") if isinstance(obj, dict) else obj
        if isinstance(ss, list):
            return [str(x) for x in ss if isinstance(x, str) and SESSION_RE.match(x)]
    except Exception:
        pass
    return []


def write_batch_sessions(batch: Path, kind: str, sessions: List[str]) -> None:
    batch.mkdir(parents=True, exist_ok=True)
    batch_sessions_file(batch).write_text(
        json.dumps({"kind": kind, "sessions": sessions, "updated": now_str()}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )


def resolve_sessions(a: argparse.Namespace, batch: Optional[Path] = None, for_up: bool = False) -> List[str]:
    explicit = parse_session_list(getattr(a, "sessions", None))
    if explicit:
        return explicit
    machines = int(getattr(a, "machines", 1) or 1)
    base = a.session
    if machines > 1:
        return [f"{base}-{i}" for i in range(1, machines + 1)]
    if not for_up and not getattr(a, "explicit_session", False):
        saved = read_batch_sessions(batch)
        if saved:
            return saved
    return [base]


# ---------------------------------------------------------------- VM 远端代码段

R_HEAD = "import os, json, time, subprocess, shutil, tarfile\n"

R_PROBE = R_HEAD + r'''
A = ARGS
if A.get('created') and not os.path.exists('/content/cq_created'):
    open('/content/cq_created', 'w').write(str(A['created']))
gpu = subprocess.run(['nvidia-smi', '--query-gpu=name,memory.total', '--format=csv,noheader'], capture_output=True, text=True).stdout.strip()
def alive(pidfile, word):
    try:
        pid = int(open(pidfile).read().strip())
        return word in open('/proc/%d/cmdline' % pid, 'rb').read().decode('utf-8', 'replace')
    except Exception:
        return False
for d in ('cq', 'incoming', 'queue', 'running', 'out', 'failed', 'pull'):
    os.makedirs('/content/' + d, exist_ok=True)
ready = None
try:
    if os.path.exists('/content/READY'):
        ready = json.load(open('/content/READY'))
except Exception:
    ready = None
res = {
    'gpu': gpu,
    'ready': ready,
    'setup_alive': alive('/content/setup.pid', 'setup_vm.sh'),
    'worker_alive': alive('/content/worker.pid', 'queue_worker.py'),
    'created': open('/content/cq_created').read().strip() if os.path.exists('/content/cq_created') else None,
}
print('__CQ__' + json.dumps(res))
'''

R_UNPACK_CQ = R_HEAD + r'''
os.makedirs('/content/cq', exist_ok=True)
with tarfile.open('/content/cq_bundle.tar') as tf:
    for m in tf.getmembers():
        if m.isfile() and '/' not in m.name and not m.name.startswith('.'):
            with tf.extractfile(m) as src, open('/content/cq/' + m.name, 'wb') as dst:
                shutil.copyfileobj(src, dst)
            if m.name.endswith('.sh') or m.name.endswith('.py'):
                os.chmod('/content/cq/' + m.name, 0o755)
if os.path.exists('/content/cq/rclone.conf'):
    os.makedirs('/root/.config/rclone', exist_ok=True)
    shutil.copy2('/content/cq/rclone.conf', '/root/.config/rclone/rclone.conf')
    os.chmod('/root/.config/rclone/rclone.conf', 0o600)
os.remove('/content/cq_bundle.tar')
print('__CQ__' + json.dumps({'ok': True, 'files': sorted(os.listdir('/content/cq'))}))
'''

R_START_SETUP = R_HEAD + r'''
A = ARGS
def alive(pidfile, word):
    try:
        pid = int(open(pidfile).read().strip())
        return word in open('/proc/%d/cmdline' % pid, 'rb').read().decode('utf-8', 'replace')
    except Exception:
        return False
if alive('/content/setup.pid', 'setup_vm.sh'):
    print('__CQ__' + json.dumps({'pid': int(open('/content/setup.pid').read()), 'started': False}))
else:
    if A.get('force_reinstall') and os.path.exists('/content/READY'):
        os.remove('/content/READY')
    env = dict(os.environ)
    for k in ('PYTHONPATH', 'PYTHONHOME', 'MPLBACKEND', 'PYTHONSTARTUP', 'HF_TOKEN', 'HUGGING_FACE_HUB_TOKEN', 'HUGGINGFACE_HUB_TOKEN'):
        env.pop(k, None)
    for k, v in (A.get('env') or {}).items():
        env[str(k)] = str(v)
    log = open('/content/setup.log', 'ab')
    p = subprocess.Popen(['bash', '/content/cq/setup_vm.sh'], stdout=log, stderr=subprocess.STDOUT,
                         stdin=subprocess.DEVNULL, cwd='/content', env=env, start_new_session=True)
    open('/content/setup.pid', 'w').write(str(p.pid))
    print('__CQ__' + json.dumps({'pid': p.pid, 'started': True}))
'''

R_SETUP_POLL = R_HEAD + r'''
def alive(pidfile, word):
    try:
        pid = int(open(pidfile).read().strip())
        return word in open('/proc/%d/cmdline' % pid, 'rb').read().decode('utf-8', 'replace')
    except Exception:
        return False
lines = []
try:
    with open('/content/setup.log', 'rb') as f:
        f.seek(0, 2); size = f.tell(); f.seek(max(0, size - 20000))
        lines = f.read().decode('utf-8', 'replace').splitlines()
except Exception:
    pass
steps = [l for l in lines if l.startswith('=== STEP ') or l.startswith('=== [')]
# 当前步骤之后最近一行 rclone 进度（--stats-log-level NOTICE 写进 setup.log）
progress = None
for l in reversed(lines):
    if l.startswith('=== STEP ') or l.startswith('=== ['):
        break
    if ' ETA ' in l and ' / ' in l:
        progress = l
        break
ready = None
try:
    if os.path.exists('/content/READY'):
        ready = json.load(open('/content/READY'))
except Exception:
    ready = None
print('__CQ__' + json.dumps({
    'ready': ready,
    'alive': alive('/content/setup.pid', 'setup_vm.sh'),
    'step': steps[-1] if steps else None,
    'progress': progress,
    'tail': lines[-ARGS['n']:],
}))
'''

R_START_WORKER = R_HEAD + r'''
A = ARGS
def alive(pidfile, word):
    try:
        pid = int(open(pidfile).read().strip())
        return word in open('/proc/%d/cmdline' % pid, 'rb').read().decode('utf-8', 'replace')
    except Exception:
        return False
if alive('/content/worker.pid', 'queue_worker.py'):
    print('__CQ__' + json.dumps({'started': False, 'pid': int(open('/content/worker.pid').read())}))
else:
    if os.path.exists('/content/worker.stop'):
        os.remove('/content/worker.stop')
    env = dict(os.environ)
    for k in ('PYTHONPATH', 'PYTHONHOME', 'MPLBACKEND', 'PYTHONSTARTUP', 'HF_TOKEN', 'HUGGING_FACE_HUB_TOKEN', 'HUGGINGFACE_HUB_TOKEN'):
        env.pop(k, None)
    env['PYTHONUNBUFFERED'] = '1'
    py_bin = A.get('worker_py') or 'python3'
    log = open('/content/worker.log', 'ab')
    p = subprocess.Popen([py_bin, '-u', '/content/cq/queue_worker.py'], stdout=log, stderr=subprocess.STDOUT,
                         stdin=subprocess.DEVNULL, cwd='/content', env=env, start_new_session=True)
    open('/content/worker.pid', 'w').write(str(p.pid))
    print('__CQ__' + json.dumps({'started': True, 'pid': p.pid}))
'''

R_LIST = R_HEAD + r'''
B = '/content'
def ids(d):
    p = os.path.join(B, d)
    try:
        return sorted(x for x in os.listdir(p) if os.path.isdir(os.path.join(p, x)))
    except FileNotFoundError:
        return []
res = {k: ids(k) for k in ('incoming', 'queue', 'running', 'out', 'failed')}
now = time.time()
res['now'] = now
hb = None
try:
    with open('/content/heartbeat.json') as f:
        hb = json.load(f)
except Exception:
    hb = None
res['hb'] = hb
res['hb_age'] = (now - hb['ts']) if hb else None
pid = None
try:
    pid = int(open('/content/worker.pid').read().strip())
except Exception:
    pass
alive = False
if pid:
    try:
        alive = 'queue_worker.py' in open('/proc/%d/cmdline' % pid, 'rb').read().decode('utf-8', 'replace')
    except Exception:
        alive = False
res['worker_pid'] = pid
res['worker_alive'] = alive
try:
    res['ready'] = json.load(open('/content/READY')) if os.path.exists('/content/READY') else None
except Exception:
    res['ready'] = None
try:
    res['created'] = float(open('/content/cq_created').read().strip())
except Exception:
    res['created'] = None
try:
    res['boot_id'] = open('/proc/sys/kernel/random/boot_id').read().strip()
except Exception:
    res['boot_id'] = None
batches = {}
for d in ('queue', 'running', 'out', 'failed'):
    for i in res[d]:
        try:
            batches[i] = open('/content/%s/%s/batch.txt' % (d, i), encoding='utf-8').read().strip()
        except Exception:
            batches[i] = None
res['batches'] = batches
try:
    res['gpu'] = subprocess.run(['nvidia-smi', '--query-gpu=name,memory.total', '--format=csv,noheader'],
                                capture_output=True, text=True, timeout=15).stdout.strip()
except Exception:
    res['gpu'] = None
print('__CQ__' + json.dumps(res))
'''

R_WORKER_LOG = R_HEAD + r'''
lines = []
try:
    with open('/content/worker.log', 'rb') as f:
        f.seek(0, 2); size = f.tell(); f.seek(max(0, size - 30000))
        lines = f.read().decode('utf-8', 'replace').splitlines()
except Exception:
    pass
print('__CQ__' + json.dumps({'tail': lines[-ARGS['n']:]}))
'''

R_STOP_WORKER = R_HEAD + r'''
open('/content/worker.stop', 'w').write(str(time.time()))
print('__CQ__' + json.dumps({'ok': True}))
'''

R_UNSTOP = R_HEAD + r'''
existed = os.path.exists('/content/worker.stop')
if existed:
    os.remove('/content/worker.stop')
print('__CQ__' + json.dumps({'ok': True, 'removed': existed}))
'''

R_KILL_WORKER = R_HEAD + r'''
import signal
res = {'killed': False}
try:
    pid = int(open('/content/worker.pid').read().strip())
    cmd = open('/proc/%d/cmdline' % pid, 'rb').read().decode('utf-8', 'replace')
    if 'queue_worker.py' in cmd:
        try:
            os.killpg(pid, signal.SIGKILL)
        except Exception:
            os.kill(pid, signal.SIGKILL)
        for _ in range(20):
            if not os.path.exists('/proc/%d' % pid):
                break
            time.sleep(0.5)
        res['killed'] = True
        res['pid'] = pid
except Exception as e:
    res['error'] = repr(e)
print('__CQ__' + json.dumps(res))
'''

R_ENQUEUE = R_HEAD + r'''
import re
A = ARGS
jid = A['id']
assert re.match(r'^[a-z0-9_]+(--[0-9a-f]{8})?$', jid), jid
tarp = '/content/incoming/%s.tar' % jid
inc = '/content/incoming/' + jid
token = A.get('token', '')
res = {'id': jid}
def token_of(d):
    try:
        return open(os.path.join(d, 'push_token'), encoding='utf-8').read().strip()
    except Exception:
        return None
try:
    for st in ('queue', 'running', 'out', 'failed'):
        d = '/content/%s/%s' % (st, jid)
        if os.path.exists(d):
            if token and token_of(d) == token:
                res['ok'] = True
                res['note'] = '重试幂等命中 (%s)' % st
                raise StopIteration
            raise RuntimeError('已在 %s 中' % st)
    if not os.path.exists(tarp):
        raise RuntimeError('找不到上传包 %s' % tarp)
    if os.path.exists(inc):
        shutil.rmtree(inc)
    os.makedirs(inc)
    with tarfile.open(tarp) as tf:
        for m in tf.getmembers():
            if not m.isfile() or '/' in m.name or m.name.startswith('.') or m.name in ('', '..'):
                raise RuntimeError('tar 内有非法文件名：%r' % m.name)
            with tf.extractfile(m) as src, open(os.path.join(inc, m.name), 'wb') as dst:
                shutil.copyfileobj(src, dst)
    names = set(os.listdir(inc))
    need = set(A['files'])
    if not need <= names:
        raise RuntimeError('缺少文件：%s' % sorted(need - names))
    open(os.path.join(inc, 'enqueued_at'), 'w').write('%.6f' % time.time())
    open(os.path.join(inc, 'batch.txt'), 'w', encoding='utf-8').write(A.get('batch', ''))
    open(os.path.join(inc, 'push_token'), 'w', encoding='utf-8').write(token)
    os.rename(inc, '/content/queue/' + jid)
    res['ok'] = True
except StopIteration:
    pass
except Exception as e:
    res['ok'] = False
    res['error'] = repr(e)
    if os.path.isdir(inc):
        shutil.rmtree(inc, ignore_errors=True)
if res.get('ok') and os.path.exists(tarp):
    os.remove(tarp)
res['queued'] = len(os.listdir('/content/queue'))
print('__CQ__' + json.dumps(res))
'''

R_PACK = R_HEAD + r'''
A = ARGS
src = '/content/%s/%s' % (A['state'], A['id'])
dst = '/content/pull/%s__%s.tar' % (A['state'], A['id'])
os.makedirs('/content/pull', exist_ok=True)
skip = set(A.get('skip', []))
files = []
with tarfile.open(dst, 'w') as tf:
    for n in sorted(os.listdir(src)):
        p = os.path.join(src, n)
        if os.path.isfile(p) and n not in skip and n not in ('push_token', 'enqueued_at', 'batch.txt', 'attempts'):
            tf.add(p, arcname=n)
            files.append(n)
print('__CQ__' + json.dumps({'tar': dst, 'bytes': os.path.getsize(dst), 'files': files}))
'''

R_RM = R_HEAD + r'''
p = ARGS['path']
assert p.startswith('/content/pull/') or p.startswith('/content/incoming/'), p
if os.path.exists(p):
    os.remove(p)
print('__CQ__' + json.dumps({'ok': True}))
'''


# ---------------------------------------------------------------- VM 代码上传与环境启动

def upload_vm_bundle(name: str, kind: str, include_rclone: bool = True) -> None:
    common_dir = HERE / "common"
    kind_dir = HERE / kind
    if not common_dir.is_dir() or not kind_dir.is_dir():
        raise CQError(f"找不到 VM 脚本目录：{common_dir} 或 {kind_dir}")
    tmpd = Path(tempfile.mkdtemp(prefix="cq_bundle_"))
    try:
        tp = tmpd / "cq_bundle.tar"
        with tarfile.open(tp, "w") as tf:
            for folder in (common_dir, kind_dir):
                for fp in sorted(folder.iterdir()):
                    if fp.is_file() and not fp.name.startswith("."):
                        tf.add(str(fp), arcname=fp.name)
            if (
                include_rclone
                and os.environ.get("COLAB_NO_RCLONE") != "1"
                and RCLONE_CONF_LOCAL is not None
                and RCLONE_CONF_LOCAL.is_file()
                and RCLONE_CONF_LOCAL.stat().st_size > 0
            ):
                tf.add(str(RCLONE_CONF_LOCAL), arcname="rclone.conf")
        upload(name, tp, "/content/cq_bundle.tar")
        rexec(name, code(R_UNPACK_CQ), timeout=60)
    finally:
        shutil.rmtree(tmpd, ignore_errors=True)


def wait_setup(name: str, timeout_min: int, prefix: str = "") -> Dict[str, Any]:
    t0 = time.time()
    last_step = None
    last_progress: Optional[str] = None
    fails = 0
    while True:
        try:
            r = rexec(name, code(R_SETUP_POLL, {"n": 40}), timeout=60)
            fails = 0
        except CQError as e:
            fails += 1
            tprint(f"[{now_str()}] 查装环境进度重试（第 {fails} 次）：{str(e).splitlines()[0]}", prefix)
            if fails >= 6:
                raise CQError(f"会话 {name} 连续 6 次查不到装环境进度")
            time.sleep(25)
            continue
        if r.get("ready"):
            rd = r["ready"]
            tprint(
                f"[{now_str()}] 环境就绪：耗时 {rd.get('seconds', 0) / 60:.1f} 分钟，已装引擎 {rd.get('engines')}",
                prefix,
            )
            return rd
        if r.get("step") != last_step:
            last_step = r.get("step")
            last_progress = None
            if last_step:
                tprint(f"  [{now_str()}] {last_step}", prefix)
        progress = fmt_rclone_progress(r.get("progress"))
        if progress and progress != last_progress:
            last_progress = progress
            tprint(f"  [{now_str()}] {progress}", prefix)
        if not r.get("alive"):
            LOGS.mkdir(parents=True, exist_ok=True)
            lp = LOGS / f"setup_failed_{name}_{time.strftime('%m%d_%H%M')}.log"
            try:
                download(name, "/content/setup.log", lp)
                tprint(f"  完整失败日志已拉回：{lp}", prefix)
            except CQError:
                pass
            raise CQError(f"会话 {name} 装环境异常退出。日志末尾：\n" + "\n".join(r.get("tail") or []))
        if time.time() - t0 > timeout_min * 60:
            raise CQError(f"会话 {name} 装环境超过 {timeout_min} 分钟未完成。日志末尾：\n" + "\n".join(r.get("tail") or []))
        time.sleep(25)


def ensure_worker(name: str, kind: str, load_timeout_min: int = 25, quiet: bool = False, prefix: str = "") -> int:
    spec = KIND_SPECS[kind]
    st = rexec(name, code(R_LIST), timeout=60)
    if st.get("worker_alive") and st.get("hb") and st["hb"].get("state") in ("idle", "running", "loading"):
        if not quiet:
            hb = st["hb"]
            tprint(f"  工人在跑（pid {st['worker_pid']}，{hb.get('state')}，引擎={hb.get('engine')}，心跳 {fmt_age(st.get('hb_age'))}）", prefix)
        if st["hb"].get("state") != "loading":
            return int(st["worker_pid"])
    else:
        upload_vm_bundle(name, kind)
        r = rexec(name, code(R_START_WORKER, {"worker_py": spec["worker_py"]}), timeout=60)
        tprint(f"[{now_str()}] 工人{'已拉起' if r.get('started') else '已在运行'}（pid {r['pid']}），等待模型就绪……", prefix)

    t0 = time.time()
    last = None
    while True:
        time.sleep(12)
        try:
            st = rexec(name, code(R_LIST), timeout=60)
        except CQError as e:
            tprint(f"  查心跳重试：{str(e).splitlines()[0]}", prefix)
            continue
        hb = st.get("hb") or {}
        s = hb.get("state")
        if s != last:
            last = s
            tprint(f"  [{now_str()}] 工人状态：{s}（引擎={hb.get('engine')}）", prefix)
        if st.get("worker_alive") and s in ("idle", "running"):
            tprint(f"[{now_str()}] 工人就绪（pid {st['worker_pid']}，加载耗时 {hb.get('load_s', 0)}s）", prefix)
            return int(st["worker_pid"])
        if not st.get("worker_alive") and time.time() - t0 > 20:
            lg = rexec(name, code(R_WORKER_LOG, {"n": 40}), timeout=60)
            raise CQError(f"会话 {name} 工人退出。/content/worker.log 末尾：\n" + "\n".join(lg.get("tail") or []))
        if time.time() - t0 > load_timeout_min * 60:
            lg = rexec(name, code(R_WORKER_LOG, {"n": 30}), timeout=60)
            raise CQError(f"会话 {name} 工人 {load_timeout_min} 分钟未就绪。日志末尾：\n" + "\n".join(lg.get("tail") or []))


def _fresh_pending(exclude: set) -> List[str]:
    RUN_DIR.mkdir(parents=True, exist_ok=True)
    now = time.time()
    res = []
    for p in RUN_DIR.glob(".pending_*.json"):
        try:
            obj = json.loads(p.read_text(encoding="utf-8"))
            nm = obj.get("session")
            if nm and nm not in exclude and now - float(obj.get("ts", 0)) < 900:
                res.append(nm)
        except Exception:
            pass
    return res


def _up_one(
    name: str,
    kind: str,
    want_gpu: str,
    engine: str,
    setup_timeout_min: int,
    load_timeout_min: int,
    already_open: bool,
    balance_before: Optional[float],
    multi: bool,
) -> None:
    pfx = name if multi else ""
    spec = KIND_SPECS[kind]
    created: Optional[float] = None
    try:
        if not already_open:
            t0 = time.time()
            tprint(f"[{now_str()}] 开新机器 {name}（显卡 {want_gpu}，开机前余额 {balance_before}）……", pfx)
            st0 = {
                "session": name,
                "kind": kind,
                "created": t0,
                "created_str": now_str(t0),
                "gpu_want": want_gpu,
                "balance_before": balance_before,
            }
            save_state(name, st0)
            colab(["new", "-s", name, "--gpu", want_gpu], timeout=900, marker="Session READY")
            created = t0
            st0["vm_ready_s"] = round(time.time() - t0, 1)
            save_state(name, st0)
            tprint(f"[{now_str()}] 机器就绪，开机耗时 {time.time() - t0:.0f}s", pfx)
        else:
            st = load_state(name)
            created = st.get("created") if st else None
            tprint(f"[{now_str()}] 会话 {name} 已开着，直接复用", pfx)
    finally:
        try:
            pending_path(name).unlink()
        except OSError:
            pass

    probe = rexec(name, code(R_PROBE, {"created": created}), timeout=120)
    gpu_actual = probe.get("gpu") or ""
    tprint(f"  分配显卡：{gpu_actual}", pfx)
    if not _gpu_matches(want_gpu, gpu_actual):
        if not already_open:
            colab(["stop", "-s", name], timeout=300)
            raise CQError(f"会话 {name} 分到的不是 {want_gpu}（实际 {gpu_actual}），已自动关机防误扣费")
        raise CQError(f"已有会话 {name} 的显卡是 {gpu_actual}，不是请求的 {want_gpu}。请传对 gpu 或先 down")

    ready = probe.get("ready")
    need_setup = False
    if not ready or ready.get("kind") != kind:
        need_setup = True
    elif engine not in ("both", "all") and engine not in (ready.get("engines") or []):
        need_setup = True
    elif engine in ("both", "all"):
        expected = 2 if kind in ("image", "video") else 3
        if len(ready.get("engines") or []) < expected:
            need_setup = True

    if need_setup:
        if probe.get("setup_alive"):
            tprint("  后台正在装环境，继续等待……", pfx)
        else:
            upload_vm_bundle(name, kind)
            r = rexec(
                name,
                code(R_START_SETUP, {"env": {spec["engine_env"]: engine}, "force_reinstall": bool(ready)}),
                timeout=60,
            )
            tprint(f"[{now_str()}] 后台开始装环境（pid {r['pid']}，{spec['engine_env']}={engine}）", pfx)
        wait_setup(name, setup_timeout_min, prefix=pfx)
    else:
        tprint(f"  环境已就绪（引擎 {ready.get('engines')}）", pfx)

    ensure_worker(name, kind, load_timeout_min=load_timeout_min, prefix=pfx)
    tprint(f"[{now_str()}] {name} up 完成", pfx)


def cmd_up(a: argparse.Namespace) -> int:
    kind = a.kind
    spec = KIND_SPECS[kind]
    engine = a.engine or spec["default_engine"]
    if engine not in spec["engines"]:
        raise CQError(f"{kind} 的 engine 只能是 {spec['engines']}，收到 {engine!r}")
    want_gpu = a.gpu or ("L4" if (kind == "video" and engine == "latentsync") else spec["default_gpu"])
    if want_gpu not in spec["gpus"]:
        raise CQError(f"gpu 只能是 {spec['gpus']}，收到 {want_gpu!r}")

    targets = resolve_sessions(a, for_up=True)
    max_machines = max(int(a.max_machines), len(targets)) if getattr(a, "machines", 1) > 1 or getattr(a, "sessions", None) else int(a.max_machines)

    with file_lock(PROVISION_LOCK):
        open_names, _ = list_sessions()
        to_create = [s for s in targets if s not in open_names]
        if to_create:
            pend = _fresh_pending(exclude=set(open_names) | set(targets))
            occupied = set(open_names) | set(pend) | set(targets)
            if len(occupied) > max_machines:
                raise CQError(
                    f"机器总数将达 {len(occupied)} 台（已开 {open_names}"
                    + (f"，开机中 {pend}" if pend else "")
                    + f"，本次要开 {to_create}），超过上限 --max-machines {max_machines}。"
                    "请先关掉不用机器，或调大 maxMachines。"
                )
            u0 = _safe_usage()
            bal0 = u0.get("balance")
            now_t = time.time()
            for s in to_create:
                pending_path(s).write_text(json.dumps({"session": s, "ts": now_t}), encoding="utf-8")
        else:
            bal0 = None

    multi = len(targets) > 1
    errs: List[str] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(targets)) as ex:
        futs = {
            ex.submit(
                _up_one,
                s,
                kind,
                want_gpu,
                engine,
                a.setup_timeout_min,
                a.load_timeout_min,
                s in open_names,
                bal0,
                multi,
            ): s
            for s in targets
        }
        for fut in concurrent.futures.as_completed(futs):
            s = futs[fut]
            try:
                fut.result()
            except Exception as e:
                errs.append(f"{s}：{e}")
    if errs:
        raise CQError("部分机器启动失败：\n" + "\n".join(errs))
    if multi:
        print(f"[{now_str()}] 集群全部就绪（共 {len(targets)} 台：{', '.join(targets)}）。记得推完队列起 guard_start，用完调 down！")
    return 0


# ---------------------------------------------------------------- push（支持多机智能分片）

def validate_local_job(d: Path, expected_kind: str) -> Tuple[Optional[Dict[str, Any]], List[str]]:
    errs: List[str] = []
    jp = d / "job.json"
    if not jp.is_file():
        return None, ["缺少 job.json"]
    try:
        job = json.loads(jp.read_text(encoding="utf-8"))
    except Exception as e:
        return None, [f"job.json 解析失败：{e}"]
    jid = job.get("id")
    if not isinstance(jid, str) or not ID_RE.match(jid):
        errs.append(f"id 不合法：{jid!r}")
    elif jid != d.name:
        errs.append(f"id {jid} 与目录名 {d.name} 不一致")
    if job.get("kind") and job.get("kind") != expected_kind:
        errs.append(f"任务类型是 {job.get('kind')}，不是当前流水线 {expected_kind}")
    files = job.get("files") or []
    if not isinstance(files, list):
        errs.append("files 字段必须是列表")
        files = []
    for fn in files:
        if not isinstance(fn, str) or "/" in fn or fn.startswith("."):
            errs.append(f"文件名不合法：{fn!r}")
        elif not (d / fn).is_file():
            errs.append(f"缺少输入文件：{fn}")
    seeds = job.get("seeds")
    if not isinstance(seeds, list) or not seeds or not all(isinstance(s, int) and not isinstance(s, bool) for s in seeds):
        errs.append(f"seeds 必须是非空整数列表：{seeds!r}")
    return job, errs


def _push_item_to_session(sess: str, batch_name: str, d: Path, job: Dict[str, Any], key: str, multi: bool) -> Tuple[str, bool, str]:
    files = ["job.json"] + list(job.get("files") or [])
    tmpd = Path(tempfile.mkdtemp(prefix="cq_push_"))
    try:
        tp = tmpd / f"{key}.tar"
        with tarfile.open(tp, "w") as tf:
            for fn in files:
                tf.add(str(d / fn), arcname=fn)
        upload(sess, tp, f"/content/incoming/{key}.tar")
    finally:
        shutil.rmtree(tmpd, ignore_errors=True)
    r = rexec(sess, code(R_ENQUEUE, {"id": key, "files": files, "batch": batch_name, "token": uuid.uuid4().hex}), timeout=60)
    jid = job["id"]
    tag = f" → {sess}" if multi else ""
    if r.get("ok"):
        msg = f"  + {jid}{tag}：已入队（引擎={job.get('engine')}，种子={job.get('seeds')}，该机排队 {r['queued']} 件）"
        return jid, True, msg
    return jid, False, f"  ✗ {jid}{tag}：入队失败：{r.get('error')}"


def cmd_push(a: argparse.Namespace) -> int:
    kind = a.kind
    batch = Path(a.batch).resolve()
    jobs_dir = batch / "jobs"
    if not jobs_dir.is_dir():
        raise CQError(f"找不到任务目录：{jobs_dir}")
    targets = resolve_sessions(a, batch=batch)
    open_names, _ = list_sessions()
    missing = [s for s in targets if s not in open_names]
    if missing:
        raise NoSession(f"以下会话未开机：{missing}（当前已开：{open_names}）")

    # 并发查询所有目标机器状态
    vm_states: Dict[str, Dict[str, Any]] = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(targets)) as ex:
        futs = {ex.submit(rexec, s, code(R_LIST), 60): s for s in targets}
        for fut in concurrent.futures.as_completed(futs):
            s = futs[fut]
            vm_states[s] = fut.result()

    where: Dict[str, Tuple[str, str, Optional[str]]] = {}
    loads: Dict[str, int] = {}
    vm_engines: Dict[str, Optional[str]] = {}
    for s in targets:
        st = vm_states[s]
        if not st.get("worker_alive"):
            print(f"  注意：{s} 上的工人未在运行，先跑 up 把工人拉起来", flush=True)
        loads[s] = len(st.get("queue", [])) + len(st.get("running", []))
        vm_engines[s] = (st.get("hb") or {}).get("engine")
        bmap = st.get("batches") or {}
        for state_name in ("queue", "running", "out", "failed"):
            for k in st.get(state_name, []):
                where[k] = (s, state_name, bmap.get(k))

    to_push: List[Tuple[Path, Dict[str, Any], str]] = []
    skipped: List[str] = []
    bad: List[str] = []

    for d in sorted(p for p in jobs_dir.iterdir() if p.is_dir()):
        job, errs = validate_local_job(d, kind)
        if errs or job is None:
            bad.append(d.name)
            print(f"  ✗ {d.name}：" + "；".join(errs), flush=True)
            continue
        jid = job["id"]
        key = batch_key(jid, batch.name)
        if key in where:
            sess_on, st_on, vb = where[key]
            if vb != batch.name:
                bad.append(jid)
                print(f"  ✗ {jid}：{sess_on} 上 {st_on}/{key} 批次记录为 {vb!r} != {batch.name!r}", flush=True)
                continue
            skipped.append(jid)
            print(f"  - {jid}：已在 {sess_on} 的 {st_on} 中，跳过", flush=True)
            continue
        to_push.append((d, job, key))

    # 按 engine 聚合并分配给最空闲 / 引擎匹配的机器
    to_push.sort(key=lambda item: (str(item[1].get("engine") or ""), item[1]["id"]))
    plan_by_sess: Dict[str, List[Tuple[Path, Dict[str, Any], str]]] = {s: [] for s in targets}
    for d, job, key in to_push:
        eng = job.get("engine")
        best_s = min(
            targets,
            key=lambda s: (loads[s], 0 if vm_engines.get(s) == eng else 1, targets.index(s)),
        )
        plan_by_sess[best_s].append((d, job, key))
        loads[best_s] += 1
        if vm_engines.get(best_s) is None:
            vm_engines[best_s] = eng

    # 记录本批次绑定的会话集合，供后续 status/pull/down 自动识别
    prev_saved = read_batch_sessions(batch)
    merged_sessions = list(dict.fromkeys(prev_saved + targets))
    write_batch_sessions(batch, kind, merged_sessions)

    multi = len(targets) > 1
    pushed: List[str] = []

    def push_worker(sess: str, items: List[Tuple[Path, Dict[str, Any], str]]) -> None:
        for d, job, key in items:
            jid, ok, msg = _push_item_to_session(sess, batch.name, d, job, key, multi)
            tprint(msg)
            with _PRINT_LOCK:
                if ok:
                    pushed.append(jid)
                else:
                    bad.append(jid)

    active_plans = {s: items for s, items in plan_by_sess.items() if items}
    if active_plans:
        with concurrent.futures.ThreadPoolExecutor(max_workers=len(active_plans)) as ex:
            futs = [ex.submit(push_worker, s, items) for s, items in active_plans.items()]
            for fut in concurrent.futures.as_completed(futs):
                fut.result()

    print(
        f"推完（机器 {', '.join(targets)}）：新入队 {len(pushed)} 件，跳过 {len(skipped)} 件，错误 {len(bad)} 件",
        flush=True,
    )
    return 1 if bad else 0


# ---------------------------------------------------------------- status

def disp(st: Dict[str, Any], key: str) -> str:
    b = (st.get("batches") or {}).get(key)
    return f"{key_id(key)}［{b}］" if b else key


def cmd_status(a: argparse.Namespace) -> int:
    batch = Path(a.batch).resolve() if getattr(a, "batch", None) else None
    targets = resolve_sessions(a, batch=batch)
    open_names, _ = list_sessions()
    u = _safe_usage()

    alive_targets = [s for s in targets if s in open_names]
    if not alive_targets:
        raise NoSession(f"目标会话均不在线：{targets}（当前在线：{open_names}）")

    vm_states: Dict[str, Dict[str, Any]] = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(alive_targets)) as ex:
        futs = {ex.submit(rexec, s, code(R_LIST), 90): s for s in alive_targets}
        for fut in concurrent.futures.as_completed(futs):
            s = futs[fut]
            vm_states[s] = fut.result()

    tot_q = tot_r = tot_out = tot_fail = 0
    max_hb_age: Optional[float] = None

    for s in targets:
        if s not in vm_states:
            print(f"=== 会话 {s}：已关机/不在线 ===")
            continue
        st = vm_states[s]
        local = load_state(s) or {}
        created = local.get("created") or st.get("created")
        hb = st.get("hb") or {}
        up_h = (time.time() - created) / 3600 if created else None
        head = f"=== 会话 {s}：" if len(targets) > 1 else f"会话 {s}："
        print(head + "在线" + (f"，开机 {up_h:.2f} 小时" if up_h is not None else ""))
        print(f"显卡：{st.get('gpu') or '未知'}")
        if st.get("ready"):
            rd = st["ready"]
            print(f"环境：已就绪（{rd.get('kind')}，已装引擎 {rd.get('engines')}，装耗时 {rd.get('seconds', 0) / 60:.1f} 分钟）")
        else:
            print("环境：尚未装好")
        if st.get("worker_alive"):
            cur = hb.get("current")
            doing = f"在做 {disp(st, cur)}（种子 {hb.get('seed')}）" if cur else "空闲"
            if not cur and hb.get("idle_since") and hb.get("ts"):
                doing += f" {max(0, (hb['ts'] - hb['idle_since'])) / 60:.0f} 分钟"
            gpu_mem = ""
            if hb.get("gpu_total_mb"):
                gpu_mem = f"，显存 {hb.get('gpu_used_mb', 0) / 1024:.1f}/{hb['gpu_total_mb'] / 1024:.1f} GB"
            print(
                f"工人：在跑（pid {st['worker_pid']}，{hb.get('state')}，引擎={hb.get('engine')}，{doing}{gpu_mem}），"
                f"完成 {hb.get('jobs_done', 0)}、失败 {hb.get('jobs_failed', 0)}"
            )
        else:
            print(f"工人：未运行（上次状态 {hb.get('state')}，{hb.get('last_error') or ''}）")
        for k, label in (("queue", "排队"), ("running", "在跑"), ("out", "做完"), ("failed", "失败")):
            ids = st.get(k, [])
            if ids:
                print(f"  {label} {len(ids)}：{', '.join(disp(st, x) for x in ids)}")
        tot_q += len(st.get("queue", []))
        tot_r += len(st.get("running", []))
        tot_out += len(st.get("out", []))
        tot_fail += len(st.get("failed", []))
        if st.get("hb_age") is not None:
            max_hb_age = st["hb_age"] if max_hb_age is None else max(max_hb_age, st["hb_age"])

    bal = u.get("balance")
    rate = u.get("rate")
    prefix = f"集群 {len(alive_targets)}/{len(targets)} 台｜" if len(targets) > 1 else ""
    print(
        f"{prefix}排队 {tot_q}｜在跑 {tot_r}｜做完 {tot_out}｜失败 {tot_fail}"
        f"｜心跳 {fmt_age(max_hb_age)}｜余额 {bal}（每小时 {rate}）"
    )
    return 0


# ---------------------------------------------------------------- pull & sheet & manifest

def safe_extract(tar_path: Path, dest: Path) -> None:
    dest.mkdir(parents=True, exist_ok=True)
    with tarfile.open(tar_path) as tf:
        for m in tf.getmembers():
            if not m.isfile() or "/" in m.name or "\\" in m.name or m.name.startswith(".") or not m.name:
                raise CQError(f"拉回包内有非法文件名：{m.name!r}")
            with tf.extractfile(m) as src, open(dest / m.name, "wb") as dst:
                shutil.copyfileobj(src, dst)


def pull_one(name: str, state: str, key: str, dest: Path, skip: List[str], expect_batch: str) -> Dict[str, Any]:
    r = rexec(name, code(R_PACK, {"state": state, "id": key, "skip": skip}), timeout=120)
    tmpd = Path(tempfile.mkdtemp(prefix="cq_pull_"))
    try:
        tp = tmpd / "x.tar"
        download(name, r["tar"], tp)
        part = dest.parent / (dest.name + ".partial")
        if part.exists():
            shutil.rmtree(part)
        safe_extract(tp, part)
        got = None
        for fn in ("done.json", "fail.json"):
            try:
                got = json.loads((part / fn).read_text(encoding="utf-8")).get("batch")
                break
            except Exception:
                continue
        if got != expect_batch:
            shutil.rmtree(part, ignore_errors=True)
            raise CQError(f"{name}:{state}/{key} 批次记录为 {got!r} != {expect_batch!r}")
        if dest.exists():
            shutil.rmtree(dest)
        part.rename(dest)
    finally:
        shutil.rmtree(tmpd, ignore_errors=True)
        try:
            rexec(name, code(R_RM, {"path": r["tar"]}), timeout=60)
        except Exception:
            pass
    return r


def build_manifest_and_sheet(batch: Path, kind: str) -> Optional[Path]:
    """汇总 <batch>/out 与 failed 生成 manifest.json；若是生图/生视频则同时拼总表 sheet.png。"""
    out_dir = batch / "out"
    fail_dir = batch / "failed"
    items_done: List[Dict[str, Any]] = []
    items_failed: List[Dict[str, Any]] = []

    if out_dir.is_dir():
        for jd in sorted(p for p in out_dir.iterdir() if p.is_dir() and not p.name.endswith(".partial")):
            dp = jd / "done.json"
            if dp.is_file():
                try:
                    items_done.append(json.loads(dp.read_text(encoding="utf-8")))
                except Exception:
                    pass
    if fail_dir.is_dir():
        for jd in sorted(p for p in fail_dir.iterdir() if p.is_dir() and not p.name.endswith(".partial")):
            fp = jd / "fail.json"
            if fp.is_file():
                try:
                    items_failed.append(json.loads(fp.read_text(encoding="utf-8")))
                except Exception:
                    pass

    manifest = {
        "batch": batch.name,
        "kind": kind,
        "updated": now_str(),
        "done_count": len(items_done),
        "failed_count": len(items_failed),
        "done": items_done,
        "failed": items_failed,
    }
    (batch / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")

    if not KIND_SPECS[kind]["has_sheet"] or not items_done:
        return None

    from PIL import Image, ImageDraw, ImageFont

    rows: List[Tuple[str, str, int, Optional[Path]]] = []
    for done in items_done:
        jid = done.get("id") or "?"
        eng = done.get("engine") or ""
        jd = out_dir / jid
        for s_ in done.get("seeds") or []:
            seed = s_.get("seed", 0)
            pv = jd / f"seed{seed}_preview.jpg"
            if not pv.is_file():
                pv = jd / str(s_.get("file") or "")
            rows.append((jid, eng, seed, pv if (s_.get("ok") and pv.is_file()) else None))

    if not rows:
        return None

    font = small = None
    for fp_str in (
        "/System/Library/Fonts/PingFang.ttc",
        "/System/Library/Fonts/STHeiti Medium.ttc",
        "/System/Library/Fonts/Hiragino Sans GB.ttc",
        "/Library/Fonts/Arial Unicode.ttf",
    ):
        if os.path.exists(fp_str):
            try:
                font = ImageFont.truetype(fp_str, 24)
                small = ImageFont.truetype(fp_str, 17)
                break
            except Exception:
                font = None
    if font is None:
        font = small = ImageFont.load_default()

    row_h = 280
    label_w = 280
    opened: List[Optional[Image.Image]] = []
    max_img_w = 512
    for _, _, _, pv in rows:
        if pv:
            im = Image.open(pv).convert("RGB")
            w = max(128, round(im.width * (row_h - 16) / max(1, im.height)))
            im = im.resize((w, row_h - 16), Image.LANCZOS)
            opened.append(im)
            max_img_w = max(max_img_w, w + 24)
        else:
            opened.append(None)

    sheet = Image.new("RGB", (label_w + max_img_w, row_h * len(rows)), (255, 255, 255))
    dr = ImageDraw.Draw(sheet)
    for i, ((jid, eng, seed, _), im) in enumerate(zip(rows, opened)):
        y = i * row_h
        dr.text((14, y + row_h // 2 - 36), f"{jid}", fill=(40, 40, 40), font=small)
        dr.text((14, y + row_h // 2 - 8), f"[{eng}] 种子 {seed}", fill=(20, 20, 20), font=font)
        if im is not None:
            sheet.paste(im, (label_w + 8, y + 8))
        else:
            dr.text((label_w + 20, y + row_h // 2 - 12), "生成失败", fill=(200, 40, 40), font=font)
        if i:
            dr.line([(0, y), (label_w + max_img_w, y)], fill=(220, 220, 220), width=2)

    sheet_path = batch / "sheet.png"
    sheet.save(sheet_path)
    print(f"  总表已更新：{sheet_path}（共 {len(rows)} 行）")
    return sheet_path


def _local_batch(dest: Path, fn: str) -> Optional[str]:
    try:
        return json.loads((dest / fn).read_text(encoding="utf-8")).get("batch")
    except Exception:
        return None


def cmd_pull(a: argparse.Namespace) -> int:
    kind = a.kind
    batch = Path(a.batch).resolve()
    jobs_dir = batch / "jobs"
    if not jobs_dir.is_dir():
        raise CQError(f"找不到任务目录：{jobs_dir}")
    targets = resolve_sessions(a, batch=batch)
    open_names, _ = list_sessions()
    alive_targets = [s for s in targets if s in open_names]

    vm_states: Dict[str, Dict[str, Any]] = {}
    if alive_targets:
        with concurrent.futures.ThreadPoolExecutor(max_workers=len(alive_targets)) as ex:
            futs = {ex.submit(rexec, s, code(R_LIST), 60): s for s in alive_targets}
            for fut in concurrent.futures.as_completed(futs):
                s = futs[fut]
                vm_states[s] = fut.result()

    # key -> (session, state)
    remote_loc: Dict[str, Tuple[str, str]] = {}
    for s, st in vm_states.items():
        for state_name in ("out", "failed", "running", "queue"):
            for k in st.get(state_name, []):
                remote_loc[k] = (s, state_name)

    local_jobs: List[Tuple[Path, Optional[Dict[str, Any]]]] = []
    for d in sorted(p for p in jobs_dir.iterdir() if p.is_dir()):
        job, _ = validate_local_job(d, kind)
        local_jobs.append((d, job))

    # 如果没有任何在线机器，检查是否全部件早已拉回本地；若是则正常汇总，否则报 NoSession
    if not alive_targets:
        all_local = all(
            ((batch / "out" / ((jb or {}).get("id") or d.name) / "done.json").is_file())
            for d, jb in local_jobs
        )
        if not all_local:
            raise NoSession(f"目标会话均已关闭：{targets}，且尚有未拉回的件")

    n_new = 0
    waiting = 0
    bad = 0

    for d, job in local_jobs:
        jid = (job or {}).get("id") or d.name
        key = batch_key(jid, batch.name)
        skip_files = list((job or {}).get("files") or [])

        dest_out = batch / "out" / jid
        if (dest_out / "done.json").is_file() and _local_batch(dest_out, "done.json") == batch.name:
            print(f"  - {jid}：已在本地 out/，跳过")
            continue

        loc = remote_loc.get(key)
        if not loc:
            dest_fail = batch / "failed" / jid
            if (dest_fail / "log.txt").is_file() and _local_batch(dest_fail, "fail.json") in (batch.name, None):
                print(f"  - {jid}：失败日志已在本地，跳过")
                continue
            print(f"  ? {jid}：在线机器上未找到该件（尚未 push 或机器已关闭）")
            continue

        sess_on, state_on = loc
        try:
            if state_on == "out":
                r = pull_one(sess_on, "out", key, dest_out, skip_files, expect_batch=batch.name)
                done = json.loads((dest_out / "done.json").read_text(encoding="utf-8"))
                segs = []
                for s_ in done.get("seeds") or []:
                    if kind == "audio":
                        segs.append(f"s{s_.get('seed')} {s_.get('duration_sec')}s ({s_.get('rms_dbfs')}dBFS)")
                    elif kind == "video":
                        segs.append(f"s{s_.get('seed')} {s_.get('duration_sec', '?')}s")
                    else:
                        segs.append(f"s{s_.get('seed')} {s_.get('width')}x{s_.get('height')}")
                print(f"  + {jid}（来自 {sess_on}）：拉回 {len(r['files'])} 个文件（{r['bytes'] / 1e6:.2f} MB）→ {dest_out}；{', '.join(segs)}")
                n_new += 1
            elif state_on == "failed":
                dest_fail = batch / "failed" / jid
                if (dest_fail / "log.txt").is_file() and _local_batch(dest_fail, "fail.json") in (batch.name, None):
                    print(f"  - {jid}：失败日志已拉过，跳过")
                    continue
                pull_one(sess_on, "failed", key, dest_fail, skip_files, expect_batch=batch.name)
                err = ""
                try:
                    err = json.loads((dest_fail / "fail.json").read_text(encoding="utf-8")).get("error", "")
                except Exception:
                    pass
                print(f"  ✗ {jid}（{sess_on}）：失败，日志见 {dest_fail}/log.txt；{err}")
            else:
                waiting += 1
                print(f"  … {jid}（{sess_on}）：仍在{'运行中' if state_on == 'running' else '排队中'}")
        except CQError as e:
            bad += 1
            print(f"  ✗ {jid}：{e}")

    try:
        build_manifest_and_sheet(batch, kind)
    except Exception as e:
        print(f"  生成汇总表/清单告警：{e}")

    print(f"拉完：新拉回 {n_new} 件，未完成 {waiting} 件" + (f"，出错 {bad} 件" if bad else ""))
    return 1 if bad else 0


def cmd_sheet(a: argparse.Namespace) -> int:
    batch = Path(a.batch).resolve()
    p = build_manifest_and_sheet(batch, a.kind)
    print(f"清单已写入：{batch / 'manifest.json'}" + (f"；总表：{p}" if p else ""))
    return 0


# ---------------------------------------------------------------- down

def stop_session_verified(name: str, tries: int = 3) -> bool:
    last = ""
    for k in range(tries):
        try:
            colab(["stop", "-s", name], timeout=300)
        except CQError as e:
            last = f"第 {k + 1} 次 stop 出错：{str(e).splitlines()[0]}"
        try:
            names, _ = list_sessions()
            if name not in names:
                return True
            last = f"第 {k + 1} 次 stop 后会话 {name} 仍在列表里"
        except CQError as e:
            last += f"；核对 sessions 出错：{str(e).splitlines()[0]}"
        if k + 1 < tries:
            time.sleep(5 + 8 * k)
    raise CQError(f"关机 {name} 重试 {tries} 次仍未确认成功（{last}）")


def _down_one(name: str) -> str:
    lines: List[str] = []
    try:
        st = rexec(name, code(R_LIST), timeout=45, tries=1)
        if st.get("queue") or st.get("running"):
            lines.append(f"  注意：{name} 关机时仍有排队 {len(st.get('queue', []))}、在跑 {len(st.get('running', []))} 件")
    except Exception:
        pass
    local = load_state(name) or {}
    stop_session_verified(name)
    t = time.time()
    created = local.get("created")
    dur = f"{(t - created) / 3600:.2f} 小时" if created else "未知时长"
    lines.append(f"[{now_str()}] 已确认关机：{name}（本次开机 {dur}）")
    if local:
        try:
            local.update({"stopped": t, "stopped_str": now_str(t)})
            hist = RUN_DIR / ".history"
            hist.mkdir(parents=True, exist_ok=True)
            (hist / f"state_{name}_{time.strftime('%m%d_%H%M%S', time.localtime(created or t))}.json").write_text(
                json.dumps(local, ensure_ascii=False, indent=1), encoding="utf-8"
            )
            if state_path(name).exists():
                state_path(name).unlink()
        except Exception:
            pass
    return "\n".join(lines)


def cmd_down(a: argparse.Namespace) -> int:
    batch = Path(a.batch).resolve() if getattr(a, "batch", None) else None
    targets = resolve_sessions(a, batch=batch)
    try:
        open_names, _ = list_sessions()
        to_stop = [s for s in targets if s in open_names]
        already_gone = [s for s in targets if s not in open_names]
    except CQError as e:
        print(f"  查会话列表异常（{str(e).splitlines()[0]}），直接对全部目标执行 stop", flush=True)
        to_stop = list(targets)
        already_gone = []

    if not to_stop:
        raise NoSession(f"会话 {', '.join(already_gone)} 均已不在 colab sessions 中")

    for s in already_gone:
        print(f"  - {s}：已经不在了，跳过")

    u_before = _safe_usage()
    errs: List[str] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(to_stop)) as ex:
        futs = {ex.submit(_down_one, s): s for s in to_stop}
        for fut in concurrent.futures.as_completed(futs):
            s = futs[fut]
            try:
                print(fut.result(), flush=True)
            except Exception as e:
                errs.append(f"{s}：{e}")

    time.sleep(3)
    u_after = _safe_usage()
    print(f"当前账户余额：{u_after.get('balance')} 单位（每小时费率 {u_after.get('rate')}；关机前 {u_before.get('balance')}）", flush=True)
    if errs:
        raise CQError("部分会话关机失败：\n" + "\n".join(errs))
    return 0


# ---------------------------------------------------------------- guard / guard-start / guard-stop / restart-worker

def pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    try:
        cmd = subprocess.run(["ps", "-p", str(pid), "-o", "command="], capture_output=True, text=True).stdout
    except Exception:
        return True
    return ("queue_ctl.py" in cmd or "colab_queue.py" in cmd) and "guard" in cmd


def _read_pid(path: Path) -> Optional[int]:
    try:
        return int(path.read_text().strip())
    except (OSError, ValueError):
        return None


def judge_worker(st: Dict[str, Any], job_timeout_s: float, load_timeout_s: float) -> Optional[str]:
    hb = st.get("hb") or {}
    if not st.get("worker_alive") or not hb.get("ts"):
        return None
    now_vm = hb["ts"] + (st.get("hb_age") or 0)
    s = hb.get("state")
    if s == "running" and hb.get("job_started"):
        age = now_vm - hb["job_started"]
        if age > job_timeout_s:
            return f"单件（{hb.get('current')}）运行 {age / 60:.0f} 分钟，超上限 {job_timeout_s / 60:.0f} 分钟"
    if s == "loading" and hb.get("loading_started"):
        age = now_vm - hb["loading_started"]
        if age > load_timeout_s:
            return f"模型加载 {age / 60:.0f} 分钟，超上限 {load_timeout_s / 60:.0f} 分钟"
    if s == "idle" and hb.get("main_ts"):
        age = now_vm - hb["main_ts"]
        if age > 15 * 60:
            return f"工人空闲但主循环 {age / 60:.0f} 分钟未响应"
    return None


def cmd_guard(a: argparse.Namespace) -> int:
    name = a.session
    kind = a.kind
    idle_lim = a.idle_min * 60
    max_s = a.max_hours * 3600
    interval = a.interval_sec
    job_to = a.job_timeout_min * 60
    load_to = a.worker_load_timeout_min * 60
    pidf = guard_pid_path(name)
    logp = guard_log_path(name)
    stop = {"flag": False}

    def glog(msg: str) -> None:
        RUN_DIR.mkdir(parents=True, exist_ok=True)
        with open(logp, "a", encoding="utf-8") as f:
            f.write(f"{now_str()} {msg}\n")

    def on_term(signum: int, _frame: Any) -> None:
        stop["flag"] = True
        glog(f"guard 收到信号 {signum} 退出（不关机）")
        try:
            if pidf.exists() and pidf.read_text().strip() == str(os.getpid()):
                pidf.unlink()
        except Exception:
            pass
        sys.exit(0)

    RUN_DIR.mkdir(parents=True, exist_ok=True)
    old = _read_pid(pidf)
    if old and old != os.getpid() and pid_alive(old):
        print(f"会话 {name} 的 guard 已在运行（pid {old}）", file=sys.stderr)
        return 1
    signal.signal(signal.SIGTERM, on_term)
    signal.signal(signal.SIGINT, on_term)
    pidf.write_text(str(os.getpid()))
    glog(f"guard 启动（pid={os.getpid()}，kind={kind}，会话={name}，空闲上限={a.idle_min:g}m，时长上限={a.max_hours:g}h）")

    my_idle_since: Optional[float] = None
    last_hb_ts: Optional[float] = None
    restarts = 0
    first_seen = time.time()
    boot_id = None
    down_fails = 0
    try:
        while not stop["flag"]:
            wait = interval
            try:
                t = time.time()
                try:
                    names, _ = list_sessions()
                except CQError as e:
                    glog(f"查会话失败：{str(e).splitlines()[0]}")
                    names = None
                if names is not None and name not in names:
                    glog(f"会话 {name} 已下线，guard 退出")
                    return 0 if down_fails else 2
                local = load_state(name) or {}
                st = None
                try:
                    st = rexec(name, code(R_LIST), timeout=90)
                except (CQError, NoSession) as e:
                    glog(f"查心跳失败：{str(e).splitlines()[0]}")
                if st is not None and st.get("boot_id") and st["boot_id"] != boot_id:
                    if boot_id is not None:
                        restarts = 0
                        my_idle_since = None
                        last_hb_ts = None
                        first_seen = t
                    boot_id = st["boot_id"]
                created = local.get("created") or (st or {}).get("created") or first_seen
                up_s = t - created
                if st is not None:
                    q, r_cnt = len(st.get("queue", [])), len(st.get("running", []))
                    hb = st.get("hb") or {}
                    hb_age = st.get("hb_age")
                    if hb_age is not None:
                        last_hb_ts = t - hb_age
                    stale = hb_age is None or hb_age > 15 * 60
                    stuck = judge_worker(st, job_to, load_to)
                    if stuck:
                        if restarts < 3:
                            restarts += 1
                            glog(f"工人卡死：{stuck}，第 {restarts} 次重启")
                            try:
                                rexec(name, code(R_KILL_WORKER), timeout=60)
                                ensure_worker(name, kind, quiet=True)
                                stuck = None
                            except (CQError, NoSession) as e:
                                glog(f"重启工人失败：{str(e).splitlines()[0]}")
                        else:
                            glog(f"工人卡死且已重启 {restarts} 次，按空闲计")
                    elif stale and (q or r_cnt) and not st.get("worker_alive") and restarts < 3:
                        restarts += 1
                        glog(f"工人掉线且仍有队列，第 {restarts} 次拉起")
                        try:
                            ensure_worker(name, kind, quiet=True)
                            stale = False
                        except (CQError, NoSession) as e:
                            glog(f"拉起失败：{str(e).splitlines()[0]}")
                    elif restarts and not stale and st.get("worker_alive") and hb.get("state") in ("idle", "running"):
                        restarts = 0

                    idle = stale or bool(stuck) or (q == 0 and r_cnt == 0)
                    if idle:
                        if my_idle_since is None:
                            my_idle_since = t
                        idle_for = t - my_idle_since
                        if not stale and not stuck and hb.get("state") == "idle" and hb.get("idle_since") and hb.get("ts"):
                            idle_for = hb["ts"] - hb["idle_since"] + (hb_age or 0)
                            my_idle_since = t - idle_for
                    else:
                        my_idle_since = None
                        idle_for = 0.0
                    glog(
                        f"排队 {q} 在跑 {r_cnt} 做完 {len(st.get('out', []))} 失败 {len(st.get('failed', []))}"
                        f" 空闲 {idle_for / 60:.0f}/{a.idle_min:g}m 开机 {up_s / 3600:.2f}/{a.max_hours:g}h"
                    )
                else:
                    stale_for = (t - last_hb_ts) if last_hb_ts else None
                    if stale_for is None or stale_for > 15 * 60:
                        if my_idle_since is None:
                            my_idle_since = t
                        idle_for = t - my_idle_since
                    else:
                        idle_for = (t - my_idle_since) if my_idle_since else 0.0
                    glog(f"未取到状态 空闲 {idle_for / 60:.0f}/{a.idle_min:g}m 开机 {up_s / 3600:.2f}/{a.max_hours:g}h")

                reason = None
                if idle_for >= idle_lim:
                    reason = f"空闲满 {a.idle_min:g} 分钟"
                elif up_s >= max_s:
                    reason = f"开机满 {a.max_hours:g} 小时"
                if reason:
                    glog(f"{reason}，自动执行 down")
                    buf = io.StringIO()
                    try:
                        single_ns = argparse.Namespace(kind=kind, session=name, sessions=None, machines=1, batch=None, explicit_session=True)
                        with redirect_stdout(buf):
                            cmd_down(single_ns)
                        ok = True
                    except NoSession:
                        ok = True
                    except Exception as e:
                        ok = False
                        err = e
                    for ln in buf.getvalue().strip().splitlines():
                        glog("down: " + ln)
                    if ok:
                        glog("自动关机完成，guard 退出")
                        return 0
                    down_fails += 1
                    glog(f"down 失败（第 {down_fails} 次），稍后重试：{err}")
                    wait = min(interval, 60)
            except SystemExit:
                raise
            except BaseException as e:
                if isinstance(e, KeyboardInterrupt):
                    raise
                glog(f"guard 轮询异常（继续运行）：{e!r}")
                wait = min(interval, 60)
            slept = 0
            while slept < wait and not stop["flag"]:
                time.sleep(min(5, wait - slept))
                slept += 5
    finally:
        try:
            if pidf.exists() and pidf.read_text().strip() == str(os.getpid()):
                pidf.unlink()
        except Exception:
            pass
    return 0


def _launchd_ok() -> bool:
    return bool(sys.platform == "darwin" and shutil.which("launchctl") and os.environ.get("CQ_GUARD_MODE") != "nohup")


def _launchd_bootout(name: str) -> None:
    subprocess.run(["launchctl", "bootout", f"gui/{os.getuid()}/{guard_label(name)}"], capture_output=True, text=True)


def _copy_code_for_guard(name: str, kind: str) -> Path:
    gc_dir = guard_code_dir(name)
    if gc_dir.exists():
        shutil.rmtree(gc_dir)
    (gc_dir / "common").mkdir(parents=True)
    (gc_dir / kind).mkdir(parents=True)
    shutil.copy2(Path(__file__).resolve(), gc_dir / "queue_ctl.py")
    for fp in (HERE / "common").iterdir():
        if fp.is_file():
            shutil.copy2(fp, gc_dir / "common" / fp.name)
    for fp in (HERE / kind).iterdir():
        if fp.is_file():
            shutil.copy2(fp, gc_dir / kind / fp.name)
    return gc_dir / "queue_ctl.py"


def _spawn_guard_launchd(cmd: List[str], name: str) -> None:
    env = {"PYTHONUNBUFFERED": "1", "LANG": "en_US.UTF-8", "LC_ALL": "en_US.UTF-8", "CQ_RUN_DIR": str(RUN_DIR)}
    for k in ("PATH", "HOME", "USER", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "ALL_PROXY", "all_proxy", "COLAB_BIN"):
        if os.environ.get(k):
            env[k] = os.environ[k]
    out = str(guard_out_path(name))
    plist = {
        "Label": guard_label(name),
        "ProgramArguments": cmd,
        "WorkingDirectory": str(RUN_DIR),
        "StandardOutPath": out,
        "StandardErrorPath": out,
        "EnvironmentVariables": env,
        "RunAtLoad": True,
        "KeepAlive": False,
        "ProcessType": "Standard",
        "AbandonProcessGroup": True,
    }
    pl = guard_plist_path(name)
    with open(pl, "wb") as f:
        plistlib.dump(plist, f)
    _launchd_bootout(name)
    r = subprocess.run(["launchctl", "bootstrap", f"gui/{os.getuid()}", str(pl)], capture_output=True, text=True)
    if r.returncode != 0:
        raise CQError(f"launchctl bootstrap ({name}) 失败：{(r.stderr or r.stdout).strip()}")


def _guard_start_one(name: str, a: argparse.Namespace) -> None:
    RUN_DIR.mkdir(parents=True, exist_ok=True)
    pidf, logf, outf = guard_pid_path(name), guard_log_path(name), guard_out_path(name)
    pid = _read_pid(pidf)
    if pid and pid_alive(pid):
        print(f"会话 {name} 的 guard 已在后台运行（pid {pid}），日志：{logf}")
        return
    if pidf.exists():
        pidf.unlink()
    gargs = [
        "--kind", a.kind, "-s", name, "guard",
        "--idle-min", str(a.idle_min),
        "--max-hours", str(a.max_hours),
        "--interval-sec", str(a.interval_sec),
        "--job-timeout-min", str(a.job_timeout_min),
        "--worker-load-timeout-min", str(a.worker_load_timeout_min),
    ]
    p = None
    if _launchd_ok():
        script = _copy_code_for_guard(name, a.kind)
        _spawn_guard_launchd([sys.executable, str(script)] + gargs, name)
        mode = f"launchd ({guard_label(name)})"
    else:
        out_f = open(outf, "ab")
        p = subprocess.Popen(["nohup", sys.executable, str(Path(__file__).resolve())] + gargs, stdout=out_f, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True)
        mode = "nohup"

    got_pid = None
    for _ in range(30):
        time.sleep(0.5)
        if p is not None and p.poll() is not None:
            raise CQError(f"guard ({name}) 启动即退出（码 {p.returncode}），查看 {outf}")
        got_pid = _read_pid(pidf)
        if got_pid:
            break
    if not got_pid or not pid_alive(got_pid):
        raise CQError(f"guard ({name}) 未在超时内写入 pid 文件，查看 {outf}")
    print(f"会话 {name} 的看门狗已启动：pid {got_pid}（{mode}，空闲 {a.idle_min:g}m 或开机 {a.max_hours:g}h 自动关机）")


def cmd_guard_start(a: argparse.Namespace) -> int:
    batch = Path(a.batch).resolve() if getattr(a, "batch", None) else None
    targets = resolve_sessions(a, batch=batch)
    if not getattr(a, "no_session_check", False):
        open_names, _ = list_sessions()
        missing = [s for s in targets if s not in open_names]
        if missing:
            raise NoSession(f"以下会话未开机：{missing}")
    for s in targets:
        _guard_start_one(s, a)
    return 0


def cmd_guard_stop(a: argparse.Namespace) -> int:
    batch = Path(a.batch).resolve() if getattr(a, "batch", None) else None
    targets = resolve_sessions(a, batch=batch)
    for name in targets:
        pidf = guard_pid_path(name)
        pid = _read_pid(pidf) if pidf.exists() else None
        if pid and pid_alive(pid):
            os.kill(pid, signal.SIGTERM)
            for _ in range(25):
                time.sleep(0.5)
                if not pid_alive(pid):
                    break
            print(f"会话 {name} 的看门狗（pid {pid}）已停止（机器未关）")
        else:
            print(f"会话 {name} 没有在跑的看门狗")
        if pidf.exists():
            pidf.unlink()
        if _launchd_ok():
            _launchd_bootout(name)
    return 0


def cmd_restart_worker(a: argparse.Namespace) -> int:
    kind = a.kind
    targets = resolve_sessions(a)
    open_names, _ = list_sessions()
    for name in targets:
        if name not in open_names:
            raise NoSession(f"没有会话 {name}")
        st = rexec(name, code(R_LIST), timeout=60)
        if st.get("worker_alive"):
            rexec(name, code(R_STOP_WORKER), timeout=60)
            print(f"[{now_str()}] 已通知 {name} 工人（pid {st['worker_pid']}）做完当前件退出……", flush=True)
            t0 = time.time()
            while True:
                time.sleep(8)
                st = rexec(name, code(R_LIST), timeout=60)
                if not st.get("worker_alive"):
                    break
                if time.time() - t0 > a.wait_min * 60:
                    try:
                        rexec(name, code(R_UNSTOP), timeout=60)
                    except Exception:
                        pass
                    raise CQError(f"等待 {name} 旧工人退出超过 {a.wait_min} 分钟，已撤回 worker.stop")
        ensure_worker(name, kind, load_timeout_min=a.load_timeout_min)
    return 0


# ---------------------------------------------------------------- CLI 入口

def main(argv: List[str]) -> int:
    ap = argparse.ArgumentParser(description="多模态 Colab 队列与多机并行控制器")
    ap.add_argument("--kind", required=True, choices=list(KIND_SPECS.keys()))
    ap.add_argument("-s", "--session")
    ap.add_argument("--sessions", help="逗号分隔的多个会话名，用于多机并行")
    ap.add_argument("--machines", type=int, default=1, help="多开机器台数（>1 时自动命名为 <session>-1..<N>）")

    sp = ap.add_subparsers(dest="cmd")

    p_up = sp.add_parser("up")
    p_up.add_argument("--gpu")
    p_up.add_argument("--engine")
    p_up.add_argument("--max-machines", type=int, default=5)
    p_up.add_argument("--setup-timeout-min", type=int, default=60)
    p_up.add_argument("--load-timeout-min", type=int, default=25)

    p_push = sp.add_parser("push")
    p_push.add_argument("batch")

    p_st = sp.add_parser("status")
    p_st.add_argument("--batch")

    p_pull = sp.add_parser("pull")
    p_pull.add_argument("batch")

    p_sheet = sp.add_parser("sheet")
    p_sheet.add_argument("batch")

    p_down = sp.add_parser("down")
    p_down.add_argument("--batch")

    for nm in ("guard", "guard-start"):
        p_g = sp.add_parser(nm)
        p_g.add_argument("--batch")
        p_g.add_argument("--idle-min", type=float, default=15.0)
        p_g.add_argument("--max-hours", type=float, default=4.0)
        p_g.add_argument("--interval-sec", type=int, default=180)
        p_g.add_argument("--job-timeout-min", type=float, default=60.0)
        p_g.add_argument("--worker-load-timeout-min", type=float, default=30.0)
        if nm == "guard-start":
            p_g.add_argument("--no-session-check", action="store_true")

    p_gs = sp.add_parser("guard-stop")
    p_gs.add_argument("--batch")

    p_rw = sp.add_parser("restart-worker")
    p_rw.add_argument("--wait-min", type=int, default=30)
    p_rw.add_argument("--load-timeout-min", type=int, default=25)

    a = ap.parse_args(argv)
    a.explicit_session = bool(a.session)
    a.session = a.session or KIND_SPECS[a.kind]["default_session"]
    if not SESSION_RE.match(a.session):
        print(f"会话名只许字母、数字和 _ . -：{a.session!r}", file=sys.stderr)
        return 1
    if a.machines < 1 or a.machines > 10:
        print("machines 需在 1～10 之间", file=sys.stderr)
        return 1
    if not a.cmd:
        ap.print_help()
        return 1

    dispatch = {
        "up": cmd_up,
        "push": cmd_push,
        "status": cmd_status,
        "pull": cmd_pull,
        "sheet": cmd_sheet,
        "down": cmd_down,
        "guard": cmd_guard,
        "guard-start": cmd_guard_start,
        "guard-stop": cmd_guard_stop,
        "restart-worker": cmd_restart_worker,
    }
    try:
        return dispatch[a.cmd](a)
    except NoSession as e:
        print(f"没有会话：{e}", file=sys.stderr)
        return 2
    except CQError as e:
        print(f"出错：{e}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("已中断", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
