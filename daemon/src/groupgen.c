/*
 * groupgen.c —— 课题组任务生成器（每个组一个独立进程）
 *
 * 守护进程用 fork + exec 自身（flowscaped --gen <组号>）启动：多线程进程 fork 后不 exec
 * 可能继承其他线程持有的锁而死锁，exec 得到干净的进程映像。
 *
 * 生成器读取共享内存里的仿真时钟，按"非齐次泊松过程"（thinning 采样）产生任务：
 *   到达强度 = 基础到达率 × 负载系数 × 昼夜曲线[小时] × 导演突发系数
 * 每个任务用 msgsnd 发到 SysV 消息队列（mtype = 组号 + 1）。
 *
 * 信号：SIGUSR1 = 突发参数已改（打断睡眠，按泊松过程的无记忆性从当前时刻重新采样）
 *       SIGTERM = 退出
 */
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/ipc.h>
#include <sys/mman.h>
#include <sys/msg.h>
#include <time.h>
#include <unistd.h>

#include "flowscaped.h"

static volatile sig_atomic_t g_wake, g_stop;

static void on_usr1(int sig) { (void)sig; g_wake = 1; }
static void on_term(int sig) { (void)sig; g_stop = 1; }

/* ---------------- 随机数：xoshiro256** ---------------- */
static uint64_t rs[4];
static uint64_t rotl(uint64_t x, int k) { return (x << k) | (x >> (64 - k)); }
static uint64_t next_u64(void)
{
    uint64_t r = rotl(rs[1] * 5, 7) * 9, t = rs[1] << 17;
    rs[2] ^= rs[0]; rs[3] ^= rs[1]; rs[1] ^= rs[2]; rs[0] ^= rs[3];
    rs[2] ^= t; rs[3] = rotl(rs[3], 45);
    return r;
}
static void seed_rng(uint64_t s)
{
    for (int i = 0; i < 4; i++) { /* splitmix64 */
        uint64_t z = (s += 0x9E3779B97F4A7C15ull);
        z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ull;
        z = (z ^ (z >> 27)) * 0x94D049BB133111EBull;
        rs[i] = z ^ (z >> 31);
    }
}
static double urand(void) { return (double)(next_u64() >> 11) * 0x1.0p-53; }
static double uniform(double a, double b) { return a + (b - a) * urand(); }
static double expo(double lam) { return -log(1.0 - urand()) / lam; }
static double gauss(double mu, double sigma)
{
    double u1 = urand(), u2 = urand();
    return mu + sigma * sqrt(-2.0 * log(1.0 - u1)) * cos(2 * M_PI * u2);
}
static int weighted(const double *w, int n)
{
    double tot = 0;
    for (int i = 0; i < n; i++) tot += w[i];
    double x = urand() * tot;
    for (int i = 0; i < n; i++) { x -= w[i]; if (x <= 0) return i; }
    return n - 1;
}

/* ---------------- 共享内存读取（seqlock 读端） ---------------- */
static struct shm_layout *shm;

static void read_state(double *now, double *speed, uint32_t *paused, double *burst, int *btype, int gi)
{
    uint64_t s1, s2;
    do {
        s1 = __atomic_load_n(&shm->hdr.seq, __ATOMIC_ACQUIRE);
        *now = shm->hdr.sim_now;
        *speed = shm->hdr.speed;
        *paused = shm->hdr.paused;
        *burst = shm->hdr.groups[gi].burst_factor;
        *btype = shm->hdr.groups[gi].burst_type;
        __atomic_thread_fence(__ATOMIC_ACQUIRE);
        s2 = __atomic_load_n(&shm->hdr.seq, __ATOMIC_RELAXED);
    } while ((s1 & 1) || s1 != s2);
}

/* ---------------- 采样一个任务（与 engine/gpusim/workload/generator.py 的 sample_attrs 一致） ---------------- */
#define REF_SPEED 0.9

static void sample_job(const struct gen_config *c, int gi, int btype, struct job_payload *p)
{
    const struct group_cfg *g = &c->groups[gi];
    int ti = btype >= 0 && btype < c->n_types ? btype : weighted(g->mix, c->n_types);
    const struct jobtype_cfg *t = &c->types[ti];
    memset(p, 0, sizeof *p);
    p->group = gi;
    p->type = ti;
    p->gpu_count = t->gpu_opt[weighted(t->gpu_w, t->n_gpu_opts)];
    p->mem = round(uniform(t->mem_lo, t->mem_hi) * 10) / 10;
    p->work = exp(uniform(log(t->work_lo), log(t->work_hi)));
    double wall = p->work / REF_SPEED * exp(gauss(g->est_mu, g->est_sigma)) + t->startup_s;
    p->walltime = fmax(900.0, ceil(wall / 900.0) * 900.0);
    double uw[64];
    int nu = g->users < 64 ? g->users : 64;
    for (int i = 0; i < nu; i++) uw[i] = 1.0 / (i + 1);
    p->user = weighted(uw, nu) + 1;
    p->priority = t->priority;
    p->flags = t->flags;
    p->demand = t->demand;
    p->startup_s = t->startup_s;
    p->ckpt_interval_s = t->ckpt_interval_s;
    p->deadline_rel = t->slack_hi > 0 ? p->work / REF_SPEED * uniform(t->slack_lo, t->slack_hi) : -1;
}

static int send_job(int msqid, int gi, const struct job_payload *p)
{
    struct job_msg m = {.mtype = gi + 1, .p = *p};
    while (msgsnd(msqid, &m, sizeof m.p, 0) < 0) {
        if (errno != EINTR || g_stop)
            return -1;
    }
    __atomic_add_fetch(&shm->hdr.groups[gi].submitted, 1, __ATOMIC_RELAXED);
    return 0;
}

static void sleep_real(double sec)
{
    struct timespec ts = {.tv_sec = (time_t)sec, .tv_nsec = (long)((sec - (time_t)sec) * 1e9)};
    nanosleep(&ts, NULL); /* 可被 SIGUSR1 打断，打断即重新评估 */
}

int groupgen_main(int gi, const char *run_dir, unsigned seed)
{
    char path[PATH_LEN + 64];
    struct gen_config cfg;
    snprintf(path, sizeof path, "%s/genconf.txt", run_dir);
    if (genconf_parse_file(&cfg, path) < 0 || gi >= cfg.n_groups)
        return 2;
    const struct group_cfg *g = &cfg.groups[gi];

    struct sigaction sa = {0};
    sa.sa_handler = on_usr1; /* 不设 SA_RESTART：让 nanosleep 被打断 */
    sigaction(SIGUSR1, &sa, NULL);
    sa.sa_handler = on_term;
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
    signal(SIGHUP, SIG_IGN);

    int fd = shm_open(GS_SHM_NAME, O_RDWR, 0);
    if (fd < 0)
        return 3;
    shm = mmap(NULL, sizeof(struct shm_layout), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    close(fd);
    if (shm == MAP_FAILED)
        return 3;
    snprintf(path, sizeof path, "%s/flowscaped.pid", run_dir);
    int msqid = msgget(ftok(path, 'G'), 0);
    if (msqid < 0)
        return 4;
    seed_rng((uint64_t)seed * 7919u + (uint64_t)gi * 104729u + 1);

    double peak = 0;
    for (int h = 0; h < 24; h++) peak = fmax(peak, g->diurnal[h]);
    double now, speed, burst;
    uint32_t paused;
    int btype;
    read_state(&now, &speed, &paused, &burst, &btype, gi);
    double t = now;
    while (!g_stop) {
        read_state(&now, &speed, &paused, &burst, &btype, gi);
        double b = fmax(1.0, burst);
        double lam_max = g->rate_per_h / 3600.0 * cfg.load * peak * b;
        if (lam_max <= 0) { sleep_real(0.5); continue; }
        t += expo(lam_max);
        /* 等仿真时钟走到 t；被 SIGUSR1 打断则从当前时刻重新采样 */
        int resample = 0;
        while (!g_stop) {
            read_state(&now, &speed, &paused, &burst, &btype, gi);
            if (g_wake) { g_wake = 0; resample = 1; break; }
            if (now >= t) break;
            double wait = paused || speed <= 0 ? 0.2 : fmin(0.2, (t - now) / speed);
            sleep_real(fmax(wait, 0.005));
        }
        if (g_stop) break;
        if (resample) { t = now; continue; }
        int hour = (int)floor(t / 3600.0) % 24;
        double lam = g->rate_per_h / 3600.0 * cfg.load * g->diurnal[hour] * fmax(1.0, burst);
        if (urand() * lam_max > lam)
            continue; /* thinning：按当前强度与上界之比接受 */
        struct job_payload p;
        sample_job(&cfg, gi, btype, &p);
        if (strcmp(cfg.types[p.type].name, "train") == 0 && urand() < g->split_prob) {
            /* 拆单：把一个训练拆成 k 个小任务分别提交 */
            int k = 2 + (int)(urand() * 3);
            double wall = p.walltime;
            for (int i = 0; i < k && !g_stop; i++) {
                struct job_payload q = p;
                q.work = p.work / k;
                q.walltime = fmax(900.0, ceil(wall / k / 900.0) * 900.0);
                send_job(msqid, gi, &q);
            }
        } else {
            send_job(msqid, gi, &p);
        }
    }
    munmap(shm, sizeof(struct shm_layout));
    return 0;
}

/* 守护进程侧：fork + exec 自身进入生成器模式 */
pid_t groupgen_spawn(int gi)
{
    char idx[16], seed[16];
    snprintf(idx, sizeof idx, "%d", gi);
    snprintf(seed, sizeof seed, "%u", G.seed);
    pid_t pid = fork();
    if (pid == 0) {
        child_reset_signals();
        for (int fd = 3; fd < 1024; fd++)
            close(fd); /* 不把锁文件、监听套接字、引擎管道泄漏给生成器 */
        execl("/proc/self/exe", "flowscaped", "--gen", idx, "--run", G.run_dir, "--seed", seed, (char *)NULL);
        _exit(127);
    }
    return pid;
}
