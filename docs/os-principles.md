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

