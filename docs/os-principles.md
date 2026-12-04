# OS 原理在项目中的落地

资源（显卡、任务）是模拟的，但下面这些 OS 机制都是真实运行的代码，可以用 `ps`、`ipcs`、`kill` 等命令当场验证。
每一项都标出了源码位置，方便答辩时对照讲解。

## 1. 进程结构

```
flowscaped（守护进程，C）
 ├─ 主线程      sigtimedwait 同步处理信号；supervisor 回收并重启子进程
 ├─ recv 线程   msgrcv 从消息队列收任务 → 有界缓冲区（生产者）
 ├─ clock 线程  推进仿真时钟 → 取出缓冲区任务 → 写管道广播给引擎（消费者）
 ├─ reader 线程 ×N   引擎输出 → 共享内存环形缓冲区 / 快照 / 事件日志
 ├─ control 线程     Unix 域套接字，每个客户端一个线程
 ├─ 子进程：flowscaped --gen <组号> × 6   课题组任务生成器（fork + exec 自身）
 └─ 子进程：python -m gpusim.worker × 1~2  调度引擎（fork + exec，管道通信）
gateway（Python）：mmap 读共享内存 → WebSocket；经控制套接字发命令
```

## 2. 对照表

| 原理 | 落地位置 | 说明 |
|---|---|---|
| 消息队列 | `msgq.c`、`groupgen.c` `send_job()`、`clock.c` `recv_thread()` | SysV 消息队列：`ftok(PID 文件,'G')` 生成 key，权限 0600；生成器 `msgsnd`（mtype = 组号 + 1），守护进程 `msgrcv(type=0)` 按到达顺序接收。关闭时 `IPC_RMID` 删除队列，阻塞在 msgrcv 上的线程以 EIDRM 返回 |
| 共享内存 | `shm_ring.c`、`include/protocol.h`、`gateway/shm_reader.py` | POSIX `shm_open` + `mmap`，约 18MB：头部（时钟、倍速、各组突发参数）、每引擎一个事件环形缓冲区和一个快照区。网关用 `flowscaped --layout` 输出的 `offsetof` 按真实偏移读取 |
| 同步：互斥锁 + 条件变量 | `bbuf.c` | 有界缓冲区（生产者-消费者）：满时生产者在 `not_full` 上等待，形成反压（消息先积压在内核消息队列里，不会丢） |
| 同步：seqlock | `shm_ring.c`、`groupgen.c` `read_state()`、`shm_reader.py` | 共享内存的读者是其他进程，而且有 Python，没法使用 pthread 互斥锁。写者把 seq 加 1（变奇数）→ 写数据 → 再加 1（变偶数）；读者读前后两次 seq，相等且为偶数才采用，否则重试。读者不阻塞写者 |
| 同步：单写多读环形缓冲区 | `shm_ring.c` `shm_ring_push()` | 写完槽位后用 release 语义发布 `write_idx`；读者落后超过一圈就跳到最新（丢弃旧事件，不阻塞写者） |
| 调度算法本身 | `engine/gpusim/policy/` | FCFS、SJF、优先级 + 老化、EDF、MLFQ（多级反馈队列）、Stride（比例份额）、CFS（vruntime）；MIG 对应固定分区（内碎片），MPS 按显存装箱对应可变分区（外碎片）；多卡任务一次性分配所有卡，破坏"占有并等待"条件以预防死锁 |

