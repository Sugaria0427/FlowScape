import pytest

from gpusim.config import load_cluster, load_groups
from gpusim.model.job import JobSpec
from gpusim.policy.base import Decision, Placement, QueuePolicy, Scheduler
from gpusim.policy.place import FirstFit


@pytest.fixture
def groups_cfg():
    return load_groups()


@pytest.fixture
def tiny_cluster():
    """两台机器：node1 两张 A100-80G（同 NVLink 域），node2 一张 RTX3090。"""
    cfg = load_cluster()
    cfg["nodes"] = [
        {"name": "node1", "inter": "ib", "model": "A100-80G", "count": 2, "nvlink_domain": 2},
        {"name": "node2", "inter": "eth", "model": "RTX3090", "count": 1, "nvlink_domain": 0},
    ]
    return cfg


def spec(id, **kw) -> JobSpec:
    base = dict(group="cv", user="cv-u1", type="train", gpu_count=1, mem=20.0, work=3600.0, walltime=36000.0,
                submit=0.0, priority=1, deadline=None, demand=1.0, checkpointable=True, preemptible=True,
                shareable=False, reports_progress=True, startup_s=60.0, ckpt_interval_s=600.0, need_nvlink=False)
    base.update(kw)
    return JobSpec(id=id, **base)


class _Idle(QueuePolicy):
    name = "idle"

    def order(self, pending, view):
        return []


class Scripted(Scheduler):
    """测试用调度器：按时间点下发预设决策 [(t, fn(view) -> list[Decision])]。"""

    always = True

    def __init__(self, script):
        super().__init__("scripted", _Idle(), FirstFit(), backfill="greedy")
        self.script = list(script)

    @property
    def periodic(self):
        return True

    def schedule(self, view):
        out = []
        while self.script and self.script[0][0] <= view.now:
            _, fn = self.script.pop(0)
            out += fn(view)
        return out


def start(job_id, gpus, mode="exclusive", slices=0):
    return lambda view: [Decision("start", job_id, placement=Placement(gpus=gpus, mode=mode, slices=slices,
                                                                        link=view.cluster.link_kind(gpus)))]


def preempt(job_id, beneficiary=None, reserve=()):
    return lambda view: [Decision("preempt", job_id, beneficiary=beneficiary, reserve=list(reserve))]
