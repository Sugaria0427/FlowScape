"""FlowScape 网关：FastAPI 应用。

  WebSocket /ws              实时推送：头部（时钟/倍速/进程）、事件流、快照；也接受 ctl 命令
  POST /api/ctl              控制命令 → 守护进程 Unix 域套接字
  GET/POST /api/daemon/*     启动 / 停止 / 查询守护进程
  GET  /api/meta             场景、策略、集群布局、课题组画像
  GET  /api/replay           离线回放（直接跑一次仿真，返回事件流与轨迹）
  POST /api/lab/run 等       批量实验
  /                          前端构建产物（web/dist）
启动：uv run --project gateway uvicorn gateway.app:app --port 8765
"""

from __future__ import annotations

import asyncio
import fcntl
import os
import signal
import subprocess
import time
from collections import deque
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from . import control_client, lab_api
from .config import DAEMON_BIN, ENGINE_DIR, RUN_DIR, WEB_DIST
from .shm_reader import ShmReader, load_layout

RECENT_EVENTS = 600


class Hub:
    """共享内存轮询 + WebSocket 广播。"""

    def __init__(self):
        self.reader: ShmReader | None = None
        self.clients: set[WebSocket] = set()
        self.hdr: dict | None = None
        self.snaps: dict[int, dict] = {}
        self.recent: dict[int, deque] = {}
        # 每个引擎的指标历史（按仿真时间抽样），新连上的页面据此补全走势图
        self.series: dict[int, deque] = {}
        self.dropped = 0
        self._last_attach = 0.0
        self._last_hdr = 0.0

    def ensure_reader(self) -> None:
        if self.reader is None and DAEMON_BIN.exists():
            self.reader = ShmReader(load_layout(DAEMON_BIN))

    async def broadcast(self, msg: dict) -> None:
        dead = []
        for ws in list(self.clients):
            try:
                await ws.send_json(msg)
            except Exception:  # noqa: BLE001 —— 客户端断开
                dead.append(ws)
        for ws in dead:
            self.clients.discard(ws)

    def init_message(self) -> dict:
        return {"type": "init", "hdr": self.hdr, "snaps": self.snaps,
                "events": {e: list(q) for e, q in self.recent.items()},
                "series": {e: list(q) for e, q in self.series.items()}, "online": self.hdr is not None}

    def _sample(self, e: int, snap: dict) -> None:
        q = self.series.setdefault(e, deque(maxlen=SERIES_MAX))
        if q and snap["t"] < q[-1]["t"]:
            q.clear()  # 仿真时钟倒退：守护进程换了一轮，旧历史作废
        if not q or snap["t"] - q[-1]["t"] >= SERIES_STEP_S:
            q.append(series_sample(snap))

    async def pump(self) -> None:
        while True:
            try:
                await self._step()
            except Exception as e:  # noqa: BLE001 —— 轮询永不退出
                print("pump error:", repr(e))
            await asyncio.sleep(0.05)

    async def _step(self) -> None:
        self.ensure_reader()
        r = self.reader
        if r is None:
            return
        now = time.monotonic()
        if not r.attached or now - self._last_attach > 2.0:
            was = r.attached
            self._last_attach = now
            if not r.attach():
                if was or self.hdr is not None:
                    self.hdr, self.snaps, self.recent, self.series = None, {}, {}, {}
                    await self.broadcast({"type": "offline"})
                return
            if not was:
                self.snaps, self.recent, self.series = {}, {}, {}
                await self.broadcast({"type": "online"})
        hdr = r.header()
        if hdr is None:
            return
        if hdr["daemon_pid"] and not _pid_alive(hdr["daemon_pid"]):
            r.detach()  # 守护进程被 kill -9，共享内存残留：视为离线
            self.hdr = None
            await self.broadcast({"type": "offline"})
            return
        self.hdr = hdr
        if now - self._last_hdr > 0.2:
            self._last_hdr = now
            await self.broadcast({"type": "hdr", "hdr": hdr})
        for e in range(hdr["n_engines"]):
            evs, dropped = r.read_events(e)
            self.dropped += dropped
            evs = [x for x in evs if x.get("k") == "ev"]
            if evs:
                q = self.recent.setdefault(e, deque(maxlen=RECENT_EVENTS))
                q.extend(evs)
                await self.broadcast({"type": "events", "e": e, "items": evs})
            snap = r.read_snapshot(e)
            if snap is not None:
                self.snaps[e] = snap
                self._sample(e, snap)
                await self.broadcast({"type": "snap", "e": e, "data": snap})


SERIES_STEP_S = 300  # 每 5 分钟仿真时间留一个样本
SERIES_MAX = 2016  # 7 天


def series_sample(snap: dict) -> dict:
    """快照里画走势图要用的部分，字段与前端 TimeSample 对应"""
    k = snap.get("kpi", {})
    return {"t": snap["t"], "util": k.get("util", 0), "eff_util": k.get("eff_util", 0), "queue": k.get("queue", 0),
            "running": k.get("running", 0),
            "groups": {gid: {"held": g.get("held", 0), "pending": g.get("pending_jobs", 0)} for gid, g in snap.get("groups", {}).items()}}


def _pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


hub = Hub()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    task = asyncio.create_task(hub.pump())
    yield
    task.cancel()


app = FastAPI(title="FlowScape Gateway", lifespan=lifespan)
app.add_middleware(GZipMiddleware, minimum_size=2048)


# ------------------------------------------------------------ WebSocket


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket):
    await ws.accept()
    hub.clients.add(ws)
    await ws.send_json(hub.init_message())
    try:
        while True:
            msg = await ws.receive_json()
            if msg.get("type") == "ctl":
                try:
                    resp = await control_client.send(RUN_DIR, str(msg.get("cmd", "")))
                    await ws.send_json({"type": "ctl_result", "ok": resp.startswith("OK"), "resp": resp,
                                        "req": msg.get("req")})
                except control_client.ControlError as e:
                    await ws.send_json({"type": "ctl_result", "ok": False, "resp": str(e), "req": msg.get("req")})
    except WebSocketDisconnect:
        pass
    finally:
        hub.clients.discard(ws)


# ------------------------------------------------------------ 控制与守护进程


class CtlReq(BaseModel):
    cmd: str


@app.post("/api/ctl")
async def api_ctl(req: CtlReq):
    try:
        resp = await control_client.send(RUN_DIR, req.cmd)
    except control_client.ControlError as e:
        raise HTTPException(400, str(e)) from e
    return {"ok": resp.startswith("OK"), "resp": resp}


class StartReq(BaseModel):
    scenario: str = "baseline_day"
    policies: list[str] = Field(default_factory=lambda: ["hcfs"])
    speed: float = 120
    seed: int = 1
    start_hour: float = 8


@app.get("/api/daemon/status")
async def daemon_status():
    return {"online": hub.hdr is not None, "hdr": hub.hdr, "run_dir": str(RUN_DIR), "dropped_events": hub.dropped,
            "daemon_built": DAEMON_BIN.exists()}


@app.post("/api/daemon/start")
async def daemon_start(req: StartReq):
    if hub.hdr is not None or running_daemon_pid() is not None:
        raise HTTPException(409, "守护进程已在运行")
    if not DAEMON_BIN.exists():
        raise HTTPException(500, f"未找到 {DAEMON_BIN}，请先 make -C daemon")
    known = {p["name"] for p in lab_api.presets_meta()}
    if not req.policies or len(req.policies) > 2 or not all(p in known for p in req.policies):
        raise HTTPException(400, "策略无效（1~2 个预设名）")
    if req.scenario not in {s["name"] for s in lab_api.scenarios_meta()}:
        raise HTTPException(400, "场景无效")
    RUN_DIR.mkdir(parents=True, exist_ok=True)
    cmd = [str(DAEMON_BIN), "-r", str(RUN_DIR), "-e", str(ENGINE_DIR), "-s", req.scenario, "-p",
           ",".join(req.policies), "-x", str(req.speed), "-S", str(req.seed), "-H", str(req.start_hour)]
    proc = await asyncio.create_subprocess_exec(*cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    out, err = await proc.communicate()
    if proc.returncode != 0:
        raise HTTPException(500, (err or out).decode("utf-8", "replace"))
    hub._last_attach = 0.0
    return {"ok": True, "msg": out.decode("utf-8", "replace").strip()}


def running_daemon_pid() -> int | None:
    """PID 文件被 flock 锁着才说明守护进程真在运行。

    守护进程被 kill -9 后 PID 文件会残留，里面的 pid 可能已被别的进程复用，
    所以不能只读文件就发信号：能加上锁 → 没有进程持锁 → 文件是陈旧的。
    """
    try:
        fd = os.open(RUN_DIR / "flowscaped.pid", os.O_RDONLY)
    except FileNotFoundError:
        return None
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            txt = os.read(fd, 32).decode(errors="replace").strip()
            return int(txt) if txt.isdigit() else None
        fcntl.flock(fd, fcntl.LOCK_UN)
        return None
    finally:
        os.close(fd)


@app.post("/api/daemon/stop")
async def daemon_stop():
    # 优先走控制通道（与 gpuctl quit 相同，触发统一的优雅退出流程）
    try:
        resp = await control_client.send(RUN_DIR, "QUIT")
        return {"ok": True, "resp": resp}
    except control_client.ControlError:
        pass
    pid = running_daemon_pid()
    if pid is None:
        raise HTTPException(404, "守护进程未运行")
    os.kill(pid, signal.SIGTERM)
    return {"ok": True, "pid": pid}


# ------------------------------------------------------------ 元信息 / 回放 / 实验室


@app.get("/api/meta")
async def api_meta(scenario: str = "baseline_day"):
    try:
        cluster = await run_in_threadpool(lab_api.cluster_meta, scenario)
    except FileNotFoundError as e:
        raise HTTPException(404, "场景不存在") from e
    return {"scenarios": lab_api.scenarios_meta(), "presets": lab_api.presets_meta(), "cluster": cluster}


@app.get("/api/replay")
async def api_replay(scenario: str = "baseline_day", policy: str = "hcfs", seed: int = 1, hours: float | None = None):
    known = {p["name"] for p in lab_api.presets_meta()}
    if policy not in known:
        raise HTTPException(400, "策略无效")
    try:
        return await run_in_threadpool(lab_api.replay, scenario, policy, seed, hours)
    except FileNotFoundError as e:
        raise HTTPException(404, "场景不存在") from e


class LabReq(BaseModel):
    scenarios: list[str]
    policies: list[str]
    seeds: list[int] = Field(default_factory=lambda: [1, 2, 3])
    loads: list[float] = Field(default_factory=list)
    plots: bool = False


@app.post("/api/lab/run")
async def lab_run(req: LabReq):
    try:
        job = lab_api.start_lab(req.model_dump())
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    return job.view()


@app.get("/api/lab/jobs")
async def lab_jobs():
    return [j.view() | {"table": None, "groups": None} for j in lab_api.JOBS.values()]


@app.get("/api/lab/jobs/{job_id}")
async def lab_job(job_id: str):
    j = lab_api.JOBS.get(job_id)
    if j is None:
        raise HTTPException(404, "实验不存在")
    return j.view()


@app.get("/api/lab/jobs/{job_id}/file/{name:path}")
async def lab_file(job_id: str, name: str):
    j = lab_api.JOBS.get(job_id)
    if j is None:
        raise HTTPException(404, "实验不存在")
    p = (j.dir / name).resolve()
    if not p.is_relative_to(j.dir.resolve()) or not p.is_file():
        raise HTTPException(404, "文件不存在")
    return FileResponse(p, filename=p.name)


# ------------------------------------------------------------ 前端静态文件


if WEB_DIST.exists():
    app.mount("/assets", StaticFiles(directory=WEB_DIST / "assets"), name="assets")

    @app.get("/{path:path}")
    async def spa(path: str):
        f = (WEB_DIST / path).resolve()
        if path and f.is_file() and f.is_relative_to(WEB_DIST):
            return FileResponse(f)
        return FileResponse(WEB_DIST / "index.html")
else:
    @app.get("/")
    async def root():
        return JSONResponse({"msg": "前端未构建：cd web && npm run build；开发时用 npm run dev"})


