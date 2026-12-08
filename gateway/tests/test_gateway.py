"""网关测试：命令校验、陈旧 PID 文件、API 错误路径，以及读真实守护进程共享内存的集成测试。"""

import fcntl
import os
import subprocess
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from gateway import app as appmod
from gateway import control_client
from gateway.config import DAEMON_BIN, ENGINE_DIR, RUN_DIR
from gateway.shm_reader import SHM_PATH, ShmReader, load_layout


# ------------------------------------------------------------------ 控制命令校验

@pytest.mark.parametrize("cmd", ["STATUS", "speed 300", "BURST nlp 8 train_dist", "NODE_DOWN node2 3", "policy 0 hcfs"])
def test_validate_accepts_whitelisted_commands(cmd):
    assert control_client.validate(cmd).split()[0].upper() in control_client.ALLOWED


@pytest.mark.parametrize("cmd", ["", "RM -rf", "STATUS; rm -rf /", 'POLICY 0 "x"', "BURST nlp 8 a b c d", "SPEED $(id)"])
def test_validate_rejects_injection_and_unknown(cmd):
    with pytest.raises(control_client.ControlError):
        control_client.validate(cmd)


# ------------------------------------------------------------------ PID 文件

def test_stale_pid_file_is_not_trusted():
    """PID 文件存在但没人持锁（守护进程被 kill -9 后残留）→ 视为未运行，绝不对里面的 pid 发信号。"""
    pidfile = RUN_DIR / "flowscaped.pid"
    RUN_DIR.mkdir(parents=True, exist_ok=True)
    pidfile.write_text(f"{os.getpid()}\n")  # 故意写入测试进程自己的 pid
    try:
        assert appmod.running_daemon_pid() is None
        fd = os.open(pidfile, os.O_RDWR)
        fcntl.flock(fd, fcntl.LOCK_EX)  # 模拟守护进程持锁
        try:
            assert appmod.running_daemon_pid() == os.getpid()
        finally:
            os.close(fd)
    finally:
        pidfile.unlink()


# ------------------------------------------------------------------ API

@pytest.fixture(scope="module")
def client():
    with TestClient(appmod.app) as c:
        yield c


def test_meta_lists_scenarios_and_presets(client):
    r = client.get("/api/meta?scenario=tide")
    assert r.status_code == 200
    d = r.json()
    assert {"baseline_day", "nlp_flood", "tide"} <= {s["name"] for s in d["scenarios"]}
    assert any(p["name"] == "hcfs" and p["ours"] for p in d["presets"])
    assert all(len(g["diurnal"]) == 24 for g in d["cluster"]["groups"])


def test_meta_scenario_arrivals_show_burst(client):
    sc = {s["name"]: s for s in client.get("/api/meta").json()["scenarios"]}
    flood = sc["nlp_flood"]
    nlp = flood["arrivals"]["nlp"]
    assert len(nlp) == flood["duration_h"]
    # 第 9–15 小时到达率 ×8：与前一小时相比明显跳升
    assert nlp[10] > 4 * nlp[8]
    assert all("mix" not in e for e in flood["events"])
    assert sc["node_failure"]["events"][0]["kind"] == "node_down"


def test_ctl_rejects_bad_command(client):
    assert client.post("/api/ctl", json={"cmd": "STATUS; reboot"}).status_code == 400


def test_stop_without_daemon_is_404(client):
    assert client.post("/api/daemon/stop").status_code == 404


def test_start_rejects_unknown_policy(client):
    r = client.post("/api/daemon/start", json={"scenario": "tide", "policies": ["no_such_policy"]})
    assert r.status_code == 400


def test_path_traversal_blocked(client, tmp_path):
    """客户端会规范化字面的 ../，所以用 %2F 编码直接把 .. 送到服务端。"""
    from gateway import lab_api

    job = lab_api.LabJob({"scenarios": ["tide"], "policies": ["hcfs"], "loads": [None], "seeds": [1]})
    job.dir = tmp_path / "job"
    job.dir.mkdir()
    (job.dir / "summary.csv").write_text("ok\n")
    lab_api.JOBS[job.id] = job
    try:
        assert client.get(f"/api/lab/jobs/{job.id}/file/summary.csv").text == "ok\n"
        r = client.get(f"/api/lab/jobs/{job.id}/file/..%2F..%2F..%2F..%2Fetc%2Fpasswd")
        assert r.status_code == 404 and "root:" not in r.text
    finally:
        del lab_api.JOBS[job.id]
    r = client.get("/..%2F..%2F..%2F..%2Fetc%2Fpasswd")  # 前端静态文件兜底路由
    assert "root:" not in r.text


# ------------------------------------------------------------------ 集成：读真实守护进程的共享内存

@pytest.mark.skipif(not DAEMON_BIN.exists(), reason="守护进程未编译（make -C daemon）")
def test_shm_reader_against_real_daemon():
    if SHM_PATH.exists():
        pytest.skip("已有守护进程在运行（共享内存名全局唯一）")
    run = RUN_DIR / "it"
    run.mkdir(parents=True, exist_ok=True)
    subprocess.run([str(DAEMON_BIN), "-r", str(run), "-e", str(ENGINE_DIR), "-s", "baseline_day",
                    "-p", "hcfs,stride", "-x", "600"], check=True, capture_output=True)
    reader = ShmReader(load_layout(DAEMON_BIN))
    try:
        deadline = time.time() + 10
        while not reader.attach() and time.time() < deadline:
            time.sleep(0.2)
        assert reader.attached
        hdr = reader.header()
        assert hdr["scenario"] == "baseline_day" and hdr["n_engines"] == 2
        assert [e["policy"] for e in hdr["engines"]] == ["hcfs", "stride"]
        assert len(hdr["groups"]) == 6
        events, snap = [], None
        while time.time() < deadline and (not events or snap is None):
            evs, _ = reader.read_events(0)
            events += [e for e in evs if e.get("k") == "ev"]
            snap = snap or reader.read_snapshot(0)
            time.sleep(0.2)
        assert events and {"arrive"} <= {e["ev"] for e in events}
        assert snap is not None and len(snap["gpus"]) == 40
        t0 = reader.header()["sim_now"]
        time.sleep(0.5)
        assert reader.header()["sim_now"] > t0  # 时钟在走（seqlock 读到的是一致的新值）
    finally:
        subprocess.run([str(DAEMON_BIN.parent / "gpuctl"), "-r", str(run), "quit"], capture_output=True)
        for _ in range(50):
            if not SHM_PATH.exists():
                break
            time.sleep(0.1)
        reader.detach()
    assert not SHM_PATH.exists()
    assert Path(run / "state-0.json").exists()


def test_hub_series_samples_every_five_sim_minutes():
    from gateway.app import SERIES_STEP_S, Hub

    hub = Hub()

    def snap(t):
        return {"t": t, "kpi": {"util": 0.5, "queue": 3}, "groups": {"nlp": {"held": 2.0, "pending_jobs": 1}}}

    for t in range(0, 3600, 60):
        hub._sample(0, snap(t))
    q = hub.series[0]
    assert len(q) == 3600 // SERIES_STEP_S
    assert q[0]["groups"]["nlp"] == {"held": 2.0, "pending": 1}
    hub._sample(0, snap(10))  # 时钟倒退：新一轮仿真，旧历史作废
    assert [s["t"] for s in hub.series[0]] == [10]
    assert "series" in hub.init_message()
