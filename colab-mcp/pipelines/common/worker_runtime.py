# -*- coding: utf-8 -*-
"""Colab VM 通用排队工人运行时底座（供 image / video / audio 工人共用）。

队列目录协议与 trellis 完全一致，方便 guard / status / pull 统一处理：
  /content/incoming/<key>/  上传解压临时目录
  /content/queue/<key>/     待处理队列（key = <id>--<batch_sha1_8>）
  /content/running/<key>/   当前正在处理
  /content/out/<key>/       处理成功（含产物 + done.json + log.txt）
  /content/failed/<key>/    处理失败（含 fail.json + log.txt，单件失败不阻塞队列）
  /content/heartbeat.json   每 20 秒更新一次心跳（主线程进度、当前引擎、显存、队列计数）
  /content/worker.stop      优雅停机信号（做完当前件后退出，绝不强杀）
"""
from __future__ import annotations

import fcntl
import gc
import json
import os
import re
import subprocess
import sys
import threading
import time
import traceback
from typing import Any, Callable, Dict, Optional

for _k in ("HF_TOKEN", "HUGGING_FACE_HUB_TOKEN", "HUGGINGFACE_HUB_TOKEN"):
    os.environ.pop(_k, None)
os.environ.setdefault("HF_HUB_DISABLE_IMPLICIT_TOKEN", "1")
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")

B = "/content"
Q, RUN, OUT, FAIL, INC = (os.path.join(B, d) for d in ("queue", "running", "out", "failed", "incoming"))
HB = os.path.join(B, "heartbeat.json")
STOP = os.path.join(B, "worker.stop")
BATCH_SEP = "--"
ID_KEY_RE = re.compile(r"^[a-z0-9_]+(--[0-9a-f]{8})?$")
MAX_ATTEMPTS = 2
HB_EVERY = 20


class JobError(Exception):
    """输入数据或参数有误（非工人崩溃）。"""


def ts(t: Optional[float] = None) -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(t or time.time()))


def log(msg: str) -> None:
    print(f"{ts()} {msg}", flush=True)


def write_json(path: str, obj: Any) -> None:
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


def read_int(path: str, default: int = 0) -> int:
    try:
        return int(open(path).read().strip())
    except Exception:
        return default


def count_dir(d: str) -> int:
    try:
        return sum(1 for x in os.listdir(d) if os.path.isdir(os.path.join(d, x)))
    except FileNotFoundError:
        return 0


def query_gpu_smi() -> Dict[str, Any]:
    """用 nvidia-smi 拿显存（主进程不必 import torch，方便多虚拟环境子进程架构）。"""
    try:
        r = subprocess.run(
            ["nvidia-smi", "--query-gpu=name,memory.used,memory.total", "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=10,
        )
        if r.returncode == 0 and r.stdout.strip():
            parts = [x.strip() for x in r.stdout.splitlines()[0].split(",")]
            if len(parts) >= 3:
                return {
                    "gpu_name": parts[0],
                    "gpu_used_mb": int(float(parts[1])),
                    "gpu_total_mb": int(float(parts[2])),
                }
    except Exception:
        pass
    return {}


def is_cuda_broken(e: BaseException) -> bool:
    m = repr(e)
    return (
        any(k in m for k in ("CUDA error", "illegal memory access", "CUBLAS_STATUS", "cuDNN error", "device-side assert"))
        and "out of memory" not in m.lower()
    )


class JobLog:
    def __init__(self, path: str, jid: str) -> None:
        self.path = path
        self.f = open(path, "a", encoding="utf-8")
        self.jid = jid

    def _write(self, text: str) -> None:
        try:
            if self.f.closed:
                self.f = open(self.path, "a", encoding="utf-8")
            self.f.write(text + "\n")
            self.f.flush()
        except Exception:
            traceback.print_exc()

    def log(self, msg: str) -> None:
        self._write(f"{ts()} {msg}")
        print(f"{ts()} [{self.jid}] {msg}", flush=True)

    def raw(self, text: str) -> None:
        self._write(text.rstrip())
        print(text.rstrip(), flush=True)

    def close(self) -> None:
        try:
            self.f.close()
        except Exception:
            pass


class WorkerRuntime:
    def __init__(self, kind: str, version: str = "mp-1") -> None:
        self.kind = kind
        self.version = version
        self._lock = threading.Lock()
        self._hb_lock = threading.Lock()
        now = time.time()
        self._state: Dict[str, Any] = {
            "kind": kind,
            "state": "starting",
            "engine": None,
            "current": None,
            "seed": None,
            "job_started": None,
            "seed_started": None,
            "loading_started": None,
            "main_ts": now,
            "idle_since": now,
            "jobs_done": 0,
            "jobs_failed": 0,
            "started": now,
            "last_error": None,
            "load_s": 0.0,
        }

    def set_state(self, **kw: Any) -> None:
        with self._lock:
            self._state.update(kw)

    def bump(self, key: str) -> None:
        with self._lock:
            self._state[key] = self._state.get(key, 0) + 1

    def write_hb(self) -> None:
        try:
            with self._lock:
                s = dict(self._state)
            now = time.time()
            s.update({
                "ts": now,
                "time": ts(now),
                "pid": os.getpid(),
                "version": self.version,
                "model": f"{self.kind}:{s.get('engine') or 'ready'}",
                "queued": count_dir(Q),
                "running": count_dir(RUN),
                "done": count_dir(OUT),
                "failed": count_dir(FAIL),
            })
            s.update(query_gpu_smi())
            with self._hb_lock:
                write_json(HB, s)
        except Exception:
            traceback.print_exc()

    def _hb_loop(self) -> None:
        while True:
            self.write_hb()
            time.sleep(HB_EVERY)

    def move_to(self, d: str, base: str, jid: str) -> str:
        dest = os.path.join(base, jid)
        if os.path.exists(dest):
            dest = f"{dest}_{time.strftime('%m%d%H%M%S')}"
        os.rename(d, dest)
        return dest

    def recover_running(self) -> None:
        for jid in sorted(os.listdir(RUN)):
            d = os.path.join(RUN, jid)
            if not os.path.isdir(d):
                continue
            n = read_int(os.path.join(d, "attempts"))
            if n >= MAX_ATTEMPTS:
                with open(os.path.join(d, "log.txt"), "a", encoding="utf-8") as f:
                    f.write(f"{ts()} 工人处理该件时异常中断 {n} 次，判为失败\n")
                write_json(os.path.join(d, "fail.json"), {
                    "id": jid.split(BATCH_SEP, 1)[0],
                    "key": jid,
                    "ok": False,
                    "error": f"工人处理该件时异常中断 {n} 次",
                })
                self.move_to(d, FAIL, jid)
                log(f"{jid}：中断满 {n} 次，移入 failed/")
            else:
                self.move_to(d, Q, jid)
                log(f"{jid}：上次未完成（已试 {n} 次），放回队列重试")

    def peek_engine(self, job_dir: str) -> Optional[str]:
        try:
            with open(os.path.join(job_dir, "job.json"), encoding="utf-8") as f:
                return json.load(f).get("engine")
        except Exception:
            return None

    def next_job(self, prefer_engine: Optional[str] = None) -> Optional[str]:
        """优先取与当前已加载引擎相同的件，避免多引擎混排时反复卸载重装模型。"""
        items = []
        for n in os.listdir(Q):
            p = os.path.join(Q, n)
            if not os.path.isdir(p):
                continue
            try:
                with open(os.path.join(p, "enqueued_at"), encoding="utf-8") as ef:
                    t = float(ef.read())
            except Exception:
                t = os.stat(p).st_ctime
            eng = self.peek_engine(p)
            same_rank = 0 if (prefer_engine and eng == prefer_engine) else 1
            items.append((same_rank, t, n))
        for _, _, n in sorted(items):
            try:
                os.rename(os.path.join(Q, n), os.path.join(RUN, n))
                return n
            except OSError:
                continue
        return None

    def read_job_json(self, d: str, jid: str) -> Dict[str, Any]:
        try:
            with open(os.path.join(d, "job.json"), encoding="utf-8") as f:
                job = json.load(f)
        except Exception as e:
            raise JobError(f"job.json 读取失败：{e!r}")
        raw_id = jid.split(BATCH_SEP, 1)[0]
        if not ID_KEY_RE.match(jid) or job.get("id") != raw_id:
            raise JobError(f"id 不匹配：目录 {jid}，job.json 为 {job.get('id')!r}")
        return job

    def serve(
        self,
        process_fn: Callable[["WorkerRuntime", str, Dict[str, Any], JobLog], Dict[str, Any]],
        startup_fn: Optional[Callable[["WorkerRuntime"], None]] = None,
        shutdown_fn: Optional[Callable[[], None]] = None,
    ) -> int:
        for d in (Q, RUN, OUT, FAIL, INC):
            os.makedirs(d, exist_ok=True)
        lf = open(os.path.join(B, "worker.lock"), "w")
        try:
            fcntl.flock(lf, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            log("已有工人在持有 /content/worker.lock，本进程退出")
            return 0
        with open(os.path.join(B, "worker.pid"), "w") as f:
            f.write(str(os.getpid()))
        if os.path.exists(STOP):
            os.remove(STOP)

        log(f"[{self.kind}] 队列工人启动 pid={os.getpid()} version={self.version}")
        self.recover_running()
        self.set_state(state="loading", loading_started=time.time(), main_ts=time.time())
        threading.Thread(target=self._hb_loop, daemon=True).start()

        t0 = time.time()
        try:
            if startup_fn:
                startup_fn(self)
        except Exception as e:
            log("初始化失败：\n" + traceback.format_exc())
            self.set_state(state="dead", last_error=f"初始化失败：{e!r}"[:500])
            self.write_hb()
            return 1

        load_s = round(time.time() - t0, 1)
        self.set_state(state="idle", idle_since=time.time(), load_s=load_s, loading_started=None, main_ts=time.time())
        self.write_hb()
        log(f"[{self.kind}] 工人就绪（用时 {load_s}s）")

        try:
            while True:
                self.set_state(main_ts=time.time())
                if os.path.exists(STOP):
                    log("检测到 /content/worker.stop，优雅退出")
                    self.set_state(state="stopped")
                    self.write_hb()
                    return 0
                with self._lock:
                    cur_eng = self._state.get("engine")
                jid = self.next_job(prefer_engine=cur_eng)
                if not jid:
                    time.sleep(2)
                    continue
                log(f"开始处理 {jid}（队列剩余 {count_dir(Q)} 件）")
                broken = self._run_one(jid, process_fn)
                if broken:
                    log("检测到 CUDA 上下文损坏，工人退出等待自动拉起")
                    self.set_state(state="dead", last_error="CUDA 上下文损坏，等待自动重启")
                    self.write_hb()
                    return 3
        finally:
            if shutdown_fn:
                try:
                    shutdown_fn()
                except Exception:
                    traceback.print_exc()

    def _run_one(
        self,
        jid: str,
        process_fn: Callable[["WorkerRuntime", str, Dict[str, Any], JobLog], Dict[str, Any]],
    ) -> bool:
        d = os.path.join(RUN, jid)
        jl = JobLog(os.path.join(d, "log.txt"), jid)
        attempts = read_int(os.path.join(d, "attempts")) + 1
        with open(os.path.join(d, "attempts"), "w") as f:
            f.write(str(attempts))
        t_job = time.time()
        self.set_state(state="running", current=jid, seed=None, job_started=t_job, seed_started=None, main_ts=t_job)
        self.write_hb()

        base_res: Dict[str, Any] = {
            "id": jid.split(BATCH_SEP, 1)[0],
            "key": jid,
            "kind": self.kind,
            "ok": False,
            "worker_version": self.version,
            "attempt": attempts,
            "started": ts(t_job),
        }
        try:
            base_res["batch"] = open(os.path.join(d, "batch.txt"), encoding="utf-8").read().strip()
        except Exception:
            pass
        smi = query_gpu_smi()
        if smi.get("gpu_name"):
            base_res["gpu"] = smi["gpu_name"]

        cuda_broken = False
        try:
            job = self.read_job_json(d, jid)
            out_info = process_fn(self, d, job, jl)
            base_res.update(out_info or {})
            if "ok" not in (out_info or {}):
                base_res["ok"] = True
            base_res["finished"] = ts()
            base_res["total_s"] = round(time.time() - t_job, 1)
            write_json(os.path.join(d, "done.json"), base_res)
            jl.log(f"完成：用时 {base_res['total_s']}s")
            jl.close()
            self.move_to(d, OUT, jid)
            self.bump("jobs_done")
        except Exception as e:
            jl.log(f"失败：{e}" if isinstance(e, JobError) else f"失败：{e!r}")
            jl.raw(traceback.format_exc())
            base_res["ok"] = False
            base_res["error"] = str(e) if isinstance(e, JobError) else repr(e)
            base_res["finished"] = ts()
            base_res["total_s"] = round(time.time() - t_job, 1)
            try:
                write_json(os.path.join(d, "fail.json"), base_res)
            except Exception:
                traceback.print_exc()
            jl.close()
            try:
                self.move_to(d, FAIL, jid)
            except Exception:
                traceback.print_exc()
            self.bump("jobs_failed")
            self.set_state(last_error=f"{jid}：{base_res['error'][:300]}")
            if is_cuda_broken(e):
                cuda_broken = True
        finally:
            gc.collect()
            self.set_state(
                state="idle",
                current=None,
                seed=None,
                job_started=None,
                seed_started=None,
                idle_since=time.time(),
                main_ts=time.time(),
            )
            self.write_hb()
        return cuda_broken
