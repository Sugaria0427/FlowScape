"""集群拓扑与任务速率计算。

拓扑：节点 → NVLink 域 → 卡；节点间通过 IB 或以太网互联。
任务速率（每秒完成多少 V100·秒工作量）：
    每卡速率 = 型号算力 × 类型加速比 × 共享系数
    任务速率 = min(各卡速率) × 互联系数        # 同步训练受最慢的卡拖累
"""

from __future__ import annotations

from dataclasses import dataclass

from .gpu import Alloc, Gpu, GpuModel


@dataclass
class Node:
    name: str
    inter: str  # ib | eth
    gpus: list[Gpu]


class Cluster:
    def __init__(self, cfg: dict):
        self.cfg = cfg
        self.models = {name: GpuModel(name=name, **spec) for name, spec in cfg["gpu_models"].items()}
        self.type_speedup: dict[str, dict[str, float]] = {
            k: v for k, v in cfg.get("type_speedup", {}).items() if not k.startswith("_")
        }
        self.interconnect: dict[str, float] = cfg["interconnect"]
        self.mig_slices_total: int = cfg.get("mig_slices", 7)
        self.mps_interference: float = cfg.get("mps_interference", 0.88)
        self.storage_bw: float = cfg.get("storage_bw_gbs", 1.5)
        self.restore_overhead: float = cfg.get("restore_overhead_s", 45)
        self.nodes: list[Node] = []
        self.gpus: dict[str, Gpu] = {}
        for ncfg in cfg["nodes"]:
            self.add_node(ncfg)

    # ---------- 拓扑 ----------
    def add_node(self, ncfg: dict) -> Node:
        model = self.models[ncfg["model"]]
        dom_size = ncfg.get("nvlink_domain", 0) if model.nvlink else 0
        gpus = []
        for i in range(ncfg["count"]):
            gid = f"{ncfg['name']}/g{i}"
            domain = f"{ncfg['name']}/d{i // dom_size}" if dom_size else None
            g = Gpu(id=gid, node=ncfg["name"], index=i, model=model, domain=domain)
            gpus.append(g)
            self.gpus[gid] = g
        node = Node(name=ncfg["name"], inter=ncfg.get("inter", "eth"), gpus=gpus)
        self.nodes.append(node)
        return node

    def node_of(self, name: str) -> Node:
        for n in self.nodes:
            if n.name == name:
                return n
        raise KeyError(name)

    @property
    def gpu_list(self) -> list[Gpu]:
        return [g for n in self.nodes for g in n.gpus]

    def healthy_gpus(self) -> list[Gpu]:
        return [g for g in self.gpu_list if g.healthy]

    def total_capacity(self) -> float:
        """健康卡的总算力（V100 当量），用于配额折算。"""
        return sum(g.model.speed for g in self.healthy_gpus())

    # ---------- 速率 ----------
    def speedup(self, job_type: str, model: str) -> float:
        return self.type_speedup.get(job_type, {}).get(model, 1.0)

    def link_kind(self, gpu_ids: list[str]) -> str:
        """多卡任务的互联方式：nvlink / pcie / ib / eth / local（单卡）。"""
        if len(gpu_ids) <= 1:
            return "local"
        gs = [self.gpus[i] for i in gpu_ids]
        nodes = {g.node for g in gs}
        if len(nodes) == 1:
            domains = {g.domain for g in gs}
            if len(domains) == 1 and None not in domains:
                return "nvlink"
            return "pcie"
        inters = {self.node_of(n).inter for n in nodes}
        return "eth" if "eth" in inters else "ib"

    def link_factor(self, gpu_ids: list[str]) -> float:
        kind = self.link_kind(gpu_ids)
        return 1.0 if kind == "local" else self.interconnect[kind]

    def share_factor(self, gpu: Gpu, alloc: Alloc, demand: float) -> float:
        """共享同一张卡时，相对于该任务独占时的速度比例。"""
        if alloc.mode == "exclusive":
            return 1.0
        if alloc.mode == "mig":
            return min(1.0, (alloc.slices / self.mig_slices_total) / max(demand, 1e-9))
        # mps：总需求超过 1 时按比例分摊，另有同卡干扰
        total = gpu.demand_sum
        n = len(gpu.allocs)
        return min(1.0, 1.0 / max(total, 1e-9)) * (self.mps_interference ** (n - 1))

    def job_rate(self, job_type: str, demand: float, job_id: int, gpu_ids: list[str]) -> float:
        per_gpu = []
        for gid in gpu_ids:
            g = self.gpus[gid]
            a = g.allocs[job_id]
            per_gpu.append(g.model.speed * self.speedup(job_type, g.model.name) * self.share_factor(g, a, demand))
        return min(per_gpu) * self.link_factor(gpu_ids)

    def ideal_rate(self, job_type: str, gpu_count: int) -> float:
        """该任务在最理想放置下（最快型号 + 同 NVLink 域）的速率，用于算 slowdown。"""
        best = 0.0
        for m in self.models.values():
            r = m.speed * self.speedup(job_type, m.name)
            if gpu_count > 1 and not m.nvlink:
                r *= self.interconnect["pcie"]
            best = max(best, r)
        return best

    def save_time(self, mem: float) -> float:
        """保存 checkpoint 的耗时（各卡并行写，按单卡显存 / 存储带宽）。"""
        return mem / self.storage_bw

    def restore_time(self, mem: float) -> float:
        return mem / self.storage_bw + self.restore_overhead
