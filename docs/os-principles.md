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
| 守护进程 | `daemon/src/daemonize.c` `daemonize()` | 严格按课件 P9：fork 后父进程退出 → setsid → 再 fork（使守护进程不是会话首进程，永远拿不到控制终端）→ umask(0) → chdir("/") → 关闭所有继承的 fd → 打开 /dev/null 并 dup2 到 0/1/2 |
| 单实例（文件锁） | `daemon/src/pidlock.c` | `flock(LOCK_EX\|LOCK_NB)` 锁 PID 文件；锁跟随打开的文件描述，进程崩溃时内核自动释放，不会留下"陈旧 PID 文件"。守护化前先试探加锁，以便在终端给出错误信息 |
| 文件 I/O 与文件锁 | `daemon/src/log.c` `log_append_locked()` | 日志与事件日志以 `O_APPEND` 打开（每次 write 原子地追加到末尾），整行写入前后加 `flock`，避免多线程与外部工具交错写 |
| 进程创建 / 程序替换 | `groupgen.c` `groupgen_spawn()`、`engine_io.c` `engine_start()`、`genconf.c` | 生成器用 fork + exec 自身（`/proc/self/exe --gen N`）；引擎用 fork + exec Python。多线程进程 fork 后子进程只有调用线程，其他线程持有的锁（如 malloc 内部锁）永远不会释放，所以 fork 后立刻 exec，exec 前只做 async-signal-safe 的操作 |
| 进程回收 / 监护 | `daemon/src/supervisor.c` | 收到 SIGCHLD 后循环 `waitpid(-1, WNOHANG)` 回收所有已退出子进程（避免僵尸），并区分"引擎 / 生成器"自动重启；关闭流程中不重启 |
| 信号 | `main.c`（主循环）、`groupgen.c`、`control.c` | 守护进程把 SIGTERM/SIGINT/SIGHUP/SIGCHLD 屏蔽后，由主线程用 `sigtimedwait` **同步**处理，信号处理逻辑不必是异步信号安全的；SIGPIPE 忽略（引擎退出后写管道得到 EPIPE，而不是杀死守护进程）；SIGHUP 重开日志并重读 `flowscaped.conf`；生成器的 SIGUSR1 处理函数不设 SA_RESTART，用来打断 `nanosleep`，让突发参数立即生效 |
| 信号屏蔽字的继承 | `main.c` `child_reset_signals()` | 屏蔽字会跨 fork 和 exec 继承，不恢复的话子进程将无法被 SIGTERM 结束，所以子进程在 exec 前清空屏蔽字 |
| 消息队列 | `msgq.c`、`groupgen.c` `send_job()`、`clock.c` `recv_thread()` | SysV 消息队列：`ftok(PID 文件,'G')` 生成 key，权限 0600；生成器 `msgsnd`（mtype = 组号 + 1），守护进程 `msgrcv(type=0)` 按到达顺序接收。关闭时 `IPC_RMID` 删除队列，阻塞在 msgrcv 上的线程以 EIDRM 返回 |
| 管道 | `engine_io.c` | 守护进程 ⇄ 引擎各一条匿名管道，JSON 行协议；读端 `FD_CLOEXEC`，防止泄漏给后续 fork 的子进程 |
| Unix 域套接字 | `control.c`、`tools/gpuctl.c`、`gateway/control_client.py` | 控制通道，套接字文件权限 0600；每连接一个分离线程。`sun_path` 只有 108 字节，而运行目录的绝对路径（含中文）更长，于是先打开目录得到 fd，再用 `/proc/self/fd/<fd>/flowscaped.sock` 这个短路径 bind 和 connect |
| 共享内存 | `shm_ring.c`、`include/protocol.h`、`gateway/shm_reader.py` | POSIX `shm_open` + `mmap`，约 18MB：头部（时钟、倍速、各组突发参数）、每引擎一个事件环形缓冲区和一个快照区。网关用 `flowscaped --layout` 输出的 `offsetof` 按真实偏移读取 |
| 同步：互斥锁 + 条件变量 | `bbuf.c` | 有界缓冲区（生产者-消费者）：满时生产者在 `not_full` 上等待，形成反压（消息先积压在内核消息队列里，不会丢） |
| 同步：seqlock | `shm_ring.c`、`groupgen.c` `read_state()`、`shm_reader.py` | 共享内存的读者是其他进程，而且有 Python，没法使用 pthread 互斥锁。写者把 seq 加 1（变奇数）→ 写数据 → 再加 1（变偶数）；读者读前后两次 seq，相等且为偶数才采用，否则重试。读者不阻塞写者 |
| 同步：单写多读环形缓冲区 | `shm_ring.c` `shm_ring_push()` | 写完槽位后用 release 语义发布 `write_idx`；读者落后超过一圈就跳到最新（丢弃旧事件，不阻塞写者） |
| 多线程 | `main.c` | recv / clock / control / reader 多个线程；共享状态（共享内存头部写入、引擎重启）用 `state_mu` 串行化，每个引擎管道的写入用独立的 `write_mu` |
| 调度算法本身 | `engine/gpusim/policy/` | FCFS、SJF、优先级 + 老化、EDF、MLFQ（多级反馈队列）、Stride（比例份额）、CFS（vruntime）；MIG 对应固定分区（内碎片），MPS 按显存装箱对应可变分区（外碎片）；多卡任务一次性分配所有卡，破坏"占有并等待"条件以预防死锁 |

## 3. 现场验证

`make verify-os`（即 `scripts/verify_os.sh`）一键自动检查下面全部行为，共 28 项，约 25 秒。以下是手工验证的实测记录：

```console
$ make -C daemon && ./daemon/build/flowscaped -r run -e engine -p hcfs,stride -x 600
flowscaped 启动中，日志：.../run/flowscaped.log

$ ps -o pid,ppid,pgid,sid,tty,stat,cmd -p $(cat run/flowscaped.pid) --ppid $(cat run/flowscaped.pid)
    PID    PPID    PGID     SID TT       STAT CMD
 326899     985  326898  326898 ?        SNl  ./daemon/build/flowscaped -r run -e engine -p hcfs,stride -x 600
 326902  326899  326898  326898 ?        SN   .../engine/.venv/bin/python -m gpusim.worker ... hcfs
 326906  326899  326898  326898 ?        SN   flowscaped --gen 0 --run ...
 ...（6 个生成器、2 个引擎）
```

- `TT` 为 `?`：没有控制终端。
- `PID (326899) ≠ SID (326898)`：第二次 fork 生效，守护进程不是会话首进程。
- `PPID = 985`：父进程是 `systemd --user`，而不是 1。现代 Linux 桌面上用户会话的 systemd 设置了 `PR_SET_CHILD_SUBREAPER`，孤儿进程被它而不是 init 收养。这是正常现象，在纯终端或服务器环境里 PPID 为 1。

```console
$ ipcs -q                      # 消息队列 key 0x47291f4a，权限 600
$ ls -la /dev/shm/flowscape     # 18MB 共享内存
$ ./daemon/build/flowscaped -r run -e engine
flowscaped 已在运行（pid 326899），同一运行目录只允许一个实例        # flock 生效，退出码 1

$ kill -9 <引擎 pid>            # supervisor 自动重启
[WARN] 引擎 0（pid 326902）被信号 9 终止
[INFO] 引擎 0 已重启（新 pid 328740），调度状态从当前时刻重新开始

$ ./daemon/build/gpuctl burst nlp 10 train_dist    # 共享内存写参数 + SIGUSR1 唤醒生成器
OK nlp burst=10.0

$ printf 'speed=300\npolicy1=mlfq\n' > run/flowscaped.conf && kill -HUP $(cat run/flowscaped.pid)
[INFO] 收到 SIGHUP：已重新加载 .../run/flowscaped.conf       # 倍速变 300，引擎 1 切到 mlfq

$ kill -9 <生成器 pid>
[WARN] 生成器 cv（pid 326907）被信号 9 终止
[INFO] 生成器 cv 已重启（新 pid 329493）

$ kill -TERM $(cat run/flowscaped.pid)      # 优雅退出
[INFO] 已退出
# 之后：无残留进程；ipcs -q 为空；/dev/shm/flowscape 已删除；state-0.json / state-1.json 为最后一份快照
```

## 4. 运行中遇到的 OS 问题与改进

| 现象 | 原因 | 改进 |
|---|---|---|
| 控制套接字 bind 失败：`File name too long` | `sun_path` 只有 108 字节，运行目录是中文长路径 | 经 `/proc/self/fd/<目录 fd>/` 短路径 bind / connect |
| 初始化失败时守护进程崩溃 | 退出流程对未创建的线程调用 `pthread_join`（未定义行为） | 用 `threads_started` 标志保护；共享内存、缓冲区未初始化时跳过对应清理 |
| 子进程收不到 SIGTERM | 主线程为使用 `sigtimedwait` 屏蔽了信号，屏蔽字经 fork / exec 继承给了子进程 | 子进程 exec 前 `child_reset_signals()` |
| 多线程进程 fork 后可能死锁 | 子进程只继承调用线程，别的线程持有的锁永远不释放 | 生成器改为 fork + exec 自身；fork 前准备好所有字符串 |
| 守护进程被 `kill -9` 后共享内存残留 | 没有机会执行 `shm_unlink` | 下次启动时 `shm_create()` 先 unlink 旧段；网关检测到头部里的 pid 已不存在就视为离线 |
| 守护进程被 `kill -9` 后 PID 文件残留，停止命令可能误杀别的进程 | 旧 pid 可能已被系统复用 | 网关与 `dev.sh` 优先经控制套接字发 `QUIT`；必须发信号时，先对 PID 文件试加 flock：能加上说明没有进程持锁，文件是陈旧的 |
| SIGHUP 重开日志时，其他线程可能写到已关闭的 fd | 先 `close` 旧 fd 再换新 fd，中间存在窗口，fd 号还可能被别的 `open` 复用 | 用 `dup3(新fd, 旧fd号)` 原子替换，旧 fd 号始终有效 |
| genconf 子进程继承了屏蔽字 | 它在主线程屏蔽信号之后才 fork | exec 前同样调用 `child_reset_signals()` |
| 管道 fd 可能泄漏给后续子进程 | 父进程侧 fd 在 fork 之后才设置 `FD_CLOEXEC`，中间存在窗口 | 用 `pipe2(O_CLOEXEC)` 创建，从一开始就带 close-on-exec |
| 从 `/proc/<pid>/status` 看到守护进程的 `SigBlk` 为 0 | 主线程阻塞在 `sigtimedwait` 期间，内核会临时把正在等待的信号移出它的屏蔽字（`real_blocked`），返回时再恢复 | 这不是 bug：看 `/proc/<pid>/task/*/status`，工作线程在创建时继承了屏蔽字，而且从不调用 sigtimedwait，所以屏蔽字里有这些信号 |
