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




