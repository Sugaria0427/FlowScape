"""加载 config/ 下的集群、课题组、场景配置，并合并场景覆盖项。"""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

from . import CONFIG_DIR


def _load(path: Path) -> dict[str, Any]:
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def deep_merge(base: dict, override: dict) -> dict:
    """递归合并字典，override 优先；返回新字典。"""
    out = copy.deepcopy(base)
    for k, v in override.items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = deep_merge(out[k], v)
        else:
            out[k] = copy.deepcopy(v)
    return out


def load_cluster(config_dir: Path = CONFIG_DIR) -> dict:
    return _load(config_dir / "cluster.json")


def load_groups(config_dir: Path = CONFIG_DIR) -> dict:
    return _load(config_dir / "groups.json")


def list_scenarios(config_dir: Path = CONFIG_DIR) -> list[str]:
    return sorted(p.stem for p in (config_dir / "scenarios").glob("*.json"))


def load_scenario(name_or_path: str, config_dir: Path = CONFIG_DIR) -> dict:
    """读取场景，返回 {scenario, cluster, groups}，已应用场景中的覆盖项。"""
    p = Path(name_or_path)
    if not p.suffix:
        p = config_dir / "scenarios" / f"{name_or_path}.json"
    scenario = _load(p)
    cluster = load_cluster(config_dir)
    groups = load_groups(config_dir)
    if "cluster_overrides" in scenario:
        cluster = deep_merge(cluster, scenario["cluster_overrides"])
    if "nodes" in scenario:
        cluster["nodes"] = copy.deepcopy(scenario["nodes"])
    for gid, ov in scenario.get("group_overrides", {}).items():
        for g in groups["groups"]:
            if g["id"] == gid:
                g.update(copy.deepcopy(ov))
    scenario.setdefault("name", p.stem)
    scenario.setdefault("duration_h", 48)
    scenario.setdefault("load", 1.0)
    scenario.setdefault("seed", 1)
    scenario.setdefault("events", [])
    return {"scenario": scenario, "cluster": cluster, "groups": groups}
