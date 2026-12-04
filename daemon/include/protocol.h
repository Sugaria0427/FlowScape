/*
 * protocol.h —— flowscaped 与课题组生成器、网关之间共享的数据格式
 *
 * 1. SysV 消息队列（生成器进程 → 守护进程）：struct job_msg，mtype = 组号 + 1
 * 2. POSIX 共享内存 /flowscape（守护进程写，生成器/网关读）：
 *      struct shm_header        仿真时钟、倍速、暂停、各组突发参数（seqlock 保护）
 *      struct shm_ring × 2      每个引擎一个事件环形缓冲区（单写多读，写序号发布）
 *      struct shm_snapshot × 2  每个引擎最新快照（seqlock 保护）
 * 网关（Python）按本文件的偏移量 mmap 读取，改布局必须同步修改 gateway/gateway/shm_reader.py。
 */
#ifndef FLOWSCAPE_PROTOCOL_H
#define FLOWSCAPE_PROTOCOL_H

#include <stdint.h>

#define GS_SHM_NAME      "/flowscape"
#define GS_SHM_MAGIC     0x53555047u /* "GPUS" */
#define GS_SHM_VERSION   1u
#define GS_MAX_ENGINES   2
#define GS_MAX_GROUPS    8
#define GS_MAX_TYPES     8
#define GS_NAME_LEN      32
#define GS_RING_SLOTS    2048
#define GS_RING_SLOT_SZ  4096
#define GS_SNAP_SZ       (1u << 20) /* 1 MiB */

/* ---------------- 消息队列：生成器 → 守护进程 ---------------- */
struct job_payload {
    int32_t group;           /* 组号 */
    int32_t type;            /* 任务类型下标（genconf 中 type 行的顺序） */
    int32_t gpu_count;
    int32_t priority;
    int32_t user;            /* 组内用户序号（从 1 开始） */
    int32_t flags;           /* 位：1 ckpt, 2 preempt, 4 share, 8 report, 16 nvlink */
    double  mem;
    double  work;            /* 真实工作量（V100·秒） */
    double  walltime;        /* 用户自报时长上限（秒） */
    double  demand;
    double  startup_s;
    double  ckpt_interval_s;
    double  deadline_rel;    /* 相对截止时间（秒），<= 0 表示无 DDL */
};

struct job_msg {
    long mtype;              /* 组号 + 1 */
    struct job_payload p;
};

#define JF_CKPT    1
#define JF_PREEMPT 2
#define JF_SHARE   4
#define JF_REPORT  8
#define JF_NVLINK  16

/* ---------------- 共享内存布局 ---------------- */
struct shm_group {
    char     id[GS_NAME_LEN];
    double   burst_factor;   /* 导演模式：到达率倍数（1 = 正常） */
    int32_t  burst_type;     /* 突发期间强制的任务类型下标，-1 = 按画像 */
    int32_t  gen_pid;        /* 该组生成器进程 pid */
    uint64_t submitted;      /* 已提交任务数 */
};

struct shm_header {
    uint32_t magic;
    uint32_t version;
    volatile uint64_t seq;   /* seqlock：奇数表示正在写 */
    double   sim_now;        /* 仿真时刻（秒） */
    double   speed;          /* 仿真倍速 */
    uint32_t paused;
    uint32_t n_engines;
    uint32_t n_groups;
    uint32_t daemon_pid;
    double   started_unix;
    uint64_t jobs_submitted;
    char     policy[GS_MAX_ENGINES][GS_NAME_LEN];
    int32_t  engine_pid[GS_MAX_ENGINES];
    uint32_t engine_restarts[GS_MAX_ENGINES];
    char     scenario[GS_NAME_LEN];
    struct shm_group groups[GS_MAX_GROUPS];
};

struct shm_ring {
    volatile uint64_t write_idx;  /* 已写入的行数（单调递增），slot = idx % GS_RING_SLOTS */
    uint64_t _pad[7];
    struct {
        uint32_t len;
        char     data[GS_RING_SLOT_SZ - 4];
    } slots[GS_RING_SLOTS];
};

struct shm_snapshot {
    volatile uint64_t seq;   /* seqlock */
    uint32_t len;
    uint32_t _pad;
    char     data[GS_SNAP_SZ];
};

struct shm_layout {
    struct shm_header   hdr;
    char                _align[4096 - sizeof(struct shm_header) % 4096];
    struct shm_ring     ring[GS_MAX_ENGINES];
    struct shm_snapshot snap[GS_MAX_ENGINES];
};

/* ---------------- 控制套接字（gpuctl / 网关 → 守护进程），一行一条命令 ----------------
 * STATUS | SPEED <x> | PAUSE | RESUME | POLICY <engine> <name> | BURST <group> <factor> [type]
 * | CALM <group> | NODE_DOWN <node> <hours> | NODE_UP <node> | ADD_NODE <name> <model> <count>
 * | SUBMIT <group> <type> | QUIT
 * 回复：OK ... / ERR ...，一行
 */

#endif
