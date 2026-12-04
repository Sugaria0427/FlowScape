/* flowscaped.h —— 守护进程内部模块共享的状态与接口 */
#ifndef FLOWSCAPED_H
#define FLOWSCAPED_H

#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <sys/types.h>

#include "protocol.h"

#define PATH_LEN 1024

/* ---------------- 生成器配置（由 `gpusim genconf` 导出的纯文本解析而来） ---------------- */
struct jobtype_cfg {
    char   name[GS_NAME_LEN];
    int    priority, flags;
    double demand, startup_s, ckpt_interval_s;
    double mem_lo, mem_hi, work_lo, work_hi, slack_lo, slack_hi;
    int    n_gpu_opts;
    int    gpu_opt[4];
    double gpu_w[4];
};

struct group_cfg {
    char   id[GS_NAME_LEN];
    double weight, rate_per_h, est_mu, est_sigma, split_prob;
    int    users;
    double mix[GS_MAX_TYPES];  /* 按 jobtype 下标 */
    double diurnal[24];
};

struct gen_config {
    double load;
    int    n_types, n_groups;
    struct jobtype_cfg types[GS_MAX_TYPES];
    struct group_cfg   groups[GS_MAX_GROUPS];
};

/* ---------------- 有界缓冲区（生产者-消费者） ---------------- */
struct bbuf {
    struct job_payload *items;
    int cap, head, count;
    pthread_mutex_t mu;
    pthread_cond_t  not_full, not_empty;
    int closed;
};

/* ---------------- 引擎子进程 ---------------- */
struct engine {
    int    id;
    char   policy[GS_NAME_LEN];
    pid_t  pid;
    int    to_fd;              /* 写往引擎 stdin 的管道 */
    FILE  *from;               /* 读取引擎 stdout 的管道 */
    pthread_t reader;
    int    reader_running;
    pthread_mutex_t write_mu;  /* 时钟线程与控制线程都会写引擎管道 */
    int    events_fd;          /* 事件日志 events-<id>.jsonl */
};

/* ---------------- 全局状态 ---------------- */
struct daemon_state {
    /* 配置 */
    char run_dir[PATH_LEN];
    char engine_dir[PATH_LEN];
    char python[PATH_LEN + 32];
    char scenario[GS_NAME_LEN];
    char policies[GS_MAX_ENGINES][GS_NAME_LEN];
    int  n_engines;
    double speed;
    double start_hour;
    unsigned seed;
    int  foreground;
    int  tick_ms;

    /* 运行时 */
    struct gen_config gen;
    struct shm_layout *shm;
    int    msqid;
    int    listen_fd;
    int    pid_fd;
    struct bbuf jobs;
    struct engine engines[GS_MAX_ENGINES];
    pid_t  gen_pid[GS_MAX_GROUPS];
    uint64_t next_job_id;
    pthread_mutex_t state_mu;  /* 保护 shm 头部的写与引擎重启 */
    pthread_t clock_thr, recv_thr, ctl_thr;
    int    threads_started;
    volatile sig_atomic_t stop;
};

extern struct daemon_state G;

/* daemonize.c */
int  daemonize(void);
/* pidlock.c */
int  pidlock_acquire(const char *path);
int  pidlock_check(const char *path);
/* log.c */
int  log_open(const char *path);
void log_msg(const char *level, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
void log_append_locked(int fd, const char *buf, size_t len);
/* genconf.c */
int  genconf_load(struct gen_config *cfg, const char *path);
int  genconf_parse_file(struct gen_config *cfg, const char *path);
/* msgq.c */
int  msgq_create(const char *keyfile);
void msgq_destroy(int msqid);
/* groupgen.c */
pid_t groupgen_spawn(int group_idx);
int   groupgen_main(int group_idx, const char *run_dir, unsigned seed);
/* bbuf.c */
int  bbuf_init(struct bbuf *b, int cap);
int  bbuf_put(struct bbuf *b, const struct job_payload *p);
int  bbuf_drain(struct bbuf *b, struct job_payload *out, int max);
void bbuf_close(struct bbuf *b);
/* shm_ring.c */
struct shm_layout *shm_create(void);
void shm_destroy(struct shm_layout *s);
void shm_hdr_begin(struct shm_layout *s);
void shm_hdr_end(struct shm_layout *s);
double shm_read_clock(struct shm_layout *s, double *speed, uint32_t *paused);
void shm_ring_push(struct shm_layout *s, int eng, const char *line, size_t len);
void shm_snap_write(struct shm_layout *s, int eng, const char *data, size_t len);
/* main.c */
void child_reset_signals(void);
/* engine_io.c */
int  engine_start(struct engine *e);
int  engine_restart(struct engine *e);
void engine_send(struct engine *e, const char *line);
void engine_stop(struct engine *e);
/* clock.c */
void *clock_thread(void *arg);
void *recv_thread(void *arg);
/* control.c */
int  control_listen(const char *path);
void *control_thread(void *arg);
/* supervisor.c */
void supervisor_reap(void);

#endif
