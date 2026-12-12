# -*- coding: utf-8 -*-
"""生图 / 生视频 / 生音频及多机多开集群离线单元测试（不开机、不花钱）。"""
from __future__ import annotations

import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import types
import unittest
from contextlib import redirect_stdout
from pathlib import Path

HERE = Path(__file__).resolve().parent
PIPELINES = HERE.parent
TMP_RUN = Path(tempfile.mkdtemp(prefix="mp_run_", dir="/tmp"))
os.environ["CQ_RUN_DIR"] = str(TMP_RUN)
os.environ["COLAB_NO_RCLONE"] = "1"

sys.path.insert(0, str(PIPELINES))
sys.path.insert(0, str(PIPELINES / "common"))
import make_job as mj  # noqa: E402
import queue_ctl as qc  # noqa: E402
import worker_runtime as wr  # noqa: E402


def make_test_png(path: Path, color: tuple = (180, 90, 40)) -> None:
    from PIL import Image, ImageDraw
    im = Image.new("RGB", (128, 128), color)
    ImageDraw.Draw(im).rectangle([20, 20, 100, 100], fill=(240, 240, 240))
    im.save(path)


class TestCredentialUpload(unittest.TestCase):
    def test_only_explicit_rclone_config_is_included(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            config = home / ".config/rclone/rclone.conf"
            config.parent.mkdir(parents=True)
            config.write_text("[fixture]\n")
            for explicit, disabled, expected in ((False, False, False), (True, False, True), (True, True, False)):
                env = dict(os.environ, HOME=tmp, COLAB_RCLONE_CONF=str(config) if explicit else "",
                           COLAB_NO_RCLONE="1" if disabled else "0")
                # Load the module in isolation with fake upload and execution functions.
                check = """
import queue_ctl as q, tarfile
def inspect(name, path, dest):
    with tarfile.open(path) as bundle:
        assert ("rclone.conf" in bundle.getnames()) == %r
q.upload = inspect
q.rexec = lambda *args, **kwargs: None
q.upload_vm_bundle("fixture", "image")
""" % expected
                subprocess.run([sys.executable, "-c", check], cwd=PIPELINES, env=env, check=True)


class TestMakeJob(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="mp_mk_", dir="/tmp"))
        self.img1 = self.tmp / "src1.png"
        self.img2 = self.tmp / "src2.png"
        make_test_png(self.img1, (100, 120, 140))
        make_test_png(self.img2, (200, 80, 60))
        self.vid = self.tmp / "clip.mp4"
        self.vid.write_bytes(b"fake_mp4_bytes")
        self.aud = self.tmp / "voice.wav"
        self.aud.write_bytes(b"RIFF_fake_wav_bytes")

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_image_zimage_and_qwen_edit(self) -> None:
        batch = self.tmp / "B_img"
        rc = mj.main(["image", str(batch), "hero_card", "--prompt", "木雕小猫塔防插画", "--width", "1024", "--height", "1024", "--seeds", "11", "22"])
        self.assertEqual(rc, 0)
        j1 = json.loads((batch / "jobs" / "hero_card" / "job.json").read_text(encoding="utf-8"))
        self.assertEqual(j1["engine"], "zimage")
        self.assertEqual(j1["seeds"], [11, 22])

        # 传参考图自动推断为 qwen_edit
        rc2 = mj.main(["image", str(batch), "hero_edit", "--prompt", "把背景改成夜晚篝火", "--images", str(self.img1), str(self.img2)])
        self.assertEqual(rc2, 0)
        j2 = json.loads((batch / "jobs" / "hero_edit" / "job.json").read_text(encoding="utf-8"))
        self.assertEqual(j2["engine"], "qwen_edit")
        self.assertEqual(len(j2["images"]), 2)
        self.assertTrue((batch / "jobs" / "hero_edit" / j2["images"][0]).is_file())

        # 重复 id 必须拒绝覆盖
        with self.assertRaises(SystemExit):
            mj.main(["image", str(batch), "hero_card", "--prompt", "重复"])

    def test_video_h3_and_latentsync(self) -> None:
        batch = self.tmp / "B_vid"
        rc1 = mj.main(["video", str(batch), "shot_01", "--prompt", "镜头缓慢推近", "--first", str(self.img1), "--last", str(self.img2), "--sec", "4.5"])
        self.assertEqual(rc1, 0)
        j1 = json.loads((batch / "jobs" / "shot_01" / "job.json").read_text(encoding="utf-8"))
        self.assertEqual(j1["engine"], "h3")
        self.assertEqual(j1["first"], "first.png")
        self.assertEqual(j1["last"], "last.png")

        rc2 = mj.main(["video", str(batch), "shot_02_ls", "--video", str(self.vid), "--audio", str(self.aud)])
        self.assertEqual(rc2, 0)
        j2 = json.loads((batch / "jobs" / "shot_02_ls" / "job.json").read_text(encoding="utf-8"))
        self.assertEqual(j2["engine"], "latentsync")
        self.assertEqual(j2["files"], ["video_in.mp4", "audio_in.wav"])

    def test_audio_three_engines(self) -> None:
        batch = self.tmp / "B_aud"
        # cosyvoice3
        self.assertEqual(
            mj.main(["audio", str(batch), "l01_cosy", "--text", "三天不交房租就搬走", "--ref-audio", str(self.aud), "--ref-text", "参考音台词"]),
            0,
        )
        j1 = json.loads((batch / "jobs" / "l01_cosy" / "job.json").read_text(encoding="utf-8"))
        self.assertEqual(j1["engine"], "cosyvoice3")

        # voxcpm2
        self.assertEqual(
            mj.main(["audio", str(batch), "l01_vox", "--engine", "voxcpm2", "--text", "行，你狠。", "--ref-audio", str(self.aud), "--instruct", "压低声音咬牙"]),
            0,
        )
        j2 = json.loads((batch / "jobs" / "l01_vox" / "job.json").read_text(encoding="utf-8"))
        self.assertEqual(j2["engine"], "voxcpm2")

        # qwen3_tts VoiceDesign（无参考音自动走 qwen3_tts）
        self.assertEqual(
            mj.main(["audio", str(batch), "l02_qwen", "--text", "五千万全中了？！", "--instruct", "25岁青年男声，震惊颤抖"]),
            0,
        )
        j3 = json.loads((batch / "jobs" / "l02_qwen" / "job.json").read_text(encoding="utf-8"))
        self.assertEqual(j3["engine"], "qwen3_tts")
        self.assertIsNone(j3["ref_audio"])


class TestWorkerRuntimeAffinity(unittest.TestCase):
    def setUp(self) -> None:
        self.d = Path(tempfile.mkdtemp(prefix="mp_wr_", dir="/tmp"))
        self.orig = (wr.B, wr.Q, wr.RUN, wr.OUT, wr.FAIL, wr.INC)
        wr.B = str(self.d)
        wr.Q, wr.RUN, wr.OUT, wr.FAIL, wr.INC = (str(self.d / x) for x in ("queue", "running", "out", "failed", "incoming"))
        for p in (wr.Q, wr.RUN, wr.OUT, wr.FAIL, wr.INC):
            os.makedirs(p, exist_ok=True)

    def tearDown(self) -> None:
        wr.B, wr.Q, wr.RUN, wr.OUT, wr.FAIL, wr.INC = self.orig
        shutil.rmtree(self.d, ignore_errors=True)

    def test_prefer_current_engine_before_switching(self) -> None:
        rt = wr.WorkerRuntime(kind="audio")
        for idx, (jid, eng) in enumerate([("a1", "voxcpm2"), ("a2", "cosyvoice3"), ("a3", "cosyvoice3")]):
            jd = Path(wr.Q) / jid
            jd.mkdir()
            (jd / "enqueued_at").write_text(str(1000.0 + idx))
            (jd / "job.json").write_text(json.dumps({"id": jid, "engine": eng}))

        # 当前显存驻留 cosyvoice3 时，应先连续取出 a2、a3，最后再切去 a1
        self.assertEqual(rt.next_job(prefer_engine="cosyvoice3"), "a2")
        self.assertEqual(rt.next_job(prefer_engine="cosyvoice3"), "a3")
        self.assertEqual(rt.next_job(prefer_engine="cosyvoice3"), "a1")
        self.assertIsNone(rt.next_job(prefer_engine="cosyvoice3"))


class TestMultiMachineFleet(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="mp_fleet_", dir="/tmp"))
        self.saved = {k: getattr(qc, k) for k in ("list_sessions", "usage", "colab", "rexec", "upload", "download", "time")}
        qc.time = types.SimpleNamespace(time=time.time, sleep=lambda _s: None, strftime=time.strftime, localtime=time.localtime)
        for fp in TMP_RUN.glob("*"):
            if fp.is_file():
                fp.unlink()

    def tearDown(self) -> None:
        for k, v in self.saved.items():
            setattr(qc, k, v)
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_multi_machine_up_push_status_pull_down(self) -> None:
        """模拟 3 台机器多开（image-1, image-2, image-3）：并发开机 → 6 件任务自动分片入队 → 状态汇总 → 统一拉回拼 sheet.png → 并发关机。"""
        active_sessions: list = []
        vm_queues: dict = {}

        def fake_list_sessions():
            return list(active_sessions), ""

        def fake_usage():
            return {"balance": 980.5, "rate": 1.94 * len(active_sessions), "assignments": len(active_sessions)}

        def fake_colab(args, timeout=180, check=True, marker=None):
            if args[0] == "new":
                s = args[args.index("-s") + 1]
                active_sessions.append(s)
                vm_queues[s] = {"queue": [], "running": [], "out": [], "failed": [], "batches": {}, "engine": None}
                return qc.Result(0, "Session READY\n", "")
            if args[0] == "stop":
                s = args[args.index("-s") + 1]
                if s in active_sessions:
                    active_sessions.remove(s)
                return qc.Result(0, "Stopped\n", "")
            return qc.Result(0, "", "")

        def fake_upload(name, local, remote, timeout=600):
            pass

        def fake_rexec(name, py_code, timeout=90, tries=3):
            st = vm_queues.setdefault(name, {"queue": [], "running": [], "out": [], "failed": [], "batches": {}, "engine": "zimage"})
            if "cq_bundle.tar" in py_code:
                return {"ok": True, "files": ["setup_vm.sh", "queue_worker.py"]}
            if "'setup_alive':" in py_code:
                return {
                    "gpu": "NVIDIA L4, 23034 MiB",
                    "ready": {"kind": "image", "seconds": 45, "engines": ["zimage", "qwen_edit"]},
                    "setup_alive": False,
                    "worker_alive": True,
                    "created": str(time.time()),
                }
            if "'tar': dst" in py_code:
                m_line = py_code.splitlines()[1]
                args_obj = json.loads(json.loads(m_line.split("ARGS = json.loads(", 1)[1][:-1]))
                return {"tar": f"/content/pull/out__{args_obj['id']}.tar", "bytes": 4096, "files": ["done.json", "seed1.png", "seed1_preview.jpg"]}
            if "os.rename(inc, '/content/queue/' + jid)" in py_code:
                m_line = py_code.splitlines()[1]
                args_obj = json.loads(json.loads(m_line.split("ARGS = json.loads(", 1)[1][:-1]))
                key = args_obj["id"]
                st["queue"].append(key)
                st["batches"][key] = args_obj["batch"]
                return {"ok": True, "id": key, "queued": len(st["queue"])}
            if "assert p.startswith('/content/pull/')" in py_code:
                return {"ok": True}
            # R_LIST
            now = time.time()
            return {
                "incoming": [],
                "queue": list(st["queue"]),
                "running": list(st["running"]),
                "out": list(st["out"]),
                "failed": list(st["failed"]),
                "now": now,
                "hb": {"ts": now, "state": "idle", "engine": st["engine"], "idle_since": now, "main_ts": now, "load_s": 4.2, "jobs_done": len(st["out"]), "jobs_failed": 0},
                "hb_age": 1.0,
                "worker_pid": 501,
                "worker_alive": True,
                "ready": {"kind": "image", "seconds": 45, "engines": ["zimage", "qwen_edit"]},
                "created": now - 120,
                "boot_id": f"boot-{name}",
                "batches": dict(st["batches"]),
                "gpu": "NVIDIA L4, 23034 MiB",
            }

        qc.list_sessions = fake_list_sessions
        qc.usage = fake_usage
        qc.colab = fake_colab
        qc.upload = fake_upload
        qc.rexec = fake_rexec

        # 1. 多开 3 台机器
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc_up = qc.main(["--kind", "image", "--machines", "3", "up", "--gpu", "L4", "--engine", "both"])
        self.assertEqual(rc_up, 0, buf.getvalue())
        self.assertEqual(sorted(active_sessions), ["image-1", "image-2", "image-3"])

        # 2. 造 6 件生图任务，验证推入 3 台机器时每台均匀分到 2 件
        batch = self.tmp / "B_multi_img"
        for i in range(1, 7):
            mj.main(["image", str(batch), f"item_{i:02d}", "--prompt", f"测试画面 {i}", "--seeds", "1"])

        buf_push = io.StringIO()
        with redirect_stdout(buf_push):
            rc_push = qc.main(["--kind", "image", "--machines", "3", "push", str(batch)])
        self.assertEqual(rc_push, 0, buf_push.getvalue())
        for s in ("image-1", "image-2", "image-3"):
            self.assertEqual(len(vm_queues[s]["queue"]), 2, f"{s} 应均匀分到 2 件")
        # 确认 .sessions.json 自动保存了集群列表
        saved_sess = qc.read_batch_sessions(batch)
        self.assertEqual(saved_sess, ["image-1", "image-2", "image-3"])

        # 3. 模拟全部跑完（queue -> out），不传 --machines 仅凭 batch 的 .sessions.json 查 status 与 pull
        for s in ("image-1", "image-2", "image-3"):
            vm_queues[s]["out"] = vm_queues[s]["queue"]
            vm_queues[s]["queue"] = []

        buf_st = io.StringIO()
        with redirect_stdout(buf_st):
            rc_st = qc.main(["--kind", "image", "status", "--batch", str(batch)])
        self.assertEqual(rc_st, 0)
        self.assertIn("集群 3/3 台｜排队 0｜在跑 0｜做完 6｜失败 0", buf_st.getvalue())

        def fake_download(name, remote, local, timeout=900):
            # remote = /content/pull/out__item_XX--hash.tar
            key = remote.split("out__", 1)[1][:-4]
            jid = qc.key_id(key)
            td = Path(tempfile.mkdtemp(dir=str(self.tmp)))
            png = td / "seed1.png"
            pv = td / "seed1_preview.jpg"
            make_test_png(png)
            make_test_png(pv)
            done = {
                "id": jid,
                "batch": batch.name,
                "kind": "image",
                "engine": "zimage",
                "ok": True,
                "seeds": [{"seed": 1, "ok": True, "file": "seed1.png", "width": 128, "height": 128}],
            }
            (td / "done.json").write_text(json.dumps(done), encoding="utf-8")
            with tarfile.open(local, "w") as tf:
                for fn in ("done.json", "seed1.png", "seed1_preview.jpg"):
                    tf.add(str(td / fn), arcname=fn)
            shutil.rmtree(td, ignore_errors=True)

        qc.download = fake_download
        buf_pull = io.StringIO()
        with redirect_stdout(buf_pull):
            rc_pull = qc.main(["--kind", "image", "pull", str(batch)])
        self.assertEqual(rc_pull, 0, buf_pull.getvalue())
        self.assertTrue((batch / "sheet.png").is_file(), "应自动拼出总表 sheet.png")
        manifest = json.loads((batch / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["done_count"], 6)

        # 4. 凭 batch 自动并发关掉全部 3 台机器
        buf_down = io.StringIO()
        with redirect_stdout(buf_down):
            rc_down = qc.main(["--kind", "image", "down", "--batch", str(batch)])
        self.assertEqual(rc_down, 0, buf_down.getvalue())
        self.assertEqual(active_sessions, [])

    def test_max_machines_guardrail(self) -> None:
        qc.list_sessions = lambda: (["trellis", "audio", "video"], "")
        qc.usage = lambda: {"balance": 500.0, "rate": 5.8, "assignments": 3}
        # 已开 3 台，再开 1 台但设 --max-machines 3 应拒绝开机
        with redirect_stdout(io.StringIO()):
            rc = qc.main(["--kind", "image", "up", "--max-machines", "3"])
        self.assertEqual(rc, 1)


FAKE_COLAB_FLEET_GUARD = r'''#!/bin/bash
case "$1" in
  sessions) printf '[mpimg-1] wss://x | Hardware: L4 | Shape: s\n[mpimg-2] wss://y | Hardware: L4 | Shape: s\n' ;;
  usage) printf 'balance: 200.0\nrate: 3.88\nassignments: 2\n' ;;
  exec) now=$(date +%s); printf '__CQ__{"incoming": [], "queue": [], "running": [], "out": [], "failed": [], "hb": {"ts": %s, "state": "idle", "engine": "zimage", "idle_since": %s, "main_ts": %s}, "hb_age": 1, "worker_alive": true, "worker_pid": 1, "boot_id": "b", "batches": {}}\n' $now $now $now ;;
  *) echo "fake $*" ;;
esac
'''


@unittest.skipUnless(sys.platform == "darwin" and shutil.which("launchctl"), "仅在 macOS 测 launchd 多机看门狗")
class TestLaunchdFleetGuard(unittest.TestCase):
    def setUp(self) -> None:
        self.run_dir = Path(tempfile.mkdtemp(prefix="mp_lrun_", dir="/tmp"))
        self.bin_dir = Path(tempfile.mkdtemp(prefix="mp_lbin_", dir="/tmp"))
        (self.bin_dir / "colab").write_text(FAKE_COLAB_FLEET_GUARD)
        (self.bin_dir / "colab").chmod(0o755)
        self.env = dict(os.environ, CQ_RUN_DIR=str(self.run_dir), COLAB_BIN=str(self.bin_dir / "colab"))
        self.env.pop("CQ_GUARD_MODE", None)

    def ctl(self, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run(
            ["/usr/bin/python3", str(PIPELINES / "queue_ctl.py")] + list(args),
            env=self.env, capture_output=True, text=True, timeout=60,
        )

    def tearDown(self) -> None:
        self.ctl("--kind", "image", "--sessions", "mpimg-1,mpimg-2", "guard-stop")
        for s in ("mpimg-1", "mpimg-2"):
            subprocess.run(["launchctl", "bootout", f"gui/{os.getuid()}/org.ai-team.cq.guard.{s}"], capture_output=True)
        shutil.rmtree(self.run_dir, ignore_errors=True)
        shutil.rmtree(self.bin_dir, ignore_errors=True)

    def test_multi_machine_guard_start_and_selective_stop(self) -> None:
        r = self.ctl("--kind", "image", "-s", "mpimg", "--machines", "2", "guard-start", "--interval-sec", "30")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        p1 = int((self.run_dir / "guard_mpimg-1.pid").read_text())
        p2 = int((self.run_dir / "guard_mpimg-2.pid").read_text())
        self.assertNotEqual(p1, p2)
        self.assertTrue((self.run_dir / "code_mpimg-1" / "common" / "worker_runtime.py").is_file())
        self.assertTrue((self.run_dir / "code_mpimg-1" / "image" / "queue_worker.py").is_file())

        # 只停 mpimg-1，mpimg-2 应继续存活
        r_stop1 = self.ctl("--kind", "image", "-s", "mpimg-1", "guard-stop")
        self.assertEqual(r_stop1.returncode, 0, r_stop1.stdout + r_stop1.stderr)
        time.sleep(0.5)
        self.assertFalse(qc.pid_alive(p1))
        self.assertTrue(qc.pid_alive(p2))


class TestGpuAliasMatching(unittest.TestCase):
    def test_gpu_matches_handles_g4_blackwell(self) -> None:
        self.assertTrue(qc._gpu_matches("G4", "NVIDIA RTX PRO 6000 Blackwell Server Edition, 97887 MiB"))
        self.assertFalse(qc._gpu_matches("G4", "NVIDIA A100-SXM4-40GB, 40960 MiB"))
        self.assertTrue(qc._gpu_matches("L4", "NVIDIA L4, 23034 MiB"))
        self.assertFalse(qc._gpu_matches("L4", "NVIDIA RTX PRO 6000 Blackwell Server Edition, 97887 MiB"))


class TestSetupProgress(unittest.TestCase):
    def test_fmt_rclone_progress(self) -> None:
        line = "2026/11/20 17:41:58 NOTICE:     8.252 GiB / 38.055 GiB, 22%, 295.895 MiB/s, ETA 1m43s"
        self.assertEqual(
            qc.fmt_rclone_progress(line),
            "下载权重 8.252 GiB / 38.055 GiB（22%），295.895 MiB/s，约剩 1m43s",
        )
        early = "2026/11/20 17:40:52 NOTICE:   993.875 MiB / 38.055 GiB, -, 0 B/s, ETA - (xfr#1/7)"
        self.assertEqual(qc.fmt_rclone_progress(early), "下载权重 993.875 MiB / 38.055 GiB，0 B/s")
        self.assertIsNone(qc.fmt_rclone_progress("=== STEP 3/3 同步生图权重 ==="))
        self.assertIsNone(qc.fmt_rclone_progress(None))

    def _poll(self, log_text: str) -> dict:
        with tempfile.TemporaryDirectory() as td:
            log = Path(td) / "setup.log"
            log.write_text(log_text, encoding="utf-8")
            snippet = qc.R_SETUP_POLL.replace("/content/setup.log", str(log)).replace(
                "/content/READY", str(Path(td) / "READY")
            )
            buf = io.StringIO()
            with redirect_stdout(buf):
                exec(qc.code(snippet, {"n": 5}), {})
            out = buf.getvalue()
            return json.loads(out[out.index("__CQ__") + len("__CQ__"):])

    def test_setup_poll_reports_progress_of_current_step_only(self) -> None:
        stats = "2026/11/20 17:41:58 NOTICE:     8.252 GiB / 38.055 GiB, 22%, 295.895 MiB/s, ETA 1m43s\n"
        r = self._poll("=== STEP 2/3 env ===\n" + stats + "=== STEP 3/3 weights ===\nsome line\n" + stats)
        self.assertEqual(r["step"], "=== STEP 3/3 weights ===")
        self.assertIn("8.252 GiB", r["progress"])
        # 新步骤开始后，上一步的进度不能冒出来
        r = self._poll("=== STEP 3/3 weights ===\n" + stats + "=== STEP 4/4 next ===\nhello\n")
        self.assertIsNone(r["progress"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
