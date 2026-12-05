"""引擎不变量与现实性约束测试。"""

import json

import pytest

from gpusim.model.job import JobInfo, JobState, Status
from gpusim.policy.registry import PRESETS
from gpusim.sim.engine import Engine
from gpusim.sim.run import build_engine, run_scenario

from conftest import Scripted, preempt, spec, start


# ------------------------------------------------------------------ 全流程不变量

@pytest.mark.parametrize("policy", list(PRESETS) + ["sjf@pack", "mlfq@pack", "fcfs_easy@bestfit", "drf@topo_hetero"])
def test_invariants_hold_for_every_policy(policy):
    """每个策略跑一遍基准场景：每个时间步都检查显存不超分、gang 拿齐、模式不冲突。"""
    eng, sc, _ = build_engine("baseline_day", policy)
    eng.debug_checks = True
    eng.run(sc["duration_h"] * 3600, drain=96 * 3600)
    assert all(s.status.terminal for s in eng.jobs.values()), "排空后仍有任务未结束"


def test_same_seed_is_deterministic():
    a = run_scenario("baseline_day", "fcfs_easy", seed=7, record_events=True)
    b = run_scenario("baseline_day", "fcfs_easy", seed=7, record_events=True)
    for r in (a, b):
        r["summary"].pop("wall_s")
    assert json.dumps(a["summary"], sort_keys=True) == json.dumps(b["summary"], sort_keys=True)
    assert json.dumps(a["events"]) == json.dumps(b["events"])


def test_occupancy_accounting_matches_cluster_integral():
    """代价守恒：各任务占卡时间（启动+运行+保存+抢占）之和 = 集群占用积分。"""
    eng, sc, _ = build_engine("baseline_day", "fcfs_easy")
    eng.run(sc["duration_h"] * 3600, drain=96 * 3600)
    per_job = sum(s.acc_startup + s.acc_running + s.acc_ckpt + s.acc_preempt for s in eng.jobs.values())
    assert per_job == pytest.approx(eng.metrics.I["busy"], rel=1e-6)
    for s in eng.jobs.values():
        assert s.acc_lost <= s.acc_running + 1e-6


@pytest.mark.parametrize("scenario", ["nlp_flood", "tide"])
def test_hcfs_never_preempts_guaranteed_jobs(scenario):
    """HCFS 只回收机会型（借卡）任务：每次抢占的牺牲者，最近一次启动时都不是保证型。"""
    r = run_scenario(scenario, "hcfs", record_events=True)
    last_start = {}
    n_pre = 0
    for e in r["events"]:
        if e["ev"] == "start":
            last_start[e["job"]] = e
        elif e["ev"] == "preempt":
            n_pre += 1
            assert last_start[e["job"]]["guaranteed"] is False, f"保证型任务 #{e['job']} 被抢占"
    assert n_pre > 0, "场景里应当发生过回收，否则此测试没有意义"


@pytest.mark.parametrize("policy", ["hcfs", "fairshare", "stride"])
def test_observation_does_not_change_decisions(policy):
    """采样 / 快照（读取策略内部状态）的频率不能影响调度结果。"""
    runs = []
    for sample_interval in (300.0, 7.0):
        eng, sc, _ = build_engine("tide", policy, record_events=True)
        eng.metrics.sample_interval = sample_interval
        eng.run(24 * 3600, drain=0)
        runs.append([(e["t"], e["ev"], e.get("job")) for e in eng.events])
    assert runs[0] == runs[1]


def test_hcfs_state_is_read_only():
    """state() 只用于展示，调用前后策略内部的 vruntime 记账必须完全不变。"""
    import copy

    eng, _, _ = build_engine("tide", "hcfs")
    eng.run(12 * 3600, drain=0)
    q = eng.scheduler.queue
    snapshot = lambda: copy.deepcopy((dict(q.vr_g), dict(q.vr_u), dict(q._last_g), set(q._active), q._t))  # noqa: E731
    before = snapshot()
    view = eng.view()
    view.now += 123.0  # 比上次调度更晚的时刻：若 state() 内部调用 update() 就会改写记账
    q.state(view)
    assert snapshot() == before


# ------------------------------------------------------------------ 视角隔离

def test_scheduler_view_hides_true_work():
    st = JobState(spec=spec(1, work=12345.0))
    info = JobInfo(st, 0.0)
    for attr in ("work", "progress", "spec", "rate", "ckpt_progress"):
        assert not hasattr(info, attr), f"调度器不应看到 {attr}"
    with pytest.raises(AttributeError):
        info.walltime = 1  # 只读
    assert info.walltime == 36000.0


def test_non_training_jobs_do_not_report_progress():
    st = JobState(spec=spec(1, type="debug", reports_progress=False))
    assert JobInfo(st, 100.0).reported_progress is None


# ------------------------------------------------------------------ 生命周期与代价

def _eng(cluster, groups, script, jobs):
    eng = Engine(cluster, groups, Scripted(script), sched_interval=10)
    eng.debug_checks = True
    eng.load(jobs)
    return eng


def test_startup_phase_occupies_gpu_without_progress(tiny_cluster, groups_cfg):
    eng = _eng(tiny_cluster, groups_cfg, [(0, start(1, ["node1/g0"]))], [spec(1, startup_s=120, work=1800)])
    eng.advance_to(100)
    s = eng.jobs[1]
    assert s.phase.value == "starting" and s.progress_at(100) == 0
    eng.advance_to(20000)
    assert s.status == Status.DONE
    # A100-80G 速度 1.8：1800 V100·秒 = 1000 秒运行 + 120 秒启动 + 中途一次 checkpoint（20GB / 1.5GB/s）
    assert s.finish_time == pytest.approx(120 + 1800 / 1.8 + 20 / 1.5, abs=1)
    assert s.acc_ckpt == pytest.approx(20 / 1.5, abs=0.1)


def test_walltime_exceeded_job_is_killed(tiny_cluster, groups_cfg):
    eng = _eng(tiny_cluster, groups_cfg, [(0, start(1, ["node2/g0"]))], [spec(1, work=36000, walltime=3600)])
    eng.advance_to(10000)
    assert eng.jobs[1].status == Status.TIMEOUT
    assert not eng.cluster.gpus["node2/g0"].allocs


def test_graceful_preempt_rolls_back_to_checkpoint(tiny_cluster, groups_cfg):
    """优雅抢占：宽限期内存 checkpoint，丢失的进度约为 0（抢占点就是存盘点）。"""
    script = [(0, start(1, ["node1/g0"])), (2000, preempt(1)), (3000, start(1, ["node1/g1"]))]
    eng = _eng(tiny_cluster, groups_cfg, script, [spec(1, work=36000, ckpt_interval_s=600)])
    eng.advance_to(2500)
    s = eng.jobs[1]
    assert s.status == Status.PENDING and s.preempt_count == 1
    assert s.progress == s.ckpt_progress > 0
    eng.advance_to(3001)
    assert s.status == Status.RUNNING and s.migrate_count == 1
    assert s.phase.value == "starting"  # 恢复也要经历启动 + 从 checkpoint 加载


def test_kill_without_checkpoint_loses_all_progress(tiny_cluster, groups_cfg):
    script = [(0, start(1, ["node1/g0"])), (1500, preempt(1))]
    eng = _eng(tiny_cluster, groups_cfg, script,
               [spec(1, type="inference", checkpointable=False, ckpt_interval_s=0, work=9000)])
    eng.advance_to(1600)
    s = eng.jobs[1]
    assert s.status == Status.PENDING and s.progress == 0
    assert s.lost_work > 0 and s.acc_lost > 0


def test_node_failure_rolls_back_and_requeues(tiny_cluster, groups_cfg):
    eng = _eng(tiny_cluster, groups_cfg, [(0, start(1, ["node1/g0", "node1/g1"]))],
               [spec(1, gpu_count=2, work=72000, ckpt_interval_s=1800)])
    eng.control(5000, "node_down", node="node1")
    eng.advance_to(5001)
    s = eng.jobs[1]
    assert s.status == Status.PENDING and s.fail_count == 1
    assert s.progress == s.ckpt_progress
    assert not any(g.healthy for g in eng.cluster.node_of("node1").gpus)


def test_gang_rate_limited_by_slowest_gpu_and_link(tiny_cluster, groups_cfg):
    """跨型号、跨节点的多卡任务：速率 = 最慢卡 × 以太网系数。"""
    eng = _eng(tiny_cluster, groups_cfg, [(0, start(1, ["node1/g0", "node2/g0"]))],
               [spec(1, gpu_count=2, mem=20, work=72000)])
    eng.advance_to(1000)
    s = eng.jobs[1]
    assert s.rate == pytest.approx(0.9 * 0.5)


def test_mps_cotenants_slow_each_other(tiny_cluster, groups_cfg):
    jobs = [spec(i, type="inference", shareable=True, demand=0.6, checkpointable=False, ckpt_interval_s=0,
                 work=90000, mem=10) for i in (1, 2)]
    script = [(0, start(1, ["node2/g0"], mode="mps")), (500, start(2, ["node2/g0"], mode="mps"))]
    eng = _eng(tiny_cluster, groups_cfg, script, jobs)
    eng.advance_to(400)
    alone = eng.jobs[1].rate
    eng.advance_to(1000)
    assert eng.jobs[1].rate < alone
    assert eng.jobs[1].rate == pytest.approx(eng.jobs[2].rate)
