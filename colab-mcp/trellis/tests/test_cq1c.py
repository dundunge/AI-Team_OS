# -*- coding: utf-8 -*-
"""CQ1c 本地测试：不开机，打桩或用假的 colab 命令，复现 AUDIT_CQ1.md 里各条的触发场景。

跑法（项目根目录）：/usr/bin/python3 -m unittest 建模流水线/tests/test_cq1c.py -v
（要 Pillow；系统自带的 /usr/bin/python3 有。CQ1-9 的 launchd 用例只在 macOS 上跑。）
"""
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import types
import unittest
from contextlib import redirect_stdout
from pathlib import Path

HERE = Path(__file__).resolve().parent
PIPE = HERE.parent
TMP_RUN = Path(tempfile.mkdtemp(prefix="cq1c_run_", dir="/tmp"))
os.environ["CQ_RUN_DIR"] = str(TMP_RUN)
sys.path.insert(0, str(PIPE))
sys.path.insert(0, str(PIPE / "colab"))
import colab_queue as cq  # noqa: E402

REAL_TIME = cq.time
FAST_TIME = types.SimpleNamespace(time=time.time, sleep=lambda s: None, strftime=time.strftime,
                                  localtime=time.localtime)


def ns(**kw):
    d = dict(session="trellis", idle_min=120, max_hours=24, interval_sec=0, job_timeout_min=60,
             worker_load_timeout_min=30, wait_min=30, load_timeout_min=25)
    d.update(kw)
    return types.SimpleNamespace(**d)


def hb_list(q=(), r=(), out=(), failed=(), state="idle", hb_age=10, alive=True, extra_hb=None, **kw):
    now = time.time()
    hb = {"ts": now - (hb_age or 0), "state": state, "idle_since": now - 60, "main_ts": now - (hb_age or 0)}
    hb.update(extra_hb or {})
    d = {"incoming": [], "queue": list(q), "running": list(r), "out": list(out), "failed": list(failed),
         "hb": hb, "hb_age": hb_age, "worker_alive": alive, "worker_pid": 123, "created": None,
         "boot_id": "boot-1", "batches": {}, "partial": []}
    d.update(kw)
    return d


class Stub:
    """把 colab_queue 里碰 colab 的函数都换成桩，记下调用。"""

    def __init__(self, tc):
        self.tc = tc
        self.calls = []
        self.saved = {}

    def set(self, name, fn):
        if name not in self.saved:
            self.saved[name] = getattr(cq, name)
        setattr(cq, name, fn)

    def restore(self):
        for k, v in self.saved.items():
            setattr(cq, k, v)


class Base(unittest.TestCase):
    def setUp(self):
        self.stub = Stub(self)
        cq.time = FAST_TIME
        for f in TMP_RUN.glob("*"):
            if f.is_file():
                f.unlink()

    def tearDown(self):
        self.stub.restore()
        cq.time = REAL_TIME

    def glog_text(self, name="trellis"):
        p = cq.guard_log_path(name)
        return p.read_text(encoding="utf-8") if p.exists() else ""


# ---------------------------------------------------------------- CQ1-1
class T1_Down(Base):
    def test_cq1_1_down_survives_usage_and_sessions_errors_and_retries_stop(self):
        """关机前 colab usage 超时、colab sessions 抖一下，照样去 stop；stop 前两次失败，第三次成功。"""
        calls = {"stop": 0, "sessions": 0}

        def colab(args, timeout=180, check=True, marker=None):
            if args[0] == "stop":
                calls["stop"] += 1
                if calls["stop"] < 3:
                    raise cq.CQError("colab stop 网络抖动")
            return cq.Result(0, "", "")

        def list_sessions():
            calls["sessions"] += 1
            if calls["sessions"] == 1:
                raise cq.CQError("colab sessions 超时")
            return (["trellis"] if calls["stop"] < 3 else []), ""

        def usage():
            raise cq.CQError("colab usage 超过 90 秒")

        self.stub.set("colab", colab)
        self.stub.set("list_sessions", list_sessions)
        self.stub.set("usage", usage)
        self.stub.set("rexec", lambda *a, **k: hb_list())
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = cq.cmd_down(ns())
        self.assertEqual(rc, 0)
        self.assertEqual(calls["stop"], 3)
        self.assertIn("关机成功", buf.getvalue())

    def test_cq1_1_guard_does_not_exit_when_down_fails(self):
        """guard 判定空闲满了去关机，关机出错：不退出，下一轮接着关；下一轮会话没了就记“关机成功”退出。"""
        rounds = {"n": 0}

        def list_sessions():
            rounds["n"] += 1
            return (["trellis"] if rounds["n"] <= 3 else []), ""

        def cmd_down(a):
            raise cq.CQError("colab usage 超时（模拟）")

        self.stub.set("list_sessions", list_sessions)
        self.stub.set("rexec", lambda *a, **k: hb_list())
        self.stub.set("cmd_down", cmd_down)
        rc = cq.cmd_guard(ns(idle_min=0))
        log = self.glog_text()
        self.assertEqual(rc, 0, log)
        self.assertIn("down 出错（第 1 次），guard 不退出", log)
        self.assertIn("关机成功", log)


# ---------------------------------------------------------------- CQ1-2
FAKE_COLAB = r'''#!/bin/bash
# 假 colab：按调用次数换输出（计数在 $CQF_DIR/n）
n=$(cat "$CQF_DIR/n" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$CQF_DIR/n"
f="$CQF_DIR/out_$n"; [ -f "$f" ] || f="$CQF_DIR/out_default"
cat "$f"
exit $(cat "$CQF_DIR/rc_$n" 2>/dev/null || echo 0)
'''


class T2_Marker(unittest.TestCase):
    def setUp(self):
        self.d = Path(tempfile.mkdtemp(prefix="cqf_", dir="/tmp"))
        (self.d / "colab").write_text(FAKE_COLAB)
        (self.d / "colab").chmod(0o755)
        os.environ["CQF_DIR"] = str(self.d)
        self.saved = cq.COLAB
        cq.COLAB = str(self.d / "colab")

    def tearDown(self):
        cq.COLAB = self.saved
        shutil.rmtree(self.d, ignore_errors=True)

    def test_cq1_2_rexec_half_json_is_retried(self):
        """刷出半行 __CQ__{"incoming":... 就被杀：不抛 JSONDecodeError，重试拿到第二次的完整结果。"""
        (self.d / "out_1").write_text('__CQ__{"incoming": ["a", \n')
        (self.d / "out_2").write_text('hello\n__CQ__{"incoming": [], "ok": true}\n')
        r = cq.rexec("trellis", "print(1)", timeout=5, tries=3)
        self.assertEqual(r, {"incoming": [], "ok": True})
        self.assertEqual((self.d / "n").read_text().strip(), "2")

    def test_cq1_2_traceback_source_line_is_not_a_marker(self):
        """远端报错栈里打出 print('__CQ__' + json.dumps(res)) 这行源码，退出码 1：不算拿到结果。"""
        (self.d / "out_default").write_text(
            "Traceback (most recent call last):\n  File \"x.py\", line 9, in <module>\n"
            "    print('__CQ__' + json.dumps(res))\nValueError: bad READY\n")
        (self.d / "rc_1").write_text("1")
        with self.assertRaises(cq.CQError):
            cq.colab(["exec", "-s", "trellis", "-f", "/dev/null"], timeout=10, marker=cq.MARK)

    def test_cq1_2_parse_mark_line(self):
        self.assertEqual(cq.parse_mark_line('  __CQ__{"a": 1}  '), {"a": 1})
        self.assertIsNone(cq.parse_mark_line('__CQ__{"a": '))
        self.assertIsNone(cq.parse_mark_line("    print('__CQ__' + json.dumps(res))"))
        self.assertIsNone(cq.parse_mark_line('x __CQ__{"a": 1}'))


class T2_Guard(Base):
    def test_cq1_2_guard_survives_unexpected_exception(self):
        """guard 主循环里冒出意外异常（比如 JSONDecodeError）：记进 guard.log，接着看，不静默退出。"""
        rounds = {"n": 0}

        def list_sessions():
            rounds["n"] += 1
            return (["trellis"] if rounds["n"] <= 2 else []), ""

        def rexec(*a, **k):
            if rounds["n"] == 1:
                raise json.JSONDecodeError("Expecting value", "__CQ__{", 6)
            return hb_list(q=["x--00000000"], state="running")

        self.stub.set("list_sessions", list_sessions)
        self.stub.set("rexec", rexec)
        rc = cq.cmd_guard(ns())
        log = self.glog_text()
        self.assertEqual(rc, 2, log)
        self.assertIn("意外的错（不退出，接着看）", log)
        self.assertIn("JSONDecodeError", log)
        self.assertIn("会话 trellis 不在了", log)


# ---------------------------------------------------------------- CQ1-3
class T3_Stuck(Base):
    def test_cq1_3_judge_worker(self):
        now = time.time()
        st = hb_list(r=["a"], state="running", extra_hb={"job_started": now - 61 * 60, "current": "a"})
        self.assertIn("超过单件上限", cq.judge_worker(st, 60 * 60, 30 * 60))
        st = hb_list(q=["a"], state="loading", extra_hb={"loading_started": now - 31 * 60})
        self.assertIn("加载模型", cq.judge_worker(st, 60 * 60, 30 * 60))
        st = hb_list(r=["a"], state="running", extra_hb={"job_started": now - 5 * 60})
        self.assertIsNone(cq.judge_worker(st, 60 * 60, 30 * 60))

    def test_cq1_3_guard_kills_and_restarts_stuck_worker(self):
        """心跳新鲜、但一件卡了 61 分钟：guard 杀掉工人再拉起。"""
        rounds = {"n": 0}
        seen = []

        def list_sessions():
            rounds["n"] += 1
            return (["trellis"] if rounds["n"] <= 1 else []), ""

        def rexec(name, code_, **k):
            if "os.killpg" in code_:
                seen.append("kill")
                return {"killed": True, "pid": 123}
            return hb_list(r=["a--11111111"], state="running",
                           extra_hb={"job_started": time.time() - 61 * 60, "current": "a--11111111", "seed": 2})

        self.stub.set("list_sessions", list_sessions)
        self.stub.set("rexec", rexec)
        self.stub.set("ensure_worker", lambda name, **k: seen.append("ensure") or 1)
        cq.cmd_guard(ns())
        log = self.glog_text()
        self.assertEqual(seen, ["kill", "ensure"], log)
        self.assertIn("工人卡死", log)

    def test_cq1_3_max_hours_counts_from_first_seen_when_created_unknown(self):
        """拿不到开机时间（没有 .state、VM 上没有 cq_created）：从 guard 第一次看到算，照样会到点关机。"""
        downs = []
        self.stub.set("list_sessions", lambda: (["trellis"], ""))
        self.stub.set("rexec", lambda *a, **k: hb_list(r=["a"], state="running",
                                                       extra_hb={"job_started": time.time()}))
        self.stub.set("cmd_down", lambda a: downs.append(1) or 0)
        rc = cq.cmd_guard(ns(max_hours=0))
        log = self.glog_text()
        self.assertEqual((rc, downs), (0, [1]), log)
        self.assertIn("开机满 0 小时", log)

    def test_cq1_3_worker_heartbeat_has_loading_started(self):
        """工人卡在加载模型时，心跳里有 loading_started（guard 靠它判 loading 超时）。"""
        d = Path(tempfile.mkdtemp(prefix="cqw_"))
        code = f'''
import sys, types, threading, time, json, os
sys.path.insert(0, {str(PIPE / "colab")!r})
torch = types.ModuleType("torch"); torch.cuda = types.SimpleNamespace(is_available=lambda: False, get_device_name=lambda i: "fake")
sys.modules["torch"] = torch
ev = threading.Event()
class P:
    @staticmethod
    def from_pretrained(m):
        ev.wait(30)
tp = types.ModuleType("trellis.pipelines"); tp.TrellisImageTo3DPipeline = P
sys.modules["trellis"] = types.ModuleType("trellis"); sys.modules["trellis.pipelines"] = tp
import queue_worker as qw
B = {str(d)!r}
qw.B = B
qw.Q, qw.RUN, qw.OUT, qw.FAIL, qw.INC = (os.path.join(B, x) for x in ("queue", "running", "out", "failed", "incoming"))
qw.HB = os.path.join(B, "heartbeat.json"); qw.STOP = os.path.join(B, "worker.stop")
threading.Thread(target=qw.main, daemon=True).start()
for _ in range(50):
    time.sleep(0.1)
    if os.path.exists(qw.HB):
        break
print("HB" + open(qw.HB).read().replace(chr(10), " "))
'''
        r = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=60)
        shutil.rmtree(d, ignore_errors=True)
        hb = json.loads([l for l in r.stdout.splitlines() if l.startswith("HB")][-1][2:])
        self.assertEqual(hb["state"], "loading", r.stderr)
        self.assertIsInstance(hb.get("loading_started"), float)
        self.assertIn("main_ts", hb)
        self.assertIn("job_started", hb)


# ---------------------------------------------------------------- CQ1-4
class T4_Batch(Base):
    def mkbatch(self, root, name, jid="toaster__shell"):
        b = Path(root) / name
        j = b / "jobs" / jid
        j.mkdir(parents=True)
        (j / "front.png").write_bytes(b"x")
        (j / "job.json").write_text(json.dumps({"id": jid, "images": ["front.png"], "seeds": [1]}))
        return b

    def test_cq1_4_push_same_id_other_batch_is_not_skipped(self):
        """B1 的 toaster__shell 已在 out：推 B2 的同名件要真传上去，不打“已经在 out，跳过”。"""
        root = tempfile.mkdtemp()
        self.mkbatch(root, "B1_初版")
        b2 = self.mkbatch(root, "B2_返工")
        k1 = cq.batch_key("toaster__shell", "B1_初版")
        uploads, enq = [], []
        self.stub.set("require_session", lambda n: None)
        self.stub.set("upload", lambda n, l, r, timeout=600: uploads.append(r))

        def rexec(name, code_, **k):
            if "push_token" in code_ and "tarfile" in code_:
                enq.append(1)
                return {"ok": True, "queued": 1}
            return hb_list(out=[k1], batches={k1: "B1_初版"})

        self.stub.set("rexec", rexec)
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = cq.cmd_push(types.SimpleNamespace(session="trellis", batch=str(b2)))
        out = buf.getvalue()
        k2 = cq.batch_key("toaster__shell", "B2_返工")
        self.assertNotEqual(k1, k2)
        self.assertEqual(rc, 0, out)
        self.assertEqual(uploads, [f"/content/incoming/{k2}.tar"], out)
        self.assertNotIn("跳过", out.split("推完")[0].replace("不相干", ""))
        shutil.rmtree(root)

    def test_cq1_4_pull_does_not_take_other_batch_output(self):
        """VM 上只有 B1 的 toaster__shell：pull B2 不能把它拉进 B2/out/。"""
        root = tempfile.mkdtemp()
        b2 = self.mkbatch(root, "B2_返工")
        k1 = cq.batch_key("toaster__shell", "B1_初版")
        self.stub.set("require_session", lambda n: None)
        self.stub.set("rexec", lambda *a, **k: hb_list(out=[k1], batches={k1: "B1_初版"}))
        self.stub.set("download", lambda *a, **k: self.fail("不该下载"))
        buf = io.StringIO()
        with redirect_stdout(buf):
            cq.cmd_pull(types.SimpleNamespace(session="trellis", batch=str(b2)))
        self.assertFalse((b2 / "out" / "toaster__shell").exists(), buf.getvalue())
        self.assertIn("别的批次的同名件", buf.getvalue())
        shutil.rmtree(root)

    def test_cq1_4_pull_rejects_mismatched_done_batch(self):
        """就算目录名对上了，拉回来的 done.json 记的批次不对，也不放进这个批次。"""
        root = tempfile.mkdtemp()
        b2 = self.mkbatch(root, "B2_返工")
        k2 = cq.batch_key("toaster__shell", "B2_返工")
        self.stub.set("require_session", lambda n: None)

        def rexec(name, code_, **k):
            if "tf.add" in code_:
                return {"tar": "/content/pull/x.tar", "bytes": 10, "files": ["done.json"]}
            if "assert p.startswith" in code_:
                return {"ok": True}
            return hb_list(out=[k2], batches={k2: "B2_返工"})

        def download(name, remote, local, timeout=900):
            td = Path(tempfile.mkdtemp())
            (td / "done.json").write_text(json.dumps({"id": "toaster__shell", "batch": "B1_初版", "seeds": []}))
            with tarfile.open(local, "w") as tf:
                tf.add(td / "done.json", arcname="done.json")

        self.stub.set("rexec", rexec)
        self.stub.set("download", download)
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = cq.cmd_pull(types.SimpleNamespace(session="trellis", batch=str(b2)))
        self.assertEqual(rc, 1, buf.getvalue())
        self.assertFalse((b2 / "out" / "toaster__shell").exists())
        shutil.rmtree(root)

    def test_cq1_4_worker_accepts_keyed_dir(self):
        import queue_worker as qw
        d = Path(tempfile.mkdtemp())
        (d / "a.png").write_bytes(b"x")
        (d / "job.json").write_text(json.dumps({"id": "toaster__shell", "images": ["a.png"]}))
        qw.load_job(str(d), "toaster__shell--0123abcd")
        qw.load_job(str(d), "toaster__shell")
        with self.assertRaises(qw.JobError):
            qw.load_job(str(d), "other__shell--0123abcd")
        shutil.rmtree(d)


# ---------------------------------------------------------------- CQ1-5
class T5_Blank(unittest.TestCase):
    def test_cq1_5_dark_cord_on_transparent_passes(self):
        """透明底黑电源线（RGB 18、占 1%）：以前 RGB 标准差 1.79 被拒，现在要过。"""
        from PIL import Image, ImageDraw
        import queue_worker as qw
        im = Image.new("RGBA", (1024, 1024), (0, 0, 0, 0))
        ImageDraw.Draw(im).rectangle([100, 500, 100 + 1048, 509], fill=(18, 18, 18, 255))  # 约 1%
        qw.check_not_blank("cord.png", im)

    def test_cq1_5_speck_on_erased_is_rejected(self):
        """擦掉的废图只剩一个 A=1 的彩色杂点：要拒。"""
        from PIL import Image
        import queue_worker as qw
        im = Image.new("RGBA", (512, 512), (200, 30, 30, 0))
        im.putpixel((10, 10), (255, 0, 255, 1))
        with self.assertRaises(qw.JobError):
            qw.check_not_blank("erased.png", im)

    def test_cq1_5_plain_white_rejected(self):
        from PIL import Image
        import queue_worker as qw
        with self.assertRaises(qw.JobError):
            qw.check_not_blank("white.png", Image.new("RGB", (256, 256), (255, 255, 255)))


# ---------------------------------------------------------------- CQ1-6
def run_remote(snippet, args, root):
    code = cq.code(snippet, args).replace("/content", str(root))
    r = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=60)
    return cq.find_mark(r.stdout), r


class T6_Enqueue(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="cqvm_"))
        for d in cq.STATES:
            (self.root / d).mkdir()
        self.key = cq.batch_key("toaster__shell", "B1")
        td = Path(tempfile.mkdtemp())
        (td / "job.json").write_text("{}")
        (td / "a.png").write_bytes(b"x")
        with tarfile.open(self.root / "incoming" / f"{self.key}.tar", "w") as tf:
            tf.add(td / "job.json", arcname="job.json")
            tf.add(td / "a.png", arcname="a.png")
        shutil.rmtree(td)

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def test_cq1_6_retry_after_success_is_ok(self):
        """第 1 次其实已经进了队列（输出卡住被杀），rexec 重跑第 2 次：认出来，不报错。"""
        args = {"id": self.key, "files": ["job.json", "a.png"], "batch": "B1", "token": "tok1"}
        r1, p1 = run_remote(cq.R_ENQUEUE, args, self.root)
        self.assertTrue(r1["ok"], p1.stderr)
        r2, p2 = run_remote(cq.R_ENQUEUE, args, self.root)
        self.assertTrue(r2["ok"], (r2, p2.stderr))
        self.assertIn("重试认出来了", r2.get("note", ""))
        self.assertFalse((self.root / "incoming" / f"{self.key}.tar").exists())

    def test_cq1_6_failed_attempt_keeps_tar_and_cleans_partial(self):
        """第 1 次在 rename 之前出错：tar 留着给重试，半截解开的目录清掉；修好以后重试能进队列。"""
        args = {"id": self.key, "files": ["job.json", "a.png", "missing.png"], "batch": "B1", "token": "tok1"}
        r1, _ = run_remote(cq.R_ENQUEUE, args, self.root)
        self.assertFalse(r1["ok"])
        self.assertTrue((self.root / "incoming" / f"{self.key}.tar").exists())
        self.assertFalse((self.root / "incoming" / self.key).exists())
        args["files"] = ["job.json", "a.png"]
        r2, p2 = run_remote(cq.R_ENQUEUE, args, self.root)
        self.assertTrue(r2["ok"], p2.stderr)
        self.assertTrue((self.root / "queue" / self.key / "push_token").exists())

    def test_cq1_6_other_token_in_queue_still_refused(self):
        args = {"id": self.key, "files": ["job.json", "a.png"], "batch": "B1", "token": "tok1"}
        run_remote(cq.R_ENQUEUE, args, self.root)
        args["token"] = "tok2"
        r2, _ = run_remote(cq.R_ENQUEUE, args, self.root)
        self.assertFalse(r2["ok"])


# ---------------------------------------------------------------- CQ1-8
class T8_Restart(Base):
    def test_cq1_8_timeout_removes_worker_stop(self):
        seen = []
        self.stub.set("require_session", lambda n: None)

        def rexec(name, code_, **k):
            if "open('/content/worker.stop', 'w')" in code_:
                seen.append("stop")
                return {"ok": True}
            if "os.remove('/content/worker.stop')" in code_ and "removed" in code_:
                seen.append("unstop")
                return {"ok": True, "removed": True}
            return hb_list(state="running")

        self.stub.set("rexec", rexec)
        with self.assertRaises(cq.CQError) as cm:
            with redirect_stdout(io.StringIO()):
                cq.cmd_restart_worker(ns(wait_min=0))
        self.assertEqual(seen, ["stop", "unstop"])
        self.assertIn("撤回 worker.stop", str(cm.exception))


# ---------------------------------------------------------------- CQ1-9
class T9_PerSession(Base):
    def test_cq1_9_paths_per_session(self):
        self.assertEqual(cq.guard_pid_path("trellis").name, "guard.pid")  # 默认会话照旧
        self.assertEqual(cq.guard_pid_path("b").name, "guard_b.pid")
        self.assertNotEqual(cq.guard_label("a"), cq.guard_label("b"))
        self.assertNotEqual(cq.lock_file("a"), cq.lock_file("b"))

    def test_cq1_9_foreground_guard_refuses_to_clobber_live_pid(self):
        """同一个会话已有活着的 guard：前台再起 guard 不许覆写它的 pid 文件。"""
        cq.guard_pid_path("trellis").write_text("99999")
        self.stub.set("pid_alive", lambda pid, session=None: True)
        started = []
        self.stub.set("list_sessions", lambda: started.append(1) or ([], ""))
        rc = cq.cmd_guard(ns())
        self.assertEqual((rc, started), (1, []))
        self.assertEqual(cq.guard_pid_path("trellis").read_text(), "99999")

    def test_cq1_9_restarts_reset_when_healthy(self):
        """工人死过、拉起来以后恢复正常：restarts 清零（日志里有一句）。"""
        rounds = {"n": 0}

        def list_sessions():
            rounds["n"] += 1
            return (["trellis"] if rounds["n"] <= 2 else []), ""

        def rexec(*a, **k):
            if rounds["n"] == 1:
                return hb_list(q=["a"], alive=False, hb_age=None, hb=None)
            return hb_list(q=["a"], state="running")

        self.stub.set("list_sessions", list_sessions)
        self.stub.set("rexec", rexec)
        self.stub.set("ensure_worker", lambda name, **k: 1)
        cq.cmd_guard(ns())
        log = self.glog_text()
        self.assertIn("第 1 次拉起工人", log)
        self.assertIn("重启计数从 1 清零", log)

    def test_cq1_9_restarts_reset_on_new_machine(self):
        rounds = {"n": 0}

        def list_sessions():
            rounds["n"] += 1
            return (["trellis"] if rounds["n"] <= 2 else []), ""

        self.stub.set("list_sessions", list_sessions)
        self.stub.set("rexec", lambda *a, **k: hb_list(boot_id=f"boot-{rounds['n']}"))
        cq.cmd_guard(ns())
        self.assertIn("换了一台新机器", self.glog_text())


FAKE_COLAB_GUARD = r'''#!/bin/bash
case "$1" in
  sessions) printf '[cqa] wss://x | Hardware: L4 | Shape: s\n[cqb] wss://y | Hardware: L4 | Shape: s\n' ;;
  usage) printf 'balance: 100.0\nrate: 1.94\nassignments: 2\n' ;;
  exec) now=$(date +%s); printf '__CQ__{"incoming": [], "queue": [], "running": [], "out": [], "failed": [], "hb": {"ts": %s, "state": "idle", "idle_since": %s, "main_ts": %s}, "hb_age": 1, "worker_alive": true, "worker_pid": 1, "boot_id": "b", "batches": {}}\n' $now $now $now ;;
  *) echo "fake $*" ;;
esac
'''


@unittest.skipUnless(sys.platform == "darwin" and shutil.which("launchctl"), "只在 macOS 上测 launchd")
class T9_Launchd(unittest.TestCase):
    """两个会话名各起一个 launchd guard：pid 文件各是各的，guard-stop -s a 只停 a。"""

    def setUp(self):
        self.run = Path(tempfile.mkdtemp(prefix="cq1c_lrun_", dir="/tmp"))
        self.bin = Path(tempfile.mkdtemp(prefix="cq1c_lbin_", dir="/tmp"))
        (self.bin / "colab").write_text(FAKE_COLAB_GUARD)
        (self.bin / "colab").chmod(0o755)
        self.env = dict(os.environ, CQ_RUN_DIR=str(self.run), COLAB_BIN=str(self.bin / "colab"))
        self.env.pop("CQ_GUARD_MODE", None)

    def sh(self, *args):
        return subprocess.run(["/usr/bin/python3", str(PIPE / "colab_queue.py")] + list(args), env=self.env,
                              capture_output=True, text=True, timeout=120)

    def tearDown(self):
        for s in ("cqa", "cqb"):
            self.sh("-s", s, "guard-stop")
            subprocess.run(["launchctl", "bootout", f"gui/{os.getuid()}/org.ai-team.cq.guard.{s}"], capture_output=True)
        shutil.rmtree(self.run, ignore_errors=True)
        shutil.rmtree(self.bin, ignore_errors=True)

    def test_cq1_9_two_guards_independent(self):
        ra = self.sh("-s", "cqa", "guard-start", "--interval-sec", "30")
        rb = self.sh("-s", "cqb", "guard-start", "--interval-sec", "30")
        self.assertEqual(ra.returncode, 0, ra.stdout + ra.stderr)
        self.assertEqual(rb.returncode, 0, rb.stdout + rb.stderr)
        pa = int((self.run / "guard_cqa.pid").read_text())
        pb = int((self.run / "guard_cqb.pid").read_text())
        self.assertNotEqual(pa, pb)
        print(f"\n    guard_cqa.pid={pa} guard_cqb.pid={pb}")
        r = self.sh("-s", "cqa", "guard-stop")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        print("    " + r.stdout.strip())
        time.sleep(1)
        self.assertFalse(cq.pid_alive(pa))
        self.assertTrue(cq.pid_alive(pb), "停 a 不该停掉 b")
        self.assertTrue((self.run / "guard_cqb.pid").exists())
        lb = (self.run / "guard_cqb.log").read_text(encoding="utf-8")
        self.assertIn("会话 cqb", lb)
        self.assertNotIn("会话 cqa", lb)


# ---------------------------------------------------------------- CQ1-10
class T10_Setup(unittest.TestCase):
    def test_cq1_10_half_clone_is_recloned(self):
        """半截克隆（工作区缺文件）：clone_ok 删掉重克隆；完整的不动。"""
        src = (PIPE / "colab" / "setup_vm.sh").read_text(encoding="utf-8")
        funcs = src[src.index("repo_ok() {"):src.index("# 1. 仓库")]
        d = Path(tempfile.mkdtemp())
        script = f'''set -e
cd {d}
git init -q up && cd up && echo a > a.txt && echo b > b.txt && git add . && git -c user.email=x@x -c user.name=x commit -qm init && cd ..
{funcs}
clone_ok work none -q up
rm work/b.txt                     # 模拟克隆半截断网
repo_ok work none && echo BAD_still_ok || echo detected_broken
clone_ok work none -q up
[ -f work/b.txt ] && echo recloned_ok
mkdir notgit; repo_ok notgit none || echo notgit_detected
'''
        r = subprocess.run(["bash", "-c", script], capture_output=True, text=True, timeout=60)
        shutil.rmtree(d, ignore_errors=True)
        self.assertIn("detected_broken", r.stdout, r.stderr)
        self.assertIn("recloned_ok", r.stdout, r.stderr)
        self.assertIn("notgit_detected", r.stdout)
        self.assertIn("不完整", r.stdout)

    def test_cq1_10_clean_old_wheels(self):
        root = Path(tempfile.mkdtemp())
        (root / "wheels").mkdir()
        for n in ("nvdiffrast-0.3.1-a.whl", "nvdiffrast-0.3.3-b.whl", "manifest.txt", "keep.txt"):
            (root / "wheels" / n).write_text("x")
        res, _ = run_remote(cq.R_CLEAN_WHEELS, {}, root)
        self.assertEqual(sorted(os.listdir(root / "wheels")), ["keep.txt"])
        self.assertEqual(len(res["removed"]), 3)
        shutil.rmtree(root)

    def test_cq1_10_up_cleans_before_upload(self):
        src = (PIPE / "colab_queue.py").read_text(encoding="utf-8")
        i = src.index("R_CLEAN_WHEELS), timeout=60)")
        j = src.index('upload(name, w, "/content/wheels/" + w.name)')
        self.assertLess(i, j)


if __name__ == "__main__":
    unittest.main(verbosity=2)
