"""控制通道客户端：连接 flowscaped 的 Unix 域套接字，发一行命令收一行回复。

运行目录的绝对路径可能超过 sun_path 的 108 字节，所以和 gpuctl 一样经由
/proc/self/fd/<目录fd>/flowscaped.sock 连接。
"""

from __future__ import annotations

import asyncio
import os
import re
from pathlib import Path

ALLOWED = {"STATUS", "SPEED", "PAUSE", "RESUME", "POLICY", "BURST", "CALM", "NODE_DOWN", "NODE_UP", "ADD_NODE",
           "SNAPSHOT", "QUIT"}
TOKEN = re.compile(r"^[A-Za-z0-9_.\-]+$")


class ControlError(Exception):
    pass


def validate(cmd: str) -> str:
    parts = cmd.strip().split()
    if not parts or parts[0].upper() not in ALLOWED:
        raise ControlError(f"不允许的命令：{cmd!r}")
    if not all(TOKEN.match(p) for p in parts) or len(parts) > 5:
        raise ControlError("命令参数只允许字母、数字、下划线、点、连字符")
    return " ".join(parts)


async def send(run_dir: Path, cmd: str, timeout: float = 3.0) -> str:
    cmd = validate(cmd)
    sock = run_dir / "flowscaped.sock"
    if not sock.exists():
        raise ControlError("守护进程未运行（找不到控制套接字）")
    dirfd = os.open(run_dir, os.O_PATH | os.O_DIRECTORY)
    try:
        reader, writer = await asyncio.wait_for(
            asyncio.open_unix_connection(f"/proc/self/fd/{dirfd}/flowscaped.sock"), timeout)
    except (OSError, asyncio.TimeoutError) as e:
        raise ControlError(f"连接守护进程失败：{e}") from e
    finally:
        os.close(dirfd)
    try:
        writer.write((cmd + "\n").encode())
        await writer.drain()
        line = await asyncio.wait_for(reader.readline(), timeout)
    finally:
        writer.close()
    return line.decode("utf-8", "replace").strip()
