# -*- coding: utf-8 -*-
"""CQ2 本地测试：up 的 --max-machines。跑法：cd 建模流水线/tests && /usr/bin/python3 -m unittest -v test_cq2"""
import os, sys, tempfile, types, unittest
from pathlib import Path
PIPE = Path(__file__).resolve().parent.parent
os.environ["CQ_RUN_DIR"] = tempfile.mkdtemp(prefix="cq2_run_", dir="/tmp")
sys.path.insert(0, str(PIPE)); sys.path.insert(0, str(PIPE / "colab"))
import colab_queue as cq  # noqa: E402


class Reached(Exception):
    pass


class T(unittest.TestCase):
    def setUp(self):
        self.o = (cq.list_sessions, cq.usage)
        def boom():
            raise Reached()
        cq.usage = boom  # 过了拒绝检查，下一步就是查余额；到这里说明放行

    def tearDown(self):
        cq.list_sessions, cq.usage = self.o

    def run_up(self, names, **kw):
        cq.list_sessions = lambda: (names, "")
        a = types.SimpleNamespace(session="cq2c", gpu="L4", setup_timeout_min=60, load_timeout_min=25)
        a.__dict__.update(kw)
        cq.cmd_up(a)

    def test_default_rejects_when_one_open(self):
        with self.assertRaises(cq.CQError):
            self.run_up(["cq2a"])

    def test_max3_allows_with_two_open(self):
        with self.assertRaises(Reached):
            self.run_up(["cq2a", "cq2b"], max_machines=3)

    def test_max3_rejects_with_three_open(self):
        with self.assertRaises(cq.CQError) as c:
            self.run_up(["cq2a", "cq2b", "cq2x"], max_machines=3)
        self.assertIn("3", str(c.exception))

    def test_cli_default_is_1(self):
        src = (PIPE / "colab_queue.py").read_text(encoding="utf-8")
        self.assertIn('"--max-machines", type=int, default=1', src)


if __name__ == "__main__":
    unittest.main(verbosity=2)
