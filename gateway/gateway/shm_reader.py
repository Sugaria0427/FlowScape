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

    # ------------------------------------------------------------ 事件环形缓冲区
    def _write_idx(self, e: int) -> int:
        r = self.layout["ring"]
        return struct.unpack_from("<Q", self.mm, r["base"] + e * r["size"] + r["write_idx"])[0]


    # ------------------------------------------------------------ 快照（seqlock）
