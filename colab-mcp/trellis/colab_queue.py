#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""CQ1 本地命令：管 Colab 上那台跑 TRELLIS 第一版的 L4。由 colab_queue.sh 调用，用法见 README.md。

子命令：up / push / status / pull / down / guard / guard-start / guard-stop，另有 sheet、restart-worker。
退出码：0 成功，1 出错，2 没有会话。
本机 python3（3.9 起）就能跑；拼总表要 Pillow。
"""
import argparse
import fcntl
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
from contextlib import contextmanager
from pathlib import Path

HERE = Path(__file__).resolve().parent
# 插件版：数据（批次、轮子缓存、日志）放在“当前项目”里，不放插件目录。项目根 = $CQ_ROOT，没设就用当前目录。
ROOT = Path(os.environ.get("CQ_ROOT") or os.getcwd()).resolve()
VM_DIR = HERE / "colab"
BATCH_ROOT = ROOT / "tmp" / "建模批次"
CACHE = ROOT / "tmp" / "colab_cache"
WHEELS = CACHE / "wheels"
LOGS = CACHE / "logs"
# 运行目录（CQ1b 改）：锁、guard 的日志和 pid、开机状态放这里，不放 tmp/建模批次/。
# 原因：macOS 的隐私保护（TCC）不许 launchd 起的进程碰 ~/Documents（实测 Operation not permitted），
# guard 要交给 launchd 起才不会跟着 Claude 会话被杀，所以它要用的东西都得在 ~/Documents 外面。
RUN_DIR = Path(os.environ.get("CQ_RUN_DIR") or (
    Path.home() / "Library" / "Application Support" / "cq-colab-queue" if sys.platform == "darwin" else BATCH_ROOT))
GUARD_LOG = RUN_DIR / "guard.log"   # 默认会话 trellis 的；别的会话见 guard_log_path()
GUARD_PID = RUN_DIR / "guard.pid"
GUARD_OUT = RUN_DIR / "guard.out"
LOCK_FILE = RUN_DIR / ".colab.lock"
COLAB = os.environ.get("COLAB_BIN") or shutil.which("colab") or str(Path.home() / ".local/bin/colab")
MARK = "__CQ__"
ID_RE = re.compile(r"^[a-z0-9_]+$")
IMG_RE = re.compile(r"^[A-Za-z0-9_.\-]+\.(png|jpg|jpeg|webp)$", re.I)
PARAM_KEYS = {"ss_steps", "ss_cfg", "slat_steps", "slat_cfg", "simplify", "texture_size", "multiimage_algo"}
STATES = ("incoming", "queue", "running", "out", "failed")
DEFAULT_SESSION = "trellis"
GPU_CHOICES = ("L4", "A100", "H100")  # 轮子按 TORCH_CUDA_ARCH_LIST="8.0;8.9;9.0" 编，三张卡通用；G4 要换 torch，不在这里
GUARD_PLIST = RUN_DIR / "guard.launchd.plist"
GUARD_CODE = RUN_DIR / "code"  # guard-start 把本脚本和 colab/ 拷到这里，launchd 跑这份
GUARD_LABEL = "org.ai-team.cq.guard"
SESSION_RE = re.compile(r"^[A-Za-z0-9_.\-]+$")
BATCH_SEP = "--"  # CQ1c：VM 上的目录名 = <id>--<批次名哈希 8 位>，不同批次的同名件互不相干


# CQ1c（CQ1-9）：每台机器一个 guard。默认会话 trellis 的文件名照旧（guard.pid、guard.log……），
# 别的会话加后缀：guard_<会话>.pid、guard_<会话>.log、code_<会话>/、launchd 任务名 org.ai-team.cq.guard.<会话>。
def _sfx(name):
    return "" if name == DEFAULT_SESSION else "_" + name


def guard_pid_path(name):
    return RUN_DIR / f"guard{_sfx(name)}.pid"


def guard_log_path(name):
    return RUN_DIR / f"guard{_sfx(name)}.log"


def guard_out_path(name):
    return RUN_DIR / f"guard{_sfx(name)}.out"


def guard_plist_path(name):
    return RUN_DIR / f"guard{_sfx(name)}.launchd.plist"


def guard_code_dir(name):
    return RUN_DIR / f"code{_sfx(name)}"


def guard_label(name):
    return GUARD_LABEL if name == DEFAULT_SESSION else f"{GUARD_LABEL}.{name}"


def batch_key(jid, batch_name):
    """CQ1c（CQ1-4）：VM 上一件的目录名。批次名可能有中文，取 sha1 前 8 位。"""
    import hashlib
    return f"{jid}{BATCH_SEP}{hashlib.sha1(batch_name.encode('utf-8')).hexdigest()[:8]}"


def key_id(key):
    return key.split(BATCH_SEP, 1)[0]


def parse_mark_line(line):
    """CQ1c（CQ1-2）：结果标记要整行：去掉首尾空白后以 __CQ__ 开头，后面整段能解析成 JSON 对象才算数。
    报错栈里打出来的源码行（print('__CQ__' + ...)）、超时被杀刷出的半行，都不算。"""
    s = line.strip()
    if not s.startswith(MARK):
        return None
    try:
        obj = json.loads(s[len(MARK):])
    except ValueError:
        return None
    return obj if isinstance(obj, dict) else None


def find_mark(text):
    """从输出里找最后一行合格的结果标记，没有就返回 None。"""
    for line in reversed((text or "").splitlines()):
        obj = parse_mark_line(line)
        if obj is not None:
            return obj
    return None


class CQError(Exception):
    """出错：退出码 1。"""


class NoSession(Exception):
    """没有会话：退出码 2。"""


def now_str(t=None):
    return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(t or time.time()))


def tail(text, n=25):
    lines = (text or "").strip().splitlines()
    return "\n".join(lines[-n:])


def fmt_age(sec):
    if sec is None:
        return "没有心跳"
    sec = int(sec)
    if sec < 120:
        return f"{sec} 秒前"
    if sec < 7200:
        return f"{sec // 60} 分钟前"
    return f"{sec / 3600:.1f} 小时前"


# ---------------------------------------------------------------- colab 命令封装

def lock_file(session):
    """CQ1c：锁按会话分（同一台机器的内核才会抢），3 台机器的 guard、push 互不挡。不带 -s 的命令（sessions、usage）不用锁。"""
    return LOCK_FILE if session in (None, DEFAULT_SESSION) else RUN_DIR / f".colab_{session}.lock"


def _args_session(args):
    args = list(args)
    for i, x in enumerate(args[:-1]):
        if x == "-s":
            return args[i + 1]
    return None


@contextmanager
def colab_lock(wait_s=900, session=None, use=True):
    """同一台电脑上的几个本命令（比如 guard 和 push）错开调 colab，免得抢同一个内核。"""
    if not use:
        yield
        return
    RUN_DIR.mkdir(parents=True, exist_ok=True)
    LOCK = lock_file(session)
    f = open(LOCK, "a+")
    t0 = time.time()
    while True:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except OSError:
            if time.time() - t0 > wait_s:
                f.close()
                raise CQError(f"等本地锁 {LOCK} 超过 {wait_s} 秒（别的 colab_queue 命令一直占着）")
            time.sleep(1)
    try:
        yield
    finally:
        fcntl.flock(f, fcntl.LOCK_UN)
        f.close()


def _reader(stream, buf):
    for line in iter(stream.readline, ""):
        buf.append(line)


class Result:
    def __init__(self, returncode, stdout, stderr, killed=None):
        self.returncode, self.stdout, self.stderr, self.killed = returncode, stdout, stderr, killed


def colab(args, timeout=180, check=True, marker=None):
    """调一次 colab 命令，边跑边读输出。

    坑：colab CLI 出错（比如新机器第一次 exec 时连接慢、开场那句超时）以后，会卡在退出——有条 websocket
    线程不退。所以：看到 marker（结果已经拿到）5 秒后、或者报了 Traceback 又 20 秒没新输出，就直接结束它。
    """
    cmd = [COLAB] + list(args)
    env = dict(os.environ, PYTHONUNBUFFERED="1")
    sess = _args_session(args)

    def has_marker(lines):
        if marker == MARK:  # CQ1c（CQ1-2）：整行精确匹配、JSON 能解析才算
            return any(parse_mark_line(l) is not None for l in lines)
        return any(marker in l for l in lines)

    with colab_lock(session=sess, use=sess is not None):
        p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL,
                             text=True, bufsize=1, env=env)
        out, err = [], []
        readers = [threading.Thread(target=_reader, args=(s, b), daemon=True) for s, b in ((p.stdout, out), (p.stderr, err))]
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
            if p.poll() is None and not killed:  # 被信号打断（比如 guard-stop）：别留下孤儿 colab 进程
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
        msg = f"`colab {' '.join(args[:3])}` {killed}，结束了它。输出末尾：\n{tail(r.stdout + r.stderr)}"
        if check:
            raise CQError(msg)
        r.returncode = r.returncode if r.returncode not in (None, 0) else -9
    elif check and r.returncode != 0 and not got_marker:
        raise CQError(f"`colab {' '.join(args[:3])}` 退出码 {r.returncode}：\n{tail(r.stdout + r.stderr)}")
    return r


def list_sessions():
    p = colab(["sessions"], timeout=120)
    # 会话行长这样：[名字] 端点 | Hardware: L4 | Shape: ... ；“[colab] No active sessions ...”是 CLI 自己的话，不算
    names = re.findall(r"^\[([^\]]+)\]\s+\S+\s*\|\s*Hardware:", p.stdout, re.M)
    return names, p.stdout


def require_session(name):
    names, _ = list_sessions()
    if name not in names:
        raise NoSession(f"没有会话 {name}（colab sessions 里没有它）")


def usage():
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


def rexec(name, code, timeout=90, tries=3):
    """在 VM 内核里跑一段 Python，返回它最后打印的 __CQ__{json}。只用来起进程、查状态、搬目录。

    没拿到结果就重试（最多 tries 次）：所有远端小段都写成重跑也安全的（起进程前先看在不在跑，进队列前先看进没进）。
    """
    with tempfile.NamedTemporaryFile("w", suffix=".py", delete=False, encoding="utf-8") as f:
        f.write(code)
        path = f.name
    last = ""
    try:
        for k in range(tries):
            p = colab(["exec", "-s", name, "-f", path, "--timeout", str(timeout)], timeout=timeout + 60,
                      check=False, marker=MARK)
            out = p.stdout + "\n" + p.stderr
            # CQ1c（CQ1-2）：半截、混行的 __CQ__ 解析不了就当没拿到结果，照常重试，不抛 JSONDecodeError
            res = find_mark(p.stdout)
            if res is not None:
                return res
            if "appears to be lost" in out:
                raise NoSession(f"会话 {name} 不在了：\n{tail(out, 8)}")
            last = f"（第 {k + 1} 次，退出码 {p.returncode}{'，' + p.killed if p.killed else ''}）：\n{tail(out, 12)}"
            if k + 1 < tries:
                time.sleep(5 + 10 * k)
    finally:
        os.unlink(path)
    raise CQError(f"VM 上那段代码 {tries} 次都没回结果" + last)


def pyval(obj):
    """把参数变成可以直接嵌进远端代码的 Python 表达式。"""
    return f"json.loads({json.dumps(json.dumps(obj))})"


def _retry(fn, tries=3):
    for k in range(tries):
        try:
            return fn()
        except CQError:
            if k + 1 == tries:
                raise
            time.sleep(5 + 10 * k)


def upload(name, local, remote, timeout=600):
    _retry(lambda: colab(["upload", "-s", name, str(local), remote], timeout=timeout))


def download(name, remote, local, timeout=900):
    def once():
        colab(["download", "-s", name, remote, str(local)], timeout=timeout)
        if not Path(local).exists():
            raise CQError(f"下载 {remote} 以后本地没有文件")
    _retry(once)


# ---------------------------------------------------------------- 本地状态（开机时间、开机前余额）

def state_path(name):
    return RUN_DIR / f".state_{name}.json"


def load_state(name):
    # CQ1b 以前状态文件在 tmp/建模批次/，找不到新位置的就看旧位置
    for sp in (state_path(name), BATCH_ROOT / f".state_{name}.json"):
        try:
            return json.loads(sp.read_text(encoding="utf-8"))
        except Exception:
            continue
    return None


def save_state(name, st):
    RUN_DIR.mkdir(parents=True, exist_ok=True)
    state_path(name).write_text(json.dumps(st, ensure_ascii=False, indent=1), encoding="utf-8")


# ---------------------------------------------------------------- VM 上跑的小段代码

R_HEAD = "import os, json, time, subprocess, shutil\n"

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
except Exception as e:
    res['ready'] = None
    res['ready_err'] = repr(e)[:200]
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
partial = []
for i in res['out']:
    try:
        with open('/content/out/%s/done.json' % i) as f:
            if not json.load(f).get('ok'):
                partial.append(i)
    except Exception:
        partial.append(i)
res['partial'] = partial
try:
    res['gpu'] = subprocess.run(['nvidia-smi', '--query-gpu=name,memory.total', '--format=csv,noheader'],
                                capture_output=True, text=True, timeout=20).stdout.strip()
except Exception:
    res['gpu'] = None
print('__CQ__' + json.dumps(res))
'''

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
for d in ('cq', 'wheels', 'incoming', 'queue', 'running', 'out', 'failed', 'pull'):
    os.makedirs('/content/' + d, exist_ok=True)
res = {
    'gpu': gpu,
    'ready': None,
    'setup_alive': alive('/content/setup.pid', 'setup_vm.sh'),
    'worker_alive': alive('/content/worker.pid', 'queue_worker.py'),
    'created': open('/content/cq_created').read().strip() if os.path.exists('/content/cq_created') else None,
}
try:
    res['ready'] = json.load(open('/content/READY')) if os.path.exists('/content/READY') else None
except Exception as e:
    res['ready_err'] = repr(e)[:200]
print('__CQ__' + json.dumps(res))
'''

R_START_SETUP = R_HEAD + r'''
def alive(pidfile, word):
    try:
        pid = int(open(pidfile).read().strip())
        return word in open('/proc/%d/cmdline' % pid, 'rb').read().decode('utf-8', 'replace')
    except Exception:
        return False
if alive('/content/setup.pid', 'setup_vm.sh') or os.path.exists('/content/READY'):
    print('__CQ__' + json.dumps({'pid': int(open('/content/setup.pid').read()) if os.path.exists('/content/setup.pid') else None, 'started': False}))
else:
    env = dict(os.environ)
    for k in ('PYTHONPATH', 'PYTHONHOME', 'MPLBACKEND', 'PYTHONSTARTUP'):
        env.pop(k, None)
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
steps = [l for l in lines if l.startswith('=== STEP ')]
built = sorted(x for x in os.listdir('/content/wheels_built')) if os.path.isdir('/content/wheels_built') else []
try:
    ready = json.load(open('/content/READY')) if os.path.exists('/content/READY') else None
except Exception:
    ready = None
res = {
    'ready': ready,
    'alive': alive('/content/setup.pid', 'setup_vm.sh'),
    'step': steps[-1] if steps else None,
    'tail': lines[-ARGS['n']:],
    'built': built,
}
print('__CQ__' + json.dumps(res))
'''

R_START_WORKER = R_HEAD + r'''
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
    for k in ('PYTHONPATH', 'PYTHONHOME', 'MPLBACKEND', 'PYTHONSTARTUP'):
        env.pop(k, None)
    env['PYTHONUNBUFFERED'] = '1'
    log = open('/content/worker.log', 'ab')
    p = subprocess.Popen(['/content/tv/bin/python', '-u', '/content/cq/queue_worker.py'], stdout=log,
                         stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, cwd='/content', env=env,
                         start_new_session=True)
    open('/content/worker.pid', 'w').write(str(p.pid))
    print('__CQ__' + json.dumps({'started': True, 'pid': p.pid}))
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

R_ENQUEUE = R_HEAD + r'''
import tarfile, re
A = ARGS
jid = A['id']   # CQ1c：这里是 VM 上的目录名 <id>--<批次哈希>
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
    # CQ1c（CQ1-6）：上一次其实已经进了队列（输出卡住被杀、rexec 重试）：认 push_token，不报“已经在 queue 里”
    for st in ('queue', 'running', 'out', 'failed'):
        d = '/content/%s/%s' % (st, jid)
        if os.path.exists(d):
            if token and token_of(d) == token:
                res['ok'] = True
                res['note'] = '上一次其实已经进了 %s（重试认出来了）' % st
                raise StopIteration
            raise RuntimeError('已经在 %s 里' % st)
    if not os.path.exists(tarp):
        raise RuntimeError('没有 %s（没传上来）' % tarp)
    if os.path.exists(inc):
        shutil.rmtree(inc)
    os.makedirs(inc)
    with tarfile.open(tarp) as tf:
        for m in tf.getmembers():
            if not m.isfile() or '/' in m.name or m.name.startswith('.') or m.name in ('', '..'):
                raise RuntimeError('包里有不该有的东西：%r' % m.name)
            with tf.extractfile(m) as src, open(os.path.join(inc, m.name), 'wb') as dst:
                shutil.copyfileobj(src, dst)
    names = set(os.listdir(inc))
    need = set(A['files'])
    if not need <= names:
        raise RuntimeError('缺文件：%s' % sorted(need - names))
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
    if os.path.isdir(inc):  # 半截解开的目录清掉；tar 留着，重试还要用
        shutil.rmtree(inc, ignore_errors=True)
if res.get('ok') and os.path.exists(tarp):
    os.remove(tarp)  # CQ1c（CQ1-6）：确认进了队列才删 tar
res['queued'] = len(os.listdir('/content/queue'))
print('__CQ__' + json.dumps(res))
'''

R_KILL_WORKER = R_HEAD + r'''
import signal
# CQ1c（CQ1-3）：工人主线程卡死（C++/CUDA 里挂住、下载模型挂住）时 worker.stop 没用，只能杀。
# 工人是 start_new_session 起的，进程组号就是 pid，整组一起杀。running/ 里那件下次拉起时放回队列（第 2 次再卡就判失败）。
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

R_UNSTOP = R_HEAD + r'''
existed = os.path.exists('/content/worker.stop')
if existed:
    os.remove('/content/worker.stop')
print('__CQ__' + json.dumps({'ok': True, 'removed': existed}))
'''

R_CLEAN_WHEELS = R_HEAD + r'''
# CQ1c（CQ1-10）：传轮子缓存前先清掉远端旧的 .whl 和 manifest，免得通配符匹配到两个版本
os.makedirs('/content/wheels', exist_ok=True)
gone = []
for n in os.listdir('/content/wheels'):
    if n.endswith('.whl') or n == 'manifest.txt':
        os.remove('/content/wheels/' + n)
        gone.append(n)
print('__CQ__' + json.dumps({'removed': gone}))
'''

R_PACK = R_HEAD + r'''
import tarfile
A = ARGS
src = '/content/%s/%s' % (A['state'], A['id'])
dst = '/content/pull/%s__%s.tar' % (A['state'], A['id'])
os.makedirs('/content/pull', exist_ok=True)
skip = set(A.get('skip', []))
files = []
with tarfile.open(dst, 'w') as tf:
    for n in sorted(os.listdir(src)):
        p = os.path.join(src, n)
        if os.path.isfile(p) and n not in skip:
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


def code(snippet, args=None):
    return "import json\nARGS = " + pyval(args or {}) + "\n" + snippet


# ---------------------------------------------------------------- 子命令：up

def cmd_up(a):
    name = a.session
    want = a.gpu  # 不加 --gpu 就是 L4（argparse 默认值），跟 CQ1 一样
    names, out = list_sessions()
    created = None
    if name not in names:
        n_max = getattr(a, "max_machines", 1)
        if len(names) >= n_max:
            raise CQError(f"已经有别的机器开着：{names}（共 {len(names)} 台，上限 --max-machines {n_max}）。先 down 掉一台，或加大 --max-machines，或用 -s 指它的名字。")
        u0 = usage()
        t0 = time.time()
        print(f"[{now_str()}] 没有会话 {name}，开一台 {want}（开机前余额 {u0['balance']}）……", flush=True)
        # CQ1c（CQ1-3）：先记下开机时间再 colab new。new 本地等超时报错、云端其实开出来了，guard 也知道开机时间
        st0 = {"session": name, "created": t0, "created_str": now_str(t0), "gpu_want": want,
               "balance_before": u0["balance"]}
        save_state(name, st0)
        colab(["new", "-s", name, "--gpu", want], timeout=900, marker="Session READY")
        created = t0
        st0["vm_ready_s"] = round(time.time() - t0, 1)
        save_state(name, st0)
        print(f"[{now_str()}] 机器到手，用了 {time.time() - t0:.0f} 秒", flush=True)
    else:
        st = load_state(name)
        created = st["created"] if st else None
        print(f"[{now_str()}] 会话 {name} 已经开着", flush=True)

    probe = rexec(name, code(R_PROBE, {"created": created}), timeout=120)
    gpu = probe.get("gpu") or ""
    print(f"  显卡：{gpu}", flush=True)
    if want not in gpu:
        if created and name not in names:
            colab(["stop", "-s", name], timeout=300)
            raise CQError(f"分到的不是 {want}（{gpu}），已经关掉。")
        raise CQError(f"这台机器的显卡不是 {want}（{gpu}）。要用它就加 --gpu 写对型号，否则先 down。")

    ready = probe.get("ready")
    if not ready:
        if probe.get("setup_alive"):
            print("  装环境已经在后台跑，接着等", flush=True)
        else:
            upload(name, VM_DIR / "setup_vm.sh", "/content/cq/setup_vm.sh")
            whls = sorted(WHEELS.glob("*.whl"))
            if whls and (WHEELS / "manifest.txt").exists():
                print(f"  本地有轮子缓存 {len(whls)} 个，传上去：{', '.join(w.name for w in whls)}", flush=True)
                gone = rexec(name, code(R_CLEAN_WHEELS), timeout=60).get("removed") or []
                if gone:
                    print(f"  先清掉了 VM 上的旧轮子：{', '.join(gone)}", flush=True)
                for w in whls + [WHEELS / "manifest.txt"]:
                    upload(name, w, "/content/wheels/" + w.name)
            r = rexec(name, code(R_START_SETUP), timeout=60)
            print(f"[{now_str()}] 装环境放后台跑了（pid {r['pid']}），日志 /content/setup.log", flush=True)
        ready = wait_setup(name, a.setup_timeout_min)
        fetch_after_setup(name, ready)
    else:
        print(f"  环境早就装好了（{ready.get('seconds', 0) / 60:.1f} 分钟，轮子缓存：{'用了' if ready.get('wheel_cache_used') else '没用'}）", flush=True)

    ensure_worker(name, a.load_timeout_min)
    print(f"[{now_str()}] up 完成", flush=True)
    return 0


def wait_setup(name, timeout_min):
    t0 = time.time()
    last_step = None
    fails = 0
    while True:
        try:
            r = rexec(name, code(R_SETUP_POLL, {"n": 40}), timeout=60)
            fails = 0
        except CQError as e:
            fails += 1
            print(f"  [{now_str()}] 查装环境进度没成功（第 {fails} 次，机器满载时常见）：{str(e).splitlines()[0]}", flush=True)
            if fails >= 6:
                raise CQError("连续 6 次查不到装环境进度，停下。")
            time.sleep(30)
            continue
        if r.get("ready"):
            rd = r["ready"]
            print(f"[{now_str()}] 环境装好了：脚本用时 {rd['seconds'] / 60:.1f} 分钟，轮子缓存{'用了' if rd.get('wheel_cache_used') else '没用'}，"
                  f"TRELLIS {rd.get('trellis_commit', '')[:8]}，flash-attn {'有' if rd.get('flash_attn') else '没有（用 xformers）'}", flush=True)
            return rd
        if r.get("step") != last_step:
            last_step = r.get("step")
            if last_step:
                parts = last_step.split()
                print(f"  [{now_str()}] 装到：{parts[2] if len(parts) > 2 else last_step}", flush=True)
        if not r.get("alive"):
            LOGS.mkdir(parents=True, exist_ok=True)
            lp = LOGS / f"setup_failed_{time.strftime('%m%d_%H%M')}.log"
            try:
                download(name, "/content/setup.log", lp)
                print(f"  完整日志拉回来了：{lp}", flush=True)
            except CQError:
                pass
            raise CQError("装环境的进程退出了，但没写 /content/READY。日志末尾：\n" + "\n".join(r.get("tail") or []))
        if time.time() - t0 > timeout_min * 60:
            raise CQError(f"装环境超过 {timeout_min} 分钟还没完。日志末尾：\n" + "\n".join(r.get("tail") or []))
        time.sleep(30)


def fetch_after_setup(name, ready):
    """装好以后：拉 setup.log；第一次编出来的轮子拉回本地缓存。"""
    LOGS.mkdir(parents=True, exist_ok=True)
    try:
        lp = LOGS / f"setup_{time.strftime('%m%d_%H%M')}.log"
        download(name, "/content/setup.log", lp)
        print(f"  装环境日志：{lp}", flush=True)
    except CQError as e:
        print(f"  拉 setup.log 没成功：{e}", flush=True)
    if ready.get("wheel_cache_used"):
        return
    r = rexec(name, code(R_SETUP_POLL, {"n": 1}), timeout=60)
    built = [b for b in r.get("built", []) if b.endswith(".whl") or b == "manifest.txt"]
    if not any(b.endswith(".whl") for b in built):
        print("  VM 上没找到编好的轮子（/content/wheels_built/ 是空的），这次不缓存", flush=True)
        return
    WHEELS.mkdir(parents=True, exist_ok=True)
    tmpd = Path(tempfile.mkdtemp(prefix="cq_whl_"))
    try:
        for b in built:
            download(name, "/content/wheels_built/" + b, tmpd / b)
        for old in WHEELS.iterdir():
            if old.is_file():
                old.unlink()
        for b in built:
            shutil.move(str(tmpd / b), str(WHEELS / b))
        print(f"  编好的轮子拉回本地缓存了：{WHEELS}（{', '.join(built)}），下次 up 优先装它们", flush=True)
    finally:
        shutil.rmtree(tmpd, ignore_errors=True)


def ensure_worker(name, load_timeout_min=25, quiet=False):
    """工人没在跑就拉起来，等到模型加载完（心跳变 idle/running）。"""
    st = rexec(name, code(R_LIST), timeout=60)
    if st.get("worker_alive") and st.get("hb") and st["hb"].get("state") in ("idle", "running", "loading"):
        if not quiet:
            hb = st["hb"]
            print(f"  工人在跑（pid {st['worker_pid']}，{hb.get('state')}，心跳 {fmt_age(st.get('hb_age'))}）", flush=True)
        if st["hb"].get("state") != "loading":
            return st["worker_pid"]
    else:
        wf = VM_DIR / "queue_worker.py"
        if not wf.exists():
            raise CQError(f"本地没有工人脚本 {wf}")
        upload(name, wf, "/content/cq/queue_worker.py")
        r = rexec(name, code(R_START_WORKER), timeout=60)
        print(f"[{now_str()}] 工人{'拉起来了' if r.get('started') else '本来就在'}（pid {r['pid']}），等它加载模型……", flush=True)
    t0 = time.time()
    last = None
    while True:
        time.sleep(15)
        try:
            st = rexec(name, code(R_LIST), timeout=60)
        except CQError as e:
            print(f"  查心跳没成功：{str(e).splitlines()[0]}", flush=True)
            continue
        hb = st.get("hb") or {}
        s = hb.get("state")
        if s != last:
            last = s
            print(f"  [{now_str()}] 工人状态：{s}", flush=True)
        if st.get("worker_alive") and s in ("idle", "running"):
            print(f"[{now_str()}] 工人就绪（pid {st['worker_pid']}，加载模型 {hb.get('load_s', 0):.0f} 秒）", flush=True)
            return st["worker_pid"]
        if not st.get("worker_alive") and time.time() - t0 > 20:
            lg = rexec(name, code(R_WORKER_LOG, {"n": 40}), timeout=60)
            raise CQError("工人进程没了。/content/worker.log 末尾：\n" + "\n".join(lg.get("tail") or []))
        if time.time() - t0 > load_timeout_min * 60:
            lg = rexec(name, code(R_WORKER_LOG, {"n": 30}), timeout=60)
            raise CQError(f"工人 {load_timeout_min} 分钟还没加载完。日志末尾：\n" + "\n".join(lg.get("tail") or []))


def cmd_restart_worker(a):
    """改了 queue_worker.py 以后用：让旧工人做完手上这件就退出，再按新脚本拉起来。不杀进程。"""
    name = a.session
    require_session(name)
    st = rexec(name, code(R_LIST), timeout=60)
    if st.get("worker_alive"):
        rexec(name, code(R_STOP_WORKER), timeout=60)
        print(f"[{now_str()}] 已请工人 pid {st['worker_pid']} 做完手上这件就退出，等它……", flush=True)
        t0 = time.time()
        while True:
            time.sleep(10)
            st = rexec(name, code(R_LIST), timeout=60)
            if not st.get("worker_alive"):
                break
            if time.time() - t0 > a.wait_min * 60:
                # CQ1c（CQ1-8）：撤回 worker.stop，免得旧工人过一会儿做完这件就自己退出、队列没人做
                try:
                    rexec(name, code(R_UNSTOP), timeout=60)
                    note = "已经撤回 worker.stop，旧工人接着做队列"
                except (CQError, NoSession) as e:
                    note = f"撤回 worker.stop 没成功（{str(e).splitlines()[0]}），旧工人做完这件可能会退出，记得跑 up"
                raise CQError(f"等了 {a.wait_min} 分钟旧工人还没退出（可能卡在一件里），没动它；{note}。")
    ensure_worker(name, a.load_timeout_min)
    return 0


# ---------------------------------------------------------------- 子命令：push

def read_job(d):
    """检查一件的 job.json 和图，返回 (job, 错误列表)。"""
    errs = []
    jp = d / "job.json"
    if not jp.exists():
        return None, ["没有 job.json"]
    try:
        job = json.loads(jp.read_text(encoding="utf-8"))
    except Exception as e:
        return None, [f"job.json 读不了：{e}"]
    jid = job.get("id")
    if not isinstance(jid, str) or not ID_RE.match(jid):
        errs.append(f"id 不合规（只许小写字母、数字、下划线）：{jid!r}")
    elif jid != d.name:
        errs.append(f"id {jid} 和目录名 {d.name} 不一样")
    imgs = job.get("images")
    if not isinstance(imgs, list) or not 1 <= len(imgs) <= 4:
        errs.append("images 要 1～4 张")
        imgs = []
    for n in imgs:
        if not isinstance(n, str) or not IMG_RE.match(n):
            errs.append(f"图名不合规：{n!r}")
        elif not (d / n).is_file():
            errs.append(f"图不在：{n}")
    seeds = job.get("seeds", [1, 2, 3])
    if not isinstance(seeds, list) or not seeds or not all(isinstance(s, int) and not isinstance(s, bool) for s in seeds):
        errs.append(f"seeds 要是整数列表：{seeds!r}")
    params = job.get("params", {})
    if not isinstance(params, dict):
        errs.append("params 要是对象")
    else:
        bad = set(params) - PARAM_KEYS
        if bad:
            errs.append(f"params 里有不认识的键：{sorted(bad)}（只认 {sorted(PARAM_KEYS)}）")
    return job, errs


def disp(st, key):
    """VM 上的目录名显示成 “id［批次］”。"""
    b = (st.get("batches") or {}).get(key)
    return f"{key_id(key)}［{b}］" if b else key


def cmd_push(a):
    import uuid
    name = a.session
    batch = Path(a.batch).resolve()
    jobs_dir = batch / "jobs"
    if not jobs_dir.is_dir():
        raise CQError(f"{jobs_dir} 不存在")
    require_session(name)
    st = rexec(name, code(R_LIST), timeout=60)
    where = {}
    for k in ("queue", "running", "out", "failed"):
        for i in st.get(k, []):
            where[i] = k
    vm_batches = st.get("batches") or {}
    if not st.get("worker_alive"):
        print("  注意：工人现在没在跑，件会排着等；先跑 up 把它拉起来。", flush=True)
    pushed, skipped, bad = [], [], []
    for d in sorted(p for p in jobs_dir.iterdir() if p.is_dir()):
        job, errs = read_job(d)
        if errs:
            bad.append(d.name)
            print(f"  ✗ {d.name}：" + "；".join(errs), flush=True)
            continue
        jid = job["id"]
        key = batch_key(jid, batch.name)  # CQ1c（CQ1-4）：VM 上按批次隔离
        others = sorted({vm_batches.get(k2) or "?" for k2 in where if key_id(k2) == jid and k2 != key})
        note = f"（机器上另有批次 {'、'.join(others)} 的同名件，不相干）" if others else ""
        if key in where:
            vb = vm_batches.get(key)
            if vb != batch.name:
                bad.append(jid)
                print(f"  ✗ {jid}：机器上 {where[key]}/{key} 记的批次是 {vb!r}，不是 {batch.name!r}，不跳过也不推，查一下", flush=True)
                continue
            skipped.append(jid)
            print(f"  - {jid}：这个批次的这件已经在 {where[key]}，跳过{note}", flush=True)
            continue
        files = ["job.json"] + list(job["images"])
        tmpd = Path(tempfile.mkdtemp(prefix="cq_push_"))
        try:
            tp = tmpd / f"{key}.tar"
            with tarfile.open(tp, "w") as tf:
                for n in files:
                    tf.add(str(d / n), arcname=n)
            upload(name, tp, f"/content/incoming/{key}.tar")
        finally:
            shutil.rmtree(tmpd, ignore_errors=True)
        r = rexec(name, code(R_ENQUEUE, {"id": key, "files": files, "batch": batch.name, "token": uuid.uuid4().hex}),
                  timeout=60)
        if r.get("ok"):
            pushed.append(jid)
            mode = "多图" if len(job["images"]) > 1 else "单图"
            print(f"  + {jid}：进队列了（{mode} {len(job['images'])} 张，种子 {job.get('seeds', [1, 2, 3])}），队列里现在 {r['queued']} 件"
                  + (f"；{r['note']}" if r.get("note") else "") + note, flush=True)
        else:
            bad.append(jid)
            print(f"  ✗ {jid}：进队列失败：{r.get('error')}", flush=True)
    print(f"推完：进队列 {len(pushed)} 件，跳过 {len(skipped)} 件，有问题 {len(bad)} 件", flush=True)
    return 1 if bad else 0


# ---------------------------------------------------------------- 子命令：status

def cmd_status(a):
    name = a.session
    require_session(name)
    st = rexec(name, code(R_LIST), timeout=90)
    u = usage()
    local = load_state(name)
    created = (local or {}).get("created") or st.get("created")
    hb = st.get("hb") or {}
    up_h = (time.time() - created) / 3600 if created else None
    print(f"会话 {name}：开着" + (f"，开机 {up_h:.2f} 小时（{now_str(created)} 起）" if up_h is not None else "，开机时间不知道（不是 up 开的）"))
    print(f"显卡：{st.get('gpu') or '查不到'}")
    if st.get("ready"):
        rd = st["ready"]
        print(f"环境：装好了（装环境 {rd.get('seconds', 0) / 60:.1f} 分钟，轮子缓存{'用了' if rd.get('wheel_cache_used') else '没用'}）")
    else:
        print("环境：还没装好")
    if st.get("worker_alive"):
        cur = hb.get("current")
        doing = f"在做 {disp(st, cur)}（种子 {hb.get('seed')}）" if cur else "空闲"
        if not cur and hb.get("idle_since"):
            doing += f" {max(0, (hb.get('ts', 0) - hb['idle_since'])) / 60:.0f} 分钟"
        gpu = ""
        if hb.get("gpu_total_mb"):
            gpu = f"，显存 {hb.get('gpu_used_mb', 0) / 1024:.1f}/{hb['gpu_total_mb'] / 1024:.1f} GB"
        print(f"工人：在跑（pid {st['worker_pid']}，{hb.get('state')}，{doing}{gpu}），本次做完 {hb.get('jobs_done', 0)} 件、失败 {hb.get('jobs_failed', 0)} 件")
    else:
        print(f"工人：没在跑（上次心跳状态 {hb.get('state')}，{hb.get('last_error') or ''}）——跑 up 拉起来")
    for k, label in (("queue", "排队"), ("running", "在跑"), ("out", "做完"), ("failed", "失败")):
        ids = st.get(k, [])
        if ids:
            extra = ""
            if k == "out" and st.get("partial"):
                extra = f"（有种子失败：{', '.join(disp(st, x) for x in st['partial'])}）"
            print(f"  {label} {len(ids)}：{', '.join(disp(st, x) for x in ids)}{extra}")
    if st.get("incoming"):
        print(f"  传了一半的（incoming，不会被做）：{', '.join(st['incoming'])}")
    bal = u.get("balance")
    rate = u.get("rate")
    print(f"余额 {bal} 单位，每小时用量 {rate}")
    print(f"排队 {len(st.get('queue', []))}｜在跑 {len(st.get('running', []))}｜做完 {len(st.get('out', []))}｜失败 {len(st.get('failed', []))}"
          f"｜心跳 {fmt_age(st.get('hb_age'))}｜余额 {bal}（每小时 {rate}）")
    return 0


# ---------------------------------------------------------------- 子命令：pull 和 sheet

def safe_extract(tar_path, dest):
    dest.mkdir(parents=True, exist_ok=True)
    with tarfile.open(tar_path) as tf:
        for m in tf.getmembers():
            if not m.isfile() or "/" in m.name or "\\" in m.name or m.name.startswith(".") or not m.name:
                raise CQError(f"拉回来的包里有不该有的东西：{m.name!r}")
            with tf.extractfile(m) as src, open(dest / m.name, "wb") as dst:
                shutil.copyfileobj(src, dst)


def pull_one(name, state, jid, dest, skip, expect_batch=None):
    r = rexec(name, code(R_PACK, {"state": state, "id": jid, "skip": skip}), timeout=120)
    tmpd = Path(tempfile.mkdtemp(prefix="cq_pull_"))
    try:
        tp = tmpd / "x.tar"
        download(name, r["tar"], tp)
        part = dest.parent / (dest.name + ".partial")
        if part.exists():
            shutil.rmtree(part)
        safe_extract(tp, part)
        if expect_batch is not None:
            # CQ1c（CQ1-4）：拉回来的 done.json / fail.json 记的批次要对得上，对不上就扔掉，不进这个批次
            got = None
            for fn in ("done.json", "fail.json"):
                try:
                    got = json.loads((part / fn).read_text(encoding="utf-8")).get("batch")
                    break
                except Exception:
                    continue
            if got != expect_batch:
                shutil.rmtree(part, ignore_errors=True)
                raise CQError(f"机器上 {state}/{jid} 记的批次是 {got!r}，不是 {expect_batch!r}，没拉进来")
        if dest.exists():
            shutil.rmtree(dest)
        part.rename(dest)
    finally:
        shutil.rmtree(tmpd, ignore_errors=True)
        try:
            rexec(name, code(R_RM, {"path": r["tar"]}), timeout=60)
        except CQError:
            pass
    return r


def _local_batch(dest, fn):
    try:
        return json.loads((dest / fn).read_text(encoding="utf-8")).get("batch")
    except Exception:
        return None


def cmd_pull(a):
    name = a.session
    batch = Path(a.batch).resolve()
    jobs_dir = batch / "jobs"
    if not jobs_dir.is_dir():
        raise CQError(f"{jobs_dir} 不存在")
    require_session(name)
    st = rexec(name, code(R_LIST), timeout=60)
    n_new = 0
    waiting = 0
    bad = 0
    for d in sorted(p for p in jobs_dir.iterdir() if p.is_dir()):
        job, errs = read_job(d)
        jid = (job or {}).get("id") or d.name
        key = batch_key(jid, batch.name)  # CQ1c（CQ1-4）：只认这个批次推上去的那件
        imgs = list((job or {}).get("images") or [])
        try:
            if key in st.get("out", []):
                dest = batch / "out" / jid
                if (dest / "done.json").exists():
                    lb = _local_batch(dest, "done.json")
                    if lb == batch.name:
                        print(f"  - {jid}：拉过了，跳过")
                        continue
                    print(f"  ! {jid}：本地 out/{jid}/done.json 记的批次是 {lb!r}，不是这个批次，重新拉")
                r = pull_one(name, "out", key, dest, imgs, expect_batch=batch.name)
                done = json.loads((dest / "done.json").read_text(encoding="utf-8"))
                segs = []
                for s_ in done.get("seeds", []):
                    if s_.get("ok"):
                        segs.append(f"种子{s_['seed']} {s_.get('total_s', 0) / 60:.1f} 分钟 {s_.get('faces')} 面")
                    else:
                        segs.append(f"种子{s_['seed']} 失败")
                print(f"  + {jid}：拉回 {len(r['files'])} 个文件（{r['bytes'] / 1e6:.1f} MB）→ {dest}；" + "，".join(segs))
                n_new += 1
            elif key in st.get("failed", []):
                dest = batch / "failed" / jid
                if (dest / "log.txt").exists() and _local_batch(dest, "fail.json") in (batch.name, None):
                    print(f"  - {jid}：失败件的日志拉过了，跳过")
                    continue
                pull_one(name, "failed", key, dest, imgs, expect_batch=batch.name)
                err = ""
                try:
                    err = json.loads((dest / "fail.json").read_text(encoding="utf-8")).get("error", "")
                except Exception:
                    pass
                print(f"  ✗ {jid}：失败了，日志拉回 {dest}/log.txt；{err}")
            elif key in st.get("queue", []) or key in st.get("running", []):
                waiting += 1
                print(f"  … {jid}：还没做完（{'在跑' if key in st.get('running', []) else '排队'}）")
            else:
                others = [k2 for k in ("queue", "running", "out", "failed") for k2 in st.get(k, []) if key_id(k2) == jid]
                extra = f"（机器上有别的批次的同名件：{', '.join(disp(st, x) for x in others)}，不拉）" if others else ""
                print(f"  ? {jid}：机器上没有这个批次的这件（还没 push？）{extra}")
        except CQError as e:
            bad += 1
            print(f"  ✗ {jid}：{e}")
    if n_new:
        try:
            make_sheet(batch)
        except Exception as e:
            print(f"  拼总表没成功：{e}")
    print(f"拉完：新拉回 {n_new} 件，还没做完 {waiting} 件" + (f"，出错 {bad} 件" if bad else ""))
    return 1 if bad else 0


def make_sheet(batch):
    """把每件每个种子的 1024×256 预览竖着拼成 <批次>/sheet.png，左边写种子号。"""
    from PIL import Image, ImageDraw, ImageFont
    rows = []
    out_dir = batch / "out"
    jobs = sorted(p for p in out_dir.iterdir() if p.is_dir() and not p.name.endswith(".partial")) if out_dir.is_dir() else []
    for jd in jobs:
        try:
            done = json.loads((jd / "done.json").read_text(encoding="utf-8"))
        except Exception:
            continue
        for s in done.get("seeds", []):
            pv = jd / f"seed{s['seed']}_preview.png"
            rows.append((jd.name, s["seed"], pv if (s.get("ok") and pv.exists()) else None))
    if not rows:
        return None
    font = None
    for fp in ("/System/Library/Fonts/PingFang.ttc", "/System/Library/Fonts/STHeiti Medium.ttc",
               "/System/Library/Fonts/Hiragino Sans GB.ttc", "/Library/Fonts/Arial Unicode.ttf"):
        if os.path.exists(fp):
            try:
                font = ImageFont.truetype(fp, 30)
                small = ImageFont.truetype(fp, 18)
                break
            except Exception:
                font = None
    if font is None:
        font = small = ImageFont.load_default()
    multi = len({r[0] for r in rows}) > 1
    label_w = 260 if multi else 150
    W, H = 1024, 256
    sheet = Image.new("RGB", (label_w + W, H * len(rows)), (255, 255, 255))
    dr = ImageDraw.Draw(sheet)
    for i, (jid, seed, pv) in enumerate(rows):
        y = i * H
        if multi:
            dr.text((12, y + H // 2 - 34), jid, fill=(60, 60, 60), font=small)
        dr.text((12, y + H // 2 - 16), f"种子 {seed}", fill=(20, 20, 20), font=font)
        if pv:
            im = Image.open(pv).convert("RGB")
            if im.size != (W, H):
                im = im.resize((W, H))
            sheet.paste(im, (label_w, y))
        else:
            dr.text((label_w + 20, y + H // 2 - 16), "这个种子失败了", fill=(200, 40, 40), font=font)
        if i:
            dr.line([(0, y), (label_w + W, y)], fill=(210, 210, 210), width=2)
    path = batch / "sheet.png"
    sheet.save(path)
    print(f"  总表：{path}（{len(rows)} 行）")
    return path


def cmd_sheet(a):
    p = make_sheet(Path(a.batch).resolve())
    if not p:
        raise CQError("out/ 里还没有做完的件")
    return 0


# ---------------------------------------------------------------- 子命令：down

def _safe_usage():
    try:
        return usage()
    except Exception as e:  # CQ1c（CQ1-1）：查余额出错不许挡住关机
        return {"balance": None, "rate": None, "assignments": None, "error": str(e).splitlines()[0] if str(e) else repr(e)}


def stop_session(name, tries=3):
    """CQ1c（CQ1-1）：colab stop 带重试；每次 stop 以后用 colab sessions 核对会话真没了才算关机成功。
    返回 True 表示确认关掉了；全失败抛 CQError（guard 接着下一轮再关）。"""
    last = ""
    for k in range(tries):
        try:
            colab(["stop", "-s", name], timeout=300)
        except CQError as e:
            last = f"第 {k + 1} 次 colab stop 出错：{str(e).splitlines()[0]}"
        try:
            names, _ = list_sessions()
            if name not in names:
                return True
            last = f"第 {k + 1} 次 colab stop 以后 colab sessions 里还有 {name}"
        except CQError as e:
            last += f"；核对会话也出错：{str(e).splitlines()[0]}"
        if k + 1 < tries:
            time.sleep(5 + 10 * k)
    raise CQError(f"关机 {tries} 次都没确认成功（{last}）")


def cmd_down(a):
    name = a.session
    # CQ1c（CQ1-1）：查会话出错（网络抖、超时）不挡关机，照样去 stop；只有确认没有这个会话才报“没有会话”
    try:
        require_session(name)
    except CQError as e:
        print(f"  查会话出错（{str(e).splitlines()[0]}），照样去关机", flush=True)
    try:
        st = rexec(name, code(R_LIST), timeout=60, tries=1)
        if st.get("queue") or st.get("running"):
            print(f"  注意：关机时还有排队 {len(st.get('queue', []))} 件、在跑 {len(st.get('running', []))} 件，这些会丢掉", flush=True)
    except Exception:
        pass
    local = load_state(name) or {}
    u_before = _safe_usage()
    stop_session(name)
    t = time.time()
    print(f"[{now_str()}] 关机成功（{name}）：colab sessions 里已经没有它", flush=True)
    time.sleep(5)
    u = _safe_usage()
    created = local.get("created")
    dur = f"{(t - created) / 3600:.2f} 小时" if created else "不知道（不是 up 开的）"
    b0 = local.get("balance_before")
    used = f"{b0 - u['balance']:.2f}" if (b0 is not None and u.get("balance") is not None) else "算不出"
    print(f"[{now_str()}] 关机了（{name}）：这次开了 {dur}；开机前余额 {b0}，现在 {u.get('balance')}，用掉 {used} 单位"
          f"（关机前那一刻余额 {u_before.get('balance')}；余额可能晚几分钟才扣完）")
    if local:
        try:
            local.update({"stopped": t, "stopped_str": now_str(t), "balance_after": u.get("balance")})
            hist = RUN_DIR / ".history"
            hist.mkdir(parents=True, exist_ok=True)
            (hist / f"state_{name}_{time.strftime('%m%d_%H%M%S', time.localtime(created or t))}.json").write_text(
                json.dumps(local, ensure_ascii=False, indent=1), encoding="utf-8")
            for sp in (state_path(name), BATCH_ROOT / f".state_{name}.json"):
                if sp.exists():
                    sp.unlink()
        except Exception as e:
            print(f"  存开机记录没成功（机器已经关了）：{e}")
    return 0


# ---------------------------------------------------------------- 子命令：guard / guard-start / guard-stop

_GLOG = {"path": GUARD_LOG}


def glog(msg):
    RUN_DIR.mkdir(parents=True, exist_ok=True)
    with open(_GLOG["path"], "a", encoding="utf-8") as f:
        f.write(f"{now_str()} {msg}\n")


def pid_alive(pid, session=None):
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    try:
        cmd = subprocess.run(["ps", "-p", str(pid), "-o", "command="], capture_output=True, text=True).stdout
    except Exception:
        return True
    return "colab_queue.py" in cmd and "guard" in cmd


def _read_pid(path):
    try:
        return int(path.read_text().strip())
    except (OSError, ValueError):
        return None


def judge_worker(st, job_timeout_s, load_timeout_s):
    """CQ1c（CQ1-3）：按心跳里主线程的进度判工人是不是卡死了（心跳线程照常写不代表主线程活着）。
    返回卡死原因（字符串）或 None。时间都用 VM 自己的钟（心跳 ts 和 job_started/loading_started 同一台机器写的）。"""
    hb = st.get("hb") or {}
    if not st.get("worker_alive") or not hb.get("ts"):
        return None
    now_vm = hb["ts"] + (st.get("hb_age") or 0)
    s = hb.get("state")
    if s == "running" and hb.get("job_started"):
        age = now_vm - hb["job_started"]
        if age > job_timeout_s:
            return f"一件（{hb.get('current')}，种子 {hb.get('seed')}）做了 {age / 60:.0f} 分钟，超过单件上限 {job_timeout_s / 60:.0f} 分钟"
    if s == "loading" and hb.get("loading_started"):
        age = now_vm - hb["loading_started"]
        if age > load_timeout_s:
            return f"加载模型 {age / 60:.0f} 分钟还没完，超过上限 {load_timeout_s / 60:.0f} 分钟"
    if s == "idle" and hb.get("main_ts"):
        age = now_vm - hb["main_ts"]
        if age > 15 * 60:
            return f"工人空闲着，但主循环 {age / 60:.0f} 分钟没动"
    return None


def cmd_guard(a):
    name = a.session
    idle_lim = a.idle_min * 60
    max_s = a.max_hours * 3600
    interval = a.interval_sec
    job_to = a.job_timeout_min * 60
    load_to = a.worker_load_timeout_min * 60
    pidf = guard_pid_path(name)
    _GLOG["path"] = guard_log_path(name)
    stop = {"flag": False}

    def on_term(signum, frame):
        stop["flag"] = True
        glog(f"guard 收到信号 {signum}，退出（机器不关）")
        try:
            if pidf.exists() and pidf.read_text().strip() == str(os.getpid()):
                pidf.unlink()
        except Exception:
            pass
        sys.exit(0)

    RUN_DIR.mkdir(parents=True, exist_ok=True)
    old = _read_pid(pidf)
    if old and old != os.getpid() and pid_alive(old):
        # CQ1c（CQ1-9）：同一个会话已经有 guard 在看，不覆写它的 pid 文件（否则旧的变成停不掉的孤儿）
        print(f"会话 {name} 的 guard 已经在跑（pid {old}），不再起第二个", file=sys.stderr)
        return 1
    signal.signal(signal.SIGTERM, on_term)
    signal.signal(signal.SIGINT, on_term)
    pidf.write_text(str(os.getpid()))
    glog(f"guard 开始（pid {os.getpid()}，会话 {name}，空闲 {a.idle_min:g} 分钟或开机 {a.max_hours:g} 小时就关机，"
         f"单件超过 {a.job_timeout_min:g} 分钟、加载模型超过 {a.worker_load_timeout_min:g} 分钟算卡死，每 {interval} 秒看一次）")
    my_idle_since = None
    last_hb_ts = None
    restarts = 0
    first_seen = time.time()  # CQ1c（CQ1-3）：拿不到开机时间就从 guard 第一次看到这台机器算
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
                    glog(f"查会话没成功：{str(e).splitlines()[0]}")
                    names = None
                if names is not None and name not in names:
                    if down_fails:
                        glog(f"关机成功（会话 {name} 已经不在 colab sessions 里），guard 退出")
                        return 0
                    glog(f"会话 {name} 不在了（被关掉或被回收），guard 退出")
                    return 2
                local = load_state(name) or {}
                st = None
                try:
                    st = rexec(name, code(R_LIST), timeout=90)
                except (CQError, NoSession) as e:
                    glog(f"查心跳没成功：{str(e).splitlines()[0]}")
                if st is not None and st.get("boot_id") and st["boot_id"] != boot_id:
                    if boot_id is not None:
                        # CQ1c（CQ1-9）：换了一台新机器（同名会话），计数和空闲都重新算
                        glog(f"会话 {name} 换了一台新机器（boot_id 变了），重启计数清零、空闲和开机时间重新算")
                        restarts = 0
                        my_idle_since = None
                        last_hb_ts = None
                        first_seen = t
                    boot_id = st["boot_id"]
                created = local.get("created") or (st or {}).get("created") or first_seen
                up_s = t - created
                if st is not None:
                    q, r = len(st.get("queue", [])), len(st.get("running", []))
                    hb = st.get("hb") or {}
                    hb_age = st.get("hb_age")
                    if hb_age is not None:
                        last_hb_ts = t - hb_age
                    stale = hb_age is None or hb_age > 15 * 60
                    stuck = judge_worker(st, job_to, load_to)
                    if stuck:
                        if restarts < 3:
                            restarts += 1
                            glog(f"工人卡死：{stuck}。第 {restarts} 次杀掉重启（那件放回队列，再卡一次就判失败）")
                            try:
                                kr = rexec(name, code(R_KILL_WORKER), timeout=60)
                                glog(f"杀工人：{json.dumps(kr, ensure_ascii=False)}")
                                ensure_worker(name, quiet=True)
                                glog("工人重新拉起来了")
                                stuck = None
                            except (CQError, NoSession) as e:
                                glog(f"重启工人没成功：{str(e).splitlines()[0]}")
                        else:
                            glog(f"工人卡死：{stuck}。已经重启过 {restarts} 次，不再重启，当空闲算")
                    elif stale and (q or r) and not st.get("worker_alive") and restarts < 3:
                        restarts += 1
                        glog(f"心跳停了（{fmt_age(hb_age)}）而且工人不在，还有排队 {q}、在跑 {r}：第 {restarts} 次拉起工人")
                        try:
                            ensure_worker(name, quiet=True)
                            glog("工人重新拉起来了")
                            stale = False
                        except (CQError, NoSession) as e:
                            glog(f"拉起工人没成功：{str(e).splitlines()[0]}")
                    elif restarts and not stale and st.get("worker_alive") and hb.get("state") in ("idle", "running"):
                        glog(f"工人恢复正常（{hb.get('state')}），重启计数从 {restarts} 清零")
                        restarts = 0
                    if stale:
                        glog(f"心跳停了超过 15 分钟（{fmt_age(hb_age)}），当空闲算")
                    idle = stale or bool(stuck) or (q == 0 and r == 0)
                    if idle:
                        if my_idle_since is None:
                            my_idle_since = t
                        idle_for = t - my_idle_since
                        if not stale and not stuck and hb.get("state") == "idle" and hb.get("idle_since") and hb.get("ts"):
                            # 工人心跳说了算：两次查看之间做完的短活也会把空闲清零（只看 guard 自己会漏看）
                            idle_for = hb["ts"] - hb["idle_since"] + (hb_age or 0)
                            my_idle_since = t - idle_for
                    else:
                        my_idle_since = None
                        idle_for = 0
                    line = (f"排队 {q} 在跑 {r} 做完 {len(st.get('out', []))} 失败 {len(st.get('failed', []))}"
                            f" 心跳 {fmt_age(hb_age)} 空闲 {idle_for / 60:.0f}/{a.idle_min:g} 分钟"
                            f" 开机 {up_s / 3600:.2f}/{a.max_hours:g} 小时" + ("" if local.get("created") or st.get("created") else "（从 guard 看到算）"))
                else:
                    stale_for = (t - last_hb_ts) if last_hb_ts else None
                    if stale_for is None or stale_for > 15 * 60:
                        if my_idle_since is None:
                            my_idle_since = t
                        idle_for = t - my_idle_since
                        glog(f"拿不到心跳（上次心跳 {fmt_age(stale_for)}），当空闲算")
                    else:
                        idle_for = (t - my_idle_since) if my_idle_since else 0
                    line = f"拿不到状态 空闲 {idle_for / 60:.0f}/{a.idle_min:g} 分钟 开机 {up_s / 3600:.2f}/{a.max_hours:g} 小时"
                glog(line)
                reason = None
                if idle_for >= idle_lim:
                    reason = f"空闲满 {a.idle_min:g} 分钟"
                elif up_s >= max_s:
                    reason = f"开机满 {a.max_hours:g} 小时"
                if reason:
                    glog(f"{reason}，执行 down" + (f"（第 {down_fails + 1} 次）" if down_fails else ""))
                    import io
                    from contextlib import redirect_stdout
                    buf = io.StringIO()
                    try:
                        with redirect_stdout(buf):
                            cmd_down(a)
                        ok = True
                    except NoSession:
                        ok = True
                        buf.write("会话已经不在了\n")
                    except Exception as e:
                        ok = False
                        err = e
                    for ln in buf.getvalue().strip().splitlines():
                        glog("down：" + ln)
                    if ok:
                        glog("关机成功，guard 退出")
                        return 0
                    # CQ1c（CQ1-1）：关机失败不退出，过一会儿接着关
                    down_fails += 1
                    glog(f"down 出错（第 {down_fails} 次），guard 不退出，{min(interval, 60)} 秒后再关：{err}")
                    wait = min(interval, 60)
            except SystemExit:
                raise
            except BaseException as e:  # CQ1c（CQ1-2）：主循环兜住所有异常，记进日志，接着看
                if isinstance(e, KeyboardInterrupt):
                    raise
                import traceback
                glog(f"guard 这一轮出了意外的错（不退出，接着看）：{e!r}\n" + traceback.format_exc().rstrip())
                wait = min(interval, 60)
            slept = 0
            while slept < wait and not stop["flag"]:
                time.sleep(min(5, wait - slept))
                slept += 5
    except SystemExit:
        raise
    except BaseException as e:
        import traceback
        glog(f"guard 异常退出：{e!r}\n" + traceback.format_exc().rstrip())
        raise
    finally:
        try:
            if pidf.exists() and pidf.read_text().strip() == str(os.getpid()):
                pidf.unlink()
        except Exception:
            pass
    return 0


def _launchd_ok():
    return sys.platform == "darwin" and shutil.which("launchctl") and os.environ.get("CQ_GUARD_MODE") != "nohup"


def _launchd_target(name=DEFAULT_SESSION):
    return f"gui/{os.getuid()}/{guard_label(name)}"


def _launchd_bootout(name=DEFAULT_SESSION):
    """把这个会话上一次的 guard 任务从 launchd 卸掉（没有也不报错）。卸掉时它要是还在跑，launchd 会发 SIGTERM。"""
    subprocess.run(["launchctl", "bootout", _launchd_target(name)], capture_output=True, text=True)


def _spawn_guard_launchd(cmd, name=DEFAULT_SESSION):
    """交给 launchd 起：guard 的父进程是 launchd（pid 1），跟 Claude 会话、终端都不沾边，
    会话结束时“杀掉它起的所有后台进程”杀不到它。KeepAlive=false：guard 自己退出后不会被拉起。
    CQ1c：每个会话一条任务（任务名、plist 按会话名分），3 台机器的 guard 互不影响。"""
    import plistlib
    env = {"PYTHONUNBUFFERED": "1", "LANG": "en_US.UTF-8", "LC_ALL": "en_US.UTF-8", "CQ_RUN_DIR": str(RUN_DIR)}
    for k in ("PATH", "HOME", "USER", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy",
              "no_proxy", "ALL_PROXY", "all_proxy", "COLAB_BIN"):
        if os.environ.get(k):
            env[k] = os.environ[k]
    out = str(guard_out_path(name))
    plist = {"Label": guard_label(name), "ProgramArguments": cmd, "WorkingDirectory": str(RUN_DIR),
             "StandardOutPath": out, "StandardErrorPath": out,
             "EnvironmentVariables": env, "RunAtLoad": True, "KeepAlive": False,
             "ProcessType": "Standard", "AbandonProcessGroup": True}
    pl = guard_plist_path(name)
    with open(pl, "wb") as f:
        plistlib.dump(plist, f)
    _launchd_bootout(name)
    r = subprocess.run(["launchctl", "bootstrap", f"gui/{os.getuid()}", str(pl)], capture_output=True, text=True)
    if r.returncode != 0:
        raise CQError(f"launchctl bootstrap 失败（{r.returncode}）：{(r.stderr or r.stdout).strip()}。"
                      f"可以设 CQ_GUARD_MODE=nohup 改用老办法起（会话结束时可能被一起杀掉）")
    return None


def _copy_code_for_guard(name=DEFAULT_SESSION):
    """launchd 起的进程读不了 ~/Documents 里的脚本，拷一份到运行目录（每个会话一份，重拷不碰别的 guard 正在用的）。"""
    gc_dir = guard_code_dir(name)
    if gc_dir.exists():
        shutil.rmtree(gc_dir)
    (gc_dir / "colab").mkdir(parents=True)
    shutil.copy2(Path(__file__).resolve(), gc_dir / "colab_queue.py")
    for f in VM_DIR.iterdir():
        if f.is_file():
            shutil.copy2(f, gc_dir / "colab" / f.name)
    return gc_dir / "colab_queue.py"


def _guard_args(a):
    return ["-s", a.session, "guard", "--idle-min", str(a.idle_min), "--max-hours", str(a.max_hours),
            "--interval-sec", str(a.interval_sec), "--job-timeout-min", str(a.job_timeout_min),
            "--worker-load-timeout-min", str(a.worker_load_timeout_min)]


def cmd_guard_start(a):
    name = a.session
    RUN_DIR.mkdir(parents=True, exist_ok=True)
    pidf, logf, outf = guard_pid_path(name), guard_log_path(name), guard_out_path(name)
    pid = _read_pid(pidf)
    if pid and pid_alive(pid):
        print(f"会话 {name} 的 guard 已经在跑（pid {pid}），不再起第二个。日志 {logf}")
        return 0
    if not getattr(a, "no_session_check", False):
        require_session(name)
    if pidf.exists():
        pidf.unlink()
    gargs = _guard_args(a)
    cmd = [sys.executable, str(Path(__file__).resolve())] + gargs
    p = None
    if _launchd_ok():
        mode = (f"launchd 任务 {guard_label(name)}，父进程是 launchd，会话或终端关了都不跟着退；"
                f"跑的是拷到 {guard_code_dir(name)} 的那份脚本")
        _spawn_guard_launchd([sys.executable, str(_copy_code_for_guard(name))] + gargs, name)
    else:
        mode = "nohup + 新进程会话（注意：Claude 会话结束时可能被一起杀掉）"
        out = open(outf, "ab")
        p = subprocess.Popen(["nohup"] + cmd, stdout=out, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                             cwd=str(ROOT), start_new_session=True)
    # pid 由 guard 自己写进 pid 文件（它才知道自己真正的 pid），这里等它写好
    pid = None
    for _ in range(30):
        time.sleep(1)
        if p is not None and p.poll() is not None:
            raise CQError(f"guard 起来就退出了（退出码 {p.returncode}），看 {outf} 和 {logf}")
        pid = _read_pid(pidf)
        if pid:
            break
    if not pid or not pid_alive(pid):
        raise CQError(f"guard 30 秒内没写好 {pidf.name}，看 {outf}")
    print(f"会话 {name} 的 guard 起在后台了：pid {pid}（{mode}）。空闲 {a.idle_min:g} 分钟或开机 {a.max_hours:g} 小时就关机。")
    sarg = "" if name == DEFAULT_SESSION else f"-s {name} "
    print(f"  pid 文件 {pidf}；日志 {logf}；停掉它：bash {HERE / 'colab_queue.sh'} {sarg}guard-stop")
    return 0


def cmd_guard_stop(a):
    name = a.session
    pidf = guard_pid_path(name)
    if not pidf.exists():
        print(f"没有 {pidf.name}，会话 {name} 的 guard 没在跑")
        if _launchd_ok():
            _launchd_bootout(name)
        return 0
    pid = _read_pid(pidf)
    if not pid:
        pidf.unlink()
        print(f"{pidf.name} 是坏的，删掉了")
        return 0
    if not pid_alive(pid):
        pidf.unlink()
        print(f"会话 {name} 的 guard（pid {pid}）早就不在了，删掉旧的 {pidf.name}")
        if _launchd_ok():
            _launchd_bootout(name)
        return 0
    os.kill(pid, signal.SIGTERM)
    for _ in range(30):
        time.sleep(1)
        if not pid_alive(pid):
            break
    if pid_alive(pid):
        raise CQError(f"会话 {name} 的 guard（pid {pid}）30 秒还没退出")
    if pidf.exists():
        pidf.unlink()
    if _launchd_ok():
        _launchd_bootout(name)  # 顺手把 launchd 里这个会话那条已经停了的任务卸掉
    print(f"会话 {name} 的 guard（pid {pid}）停掉了。机器没关，要关机跑 down。")
    return 0


# ---------------------------------------------------------------- 入口

def main(argv):
    # -s 名字 放在子命令前后都行
    session = os.environ.get("CQ_SESSION", DEFAULT_SESSION)
    rest = []
    i = 0
    while i < len(argv):
        x = argv[i]
        if x in ("-s", "--session") and i + 1 < len(argv):
            session = argv[i + 1]
            i += 2
            continue
        if x.startswith("--session="):
            session = x.split("=", 1)[1]
        else:
            rest.append(x)
        i += 1
    ap = argparse.ArgumentParser(prog="colab_queue.sh", description="管 Colab 上跑 TRELLIS 的 L4（详见 colab-mcp/README.md 和插件 colab-3d 的流水线手册）")
    sp = ap.add_subparsers(dest="cmd")
    p = sp.add_parser("up", help="开机装环境、拉起工人（已开着就只检查工人）")
    p.add_argument("--gpu", choices=GPU_CHOICES, default="L4", help="显卡型号，默认 L4")
    p.add_argument("--max-machines", type=int, default=1, help="最多同时开几台，默认 1")
    p.add_argument("--setup-timeout-min", type=int, default=60)
    p.add_argument("--load-timeout-min", type=int, default=25)
    p = sp.add_parser("push", help="把 <批次目录>/jobs/ 下每件推进队列")
    p.add_argument("batch")
    sp.add_parser("status", help="看队列、心跳、余额")
    p = sp.add_parser("pull", help="把做完的件拉回 <批次目录>/out/")
    p.add_argument("batch")
    p = sp.add_parser("sheet", help="重拼 <批次目录>/sheet.png")
    p.add_argument("batch")
    sp.add_parser("down", help="关机，打印开了多久、用了多少单位")
    for nm in ("guard", "guard-start"):
        p = sp.add_parser(nm, help="看门：空闲太久或开机太久就关机" + ("（后台起）" if nm == "guard-start" else "（前台跑）"))
        p.add_argument("--idle-min", type=float, default=120)
        p.add_argument("--max-hours", type=float, default=24)
        p.add_argument("--interval-sec", type=int, default=300)
        p.add_argument("--job-timeout-min", type=float, default=60, help="一件做超过这么久算工人卡死，杀掉重启（CQ1c）")
        p.add_argument("--worker-load-timeout-min", type=float, default=30, help="加载模型超过这么久算卡死（CQ1c）")
        if nm == "guard-start":
            p.add_argument("--no-session-check", action="store_true", help=argparse.SUPPRESS)  # 测试用：不查会话在不在
    sp.add_parser("guard-stop", help="按这个会话的 pid 文件停掉后台 guard（不关机）")
    p = sp.add_parser("restart-worker", help="改了 queue_worker.py 后：旧工人做完手上这件退出，再按新脚本拉起")
    p.add_argument("--wait-min", type=int, default=30)
    p.add_argument("--load-timeout-min", type=int, default=25)
    a = ap.parse_args(rest)
    if not SESSION_RE.match(session):
        print(f"会话名只许字母、数字和 _ . -：{session!r}", file=sys.stderr)
        return 1
    a.session = session
    if not a.cmd:
        ap.print_help()
        return 1
    fn = {
        "up": cmd_up, "push": cmd_push, "status": cmd_status, "pull": cmd_pull, "sheet": cmd_sheet,
        "down": cmd_down, "guard": cmd_guard, "guard-start": cmd_guard_start, "guard-stop": cmd_guard_stop,
        "restart-worker": cmd_restart_worker,
    }[a.cmd]
    try:
        return fn(a)
    except NoSession as e:
        print(f"没有会话：{e}", file=sys.stderr)
        return 2
    except CQError as e:
        print(f"出错：{e}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("中断了", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
