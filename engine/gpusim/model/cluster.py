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







