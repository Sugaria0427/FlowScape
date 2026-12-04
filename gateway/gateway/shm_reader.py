"""读取 flowscaped 的 POSIX 共享内存（/dev/shm/flowscape）。

偏移量不在 Python 里手算，而是运行 `flowscaped --layout` 取 C 编译器给出的 offsetof。
- 头部 / 快照：seqlock 读端 —— 读前后 seq 相同且为偶数才算一致，否则重试
- 事件环形缓冲区：记住已读序号，增量读取；落后超过一圈说明被覆盖，跳到最新
"""

from __future__ import annotations

import json
import mmap
import os
import struct
import subprocess
from dataclasses import dataclass, field
from pathlib import Path

SHM_PATH = Path("/dev/shm/flowscape")


def load_layout(daemon_bin: Path) -> dict:
    out = subprocess.run([str(daemon_bin), "--layout"], capture_output=True, text=True, check=True).stdout
    return json.loads(out)


def _cstr(b: bytes) -> str:
    return b.split(b"\0", 1)[0].decode("utf-8", "replace")


@dataclass
class EngineCursor:
    read_idx: int = 0
    snap_seq: int = -1


@dataclass
class ShmReader:
    layout: dict
    mm: mmap.mmap | None = None
    ino: int | None = None
    cursors: list[EngineCursor] = field(default_factory=list)

    # ------------------------------------------------------------ 连接
    def attach(self) -> bool:
        """（重新）映射共享内存；守护进程重启后 inode 会变，需要重新映射。"""
        try:
            st = os.stat(SHM_PATH)
        except FileNotFoundError:
            self.detach()
            return False
        if self.mm is not None and st.st_ino == self.ino:
            return True
        self.detach()
        if st.st_size < self.layout["size"]:
            return False
        with open(SHM_PATH, "rb") as f:
            self.mm = mmap.mmap(f.fileno(), self.layout["size"], access=mmap.ACCESS_READ)
        self.ino = st.st_ino
        magic = struct.unpack_from("<I", self.mm, self.layout["hdr"]["magic"])[0]
        if magic != self.layout["magic"]:
            self.detach()
            return False
        self.cursors = [EngineCursor() for _ in range(self.layout["max_engines"])]
        # 新连接：从环形缓冲区"最近一圈"开始读，不回放太旧的事件
        for e, c in enumerate(self.cursors):
            w = self._write_idx(e)
            c.read_idx = max(0, w - 400)
        return True

    def detach(self) -> None:
        if self.mm is not None:
            self.mm.close()
        self.mm = None
        self.ino = None

    @property
    def attached(self) -> bool:
        return self.mm is not None

    # ------------------------------------------------------------ 头部（seqlock）
    def header(self) -> dict | None:
        mm, h, L = self.mm, self.layout["hdr"], self.layout
        if mm is None:
            return None
        for _ in range(100):
            s1 = struct.unpack_from("<Q", mm, h["seq"])[0]
            if s1 & 1:
                continue
            n_eng = struct.unpack_from("<I", mm, h["n_engines"])[0]
            n_grp = struct.unpack_from("<I", mm, h["n_groups"])[0]
            nl = L["name_len"]
            out = {
                "sim_now": struct.unpack_from("<d", mm, h["sim_now"])[0],
                "speed": struct.unpack_from("<d", mm, h["speed"])[0],
                "paused": bool(struct.unpack_from("<I", mm, h["paused"])[0]),
                "n_engines": n_eng,
                "daemon_pid": struct.unpack_from("<I", mm, h["daemon_pid"])[0],
                "started_unix": struct.unpack_from("<d", mm, h["started_unix"])[0],
                "jobs_submitted": struct.unpack_from("<Q", mm, h["jobs_submitted"])[0],
                "scenario": _cstr(mm[h["scenario"]:h["scenario"] + nl]),
                "engines": [{
                    "policy": _cstr(mm[h["policy"] + e * nl:h["policy"] + (e + 1) * nl]),
                    "pid": struct.unpack_from("<i", mm, h["engine_pid"] + 4 * e)[0],
                    "restarts": struct.unpack_from("<I", mm, h["engine_restarts"] + 4 * e)[0],
                } for e in range(min(n_eng, L["max_engines"]))],
                "groups": [],
            }
            g = L["group"]
            for i in range(min(n_grp, L["max_groups"])):
                base = h["groups"] + i * g["size"]
                out["groups"].append({
                    "id": _cstr(mm[base + g["id"]:base + g["id"] + nl]),
                    "burst_factor": struct.unpack_from("<d", mm, base + g["burst_factor"])[0],
                    "burst_type": struct.unpack_from("<i", mm, base + g["burst_type"])[0],
                    "gen_pid": struct.unpack_from("<i", mm, base + g["gen_pid"])[0],
                    "submitted": struct.unpack_from("<Q", mm, base + g["submitted"])[0],
                })
            s2 = struct.unpack_from("<Q", mm, h["seq"])[0]
            if s1 == s2:
                return out
        return None

    # ------------------------------------------------------------ 事件环形缓冲区
    def _write_idx(self, e: int) -> int:
        r = self.layout["ring"]
        return struct.unpack_from("<Q", self.mm, r["base"] + e * r["size"] + r["write_idx"])[0]

    def read_events(self, e: int, limit: int = 2000) -> tuple[list[dict], int]:
        """返回 (新事件列表, 因落后被覆盖而丢弃的条数)。"""
        if self.mm is None:
            return [], 0
        r = self.layout["ring"]
        c = self.cursors[e]
        w = self._write_idx(e)
        dropped = 0
        if w < c.read_idx:  # 守护进程重启过
            c.read_idx = 0
        if w - c.read_idx > r["n_slots"] - 16:
            dropped = w - c.read_idx - (r["n_slots"] - 16)
            c.read_idx = w - (r["n_slots"] - 16)
        out = []
        base = r["base"] + e * r["size"] + r["slots"]
        end = min(w, c.read_idx + limit)
        for idx in range(c.read_idx, end):
            off = base + (idx % r["n_slots"]) * r["slot_size"]
            n = struct.unpack_from("<I", self.mm, off)[0]
            raw = self.mm[off + 4:off + 4 + n]
            try:
                out.append(json.loads(raw))
            except (json.JSONDecodeError, UnicodeDecodeError):
                dropped += 1
        # 读完再确认没被写者追上覆盖
        if self._write_idx(e) - c.read_idx > r["n_slots"]:
            out, dropped = [], dropped + len(out)
        c.read_idx = end
        return out, dropped

    # ------------------------------------------------------------ 快照（seqlock）
    def read_snapshot(self, e: int, force: bool = False) -> dict | None:
        if self.mm is None:
            return None
        s = self.layout["snap"]
        base = s["base"] + e * s["size"]
        c = self.cursors[e]
        for _ in range(50):
            s1 = struct.unpack_from("<Q", self.mm, base + s["seq"])[0]
            if s1 & 1:
                continue
            if s1 == c.snap_seq and not force:
                return None
            n = struct.unpack_from("<I", self.mm, base + s["len"])[0]
            raw = self.mm[base + s["data"]:base + s["data"] + n]
            s2 = struct.unpack_from("<Q", self.mm, base + s["seq"])[0]
            if s1 == s2:
                c.snap_seq = s1
                if n == 0:
                    return None
                try:
                    return json.loads(raw)
                except json.JSONDecodeError:
                    return None
        return None
