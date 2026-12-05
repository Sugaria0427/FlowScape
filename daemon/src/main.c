/*
 * main.c —— flowscaped：实验室 GPU 集群调度仿真守护进程
 *
 * 进程/线程结构：
 *   flowscaped（守护进程）
 *     ├─ 主线程      sigtimedwait 同步处理信号：SIGTERM/SIGINT 优雅退出，SIGHUP 重读配置，SIGCHLD 回收并重启子进程
 *     ├─ recv 线程   msgrcv ← 课题组生成器（生产者）→ 有界缓冲区
 *     ├─ clock 线程  推进仿真时钟 → 消费缓冲区 → 通过管道广播给引擎（消费者）
 *     ├─ reader 线程 × 引擎数：引擎输出 → 共享内存环形缓冲区 / 快照 / 事件日志
 *     └─ control 线程：Unix 域套接字，每个客户端一个线程
 *   子进程：flowscaped --gen <组号> × 课题组数；python -m gpusim.worker × 引擎数
 *
 * 用法：flowscaped [-f] [-r 运行目录] [-e 引擎目录] [-s 场景] [-p 策略1,策略2] [-x 倍速] [-H 起始小时] [-S 种子]
 */
#include <errno.h>
#include <fcntl.h>
#include <getopt.h>
#include <limits.h>
#include <stddef.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include "flowscaped.h"

struct daemon_state G;
static sigset_t g_handled; /* 由主线程同步处理的信号 */

void child_reset_signals(void)
{
    sigset_t none;
    sigemptyset(&none);
    sigprocmask(SIG_SETMASK, &none, NULL); /* 屏蔽字会跨 fork/exec 继承，必须恢复 */
    signal(SIGPIPE, SIG_DFL);
    signal(SIGCHLD, SIG_DFL);
    signal(SIGHUP, SIG_DFL);
}

static void usage(void)
{
    fprintf(stderr,
            "用法：flowscaped [选项]\n"
            "  -f            前台运行（不守护化，调试用）\n"
            "  -r DIR        运行目录（pid/套接字/日志），默认 ./run\n"
            "  -e DIR        引擎目录（含 gpusim 与 .venv），默认 ./engine\n"
            "  -P PYTHON     Python 解释器，默认 <引擎目录>/.venv/bin/python\n"
            "  -s SCENARIO   场景名，默认 baseline_day\n"
            "  -p P1[,P2]    策略；给两个即对决模式，默认 hcfs\n"
            "  -x SPEED      仿真倍速，默认 60（1 真实秒 = 1 仿真分钟）\n"
            "  -H HOUR       仿真起始钟点，默认 8\n"
            "  -S SEED       随机种子，默认 1\n"
            "  -t MS         时钟节拍（毫秒，20~2000），默认 100\n");
}

static int parse_args(int argc, char **argv)
{
    char run[PATH_LEN] = "run", eng[PATH_LEN] = "engine", py[PATH_LEN] = "", pols[128] = "hcfs";
    snprintf(G.scenario, sizeof G.scenario, "baseline_day");
    G.speed = 60;
    G.start_hour = 8;
    G.seed = 1;
    G.tick_ms = 100;
    int c;
    while ((c = getopt(argc, argv, "fr:e:P:s:p:x:H:S:t:h")) != -1) {
        switch (c) {
        case 'f': G.foreground = 1; break;
        case 'r': snprintf(run, sizeof run, "%s", optarg); break;
        case 'e': snprintf(eng, sizeof eng, "%s", optarg); break;
        case 'P': snprintf(py, sizeof py, "%s", optarg); break;
        case 's': snprintf(G.scenario, sizeof G.scenario, "%s", optarg); break;
        case 'p': snprintf(pols, sizeof pols, "%s", optarg); break;
        case 'x': G.speed = atof(optarg); break;
        case 'H': G.start_hour = atof(optarg); break;
        case 'S': G.seed = (unsigned)strtoul(optarg, NULL, 10); break;
        case 't': G.tick_ms = atoi(optarg); break;
        default: usage(); return -1;
        }
    }
    /* 守护化后会 chdir("/")，所有路径必须先转成绝对路径 */
    mkdir(run, 0755);
    if (!realpath(run, G.run_dir) || !realpath(eng, G.engine_dir)) {
        fprintf(stderr, "路径无效：%s 或 %s（%s）\n", run, eng, strerror(errno));
        return -1;
    }
    if (py[0])
        snprintf(G.python, sizeof G.python, "%s", py);
    else
        snprintf(G.python, sizeof G.python, "%s/.venv/bin/python", G.engine_dir);
    if (access(G.python, X_OK) < 0) {
        fprintf(stderr, "找不到 Python：%s（先在 engine/ 下执行 uv sync）\n", G.python);
        return -1;
    }
    char *save = NULL;
    for (char *tok = strtok_r(pols, ",", &save); tok && G.n_engines < GS_MAX_ENGINES; tok = strtok_r(NULL, ",", &save))
        snprintf(G.policies[G.n_engines++], GS_NAME_LEN, "%s", tok);
    if (G.tick_ms < 20 || G.tick_ms > 2000 || G.speed <= 0) {
        fprintf(stderr, "参数超出范围\n");
        return -1;
    }
    return 0;
}

static void path_in_run(char *out, size_t cap, const char *name)
{
    snprintf(out, cap, "%s/%s", G.run_dir, name);
}

/* SIGHUP：重新打开日志（配合日志轮转），并应用 run/flowscaped.conf 中的 speed= / policyN= */
static void reload(void)
{
    char path[PATH_LEN + 64];
    path_in_run(path, sizeof path, "flowscaped.log");
    log_open(path);
    path_in_run(path, sizeof path, "flowscaped.conf");
    FILE *f = fopen(path, "r");
    if (!f) {
        log_msg("INFO", "收到 SIGHUP：已重新打开日志（无 flowscaped.conf）");
        return;
    }
    char line[256];
    while (fgets(line, sizeof line, f)) {
        char key[64], val[128];
        if (sscanf(line, " %63[^= ] = %127s", key, val) != 2)
            continue;
        if (!strcmp(key, "speed")) {
            pthread_mutex_lock(&G.state_mu);
            shm_hdr_begin(G.shm);
            G.shm->hdr.speed = atof(val) > 0 ? atof(val) : G.shm->hdr.speed;
            shm_hdr_end(G.shm);
            pthread_mutex_unlock(&G.state_mu);
        } else if (!strncmp(key, "policy", 6)) {
            int e = atoi(key + 6);
            if (e >= 0 && e < G.n_engines && strcmp(G.engines[e].policy, val) != 0) {
                char cmd[256];
                snprintf(G.engines[e].policy, GS_NAME_LEN, "%.31s", val);
                snprintf(cmd, sizeof cmd, "{\"t\":\"ctl\",\"action\":\"set_policy\",\"policy\":\"%s\"}\n", val);
                engine_send(&G.engines[e], cmd);
                pthread_mutex_lock(&G.state_mu);
                shm_hdr_begin(G.shm);
                snprintf(G.shm->hdr.policy[e], GS_NAME_LEN, "%.31s", val);
                shm_hdr_end(G.shm);
                pthread_mutex_unlock(&G.state_mu);
            }
        }
    }
    fclose(f);
    log_msg("INFO", "收到 SIGHUP：已重新加载 %s", path);
}

/* 退出前把最后一份快照落盘，便于事后查看 */
static void save_state(void)
{
    char path[PATH_LEN + 64];
    if (!G.shm)
        return;
    for (int e = 0; e < G.n_engines; e++) {
        char name[32];
        snprintf(name, sizeof name, "state-%d.json", e);
        path_in_run(path, sizeof path, name);
        struct shm_snapshot *sn = &G.shm->snap[e];
        if (sn->len == 0)
            continue;
        int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
        if (fd < 0)
            continue;
        if (write(fd, sn->data, sn->len) < 0)
            log_msg("WARN", "写 %s 失败", path);
        close(fd);
    }
}

static int setup(void)
{
    char path[PATH_LEN + 64];
    if (genconf_load(&G.gen, (path_in_run(path, sizeof path, "genconf.txt"), path)) < 0)
        return -1;
    G.shm = shm_create();
    if (!G.shm) {
        log_msg("ERROR", "创建共享内存失败：%s", strerror(errno));
        return -1;
    }
    struct shm_header *h = &G.shm->hdr;
    shm_hdr_begin(G.shm);
    h->sim_now = G.start_hour * 3600.0;
    h->speed = G.speed;
    h->n_engines = (uint32_t)G.n_engines;
    h->n_groups = (uint32_t)G.gen.n_groups;
    h->daemon_pid = (uint32_t)getpid();
    h->started_unix = (double)time(NULL);
    snprintf(h->scenario, GS_NAME_LEN, "%s", G.scenario);
    for (int g = 0; g < G.gen.n_groups; g++) {
        snprintf(h->groups[g].id, GS_NAME_LEN, "%s", G.gen.groups[g].id);
        h->groups[g].burst_factor = 1.0;
        h->groups[g].burst_type = -1;
    }
    shm_hdr_end(G.shm);

    path_in_run(path, sizeof path, "flowscaped.pid");
    G.msqid = msgq_create(path);
    if (G.msqid < 0) {
        log_msg("ERROR", "创建消息队列失败：%s", strerror(errno));
        return -1;
    }
    if (bbuf_init(&G.jobs, 4096) < 0)
        return -1;
    for (int e = 0; e < G.n_engines; e++) {
        struct engine *en = &G.engines[e];
        en->id = e;
        en->events_fd = -1;
        en->to_fd = -1;
        snprintf(en->policy, GS_NAME_LEN, "%s", G.policies[e]);
        pthread_mutex_init(&en->write_mu, NULL);
        if (engine_start(en) < 0) {
            log_msg("ERROR", "启动引擎 %d 失败", e);
            return -1;
        }
    }
    for (int g = 0; g < G.gen.n_groups; g++) {
        G.gen_pid[g] = groupgen_spawn(g);
        shm_hdr_begin(G.shm);
        h->groups[g].gen_pid = G.gen_pid[g];
        shm_hdr_end(G.shm);
        log_msg("INFO", "生成器 %s 启动：pid %d", G.gen.groups[g].id, G.gen_pid[g]);
    }
    path_in_run(path, sizeof path, "flowscaped.sock");
    G.listen_fd = control_listen(path);
    if (G.listen_fd < 0) {
        log_msg("ERROR", "监听控制套接字失败：%s", strerror(errno));
        return -1;
    }
    return 0;
}

static void shutdown_all(void)
{
    char path[PATH_LEN + 64];
    log_msg("INFO", "开始优雅退出");
    G.stop = 1;
    for (int g = 0; g < G.gen.n_groups; g++)
        if (G.gen_pid[g] > 0)
            kill(G.gen_pid[g], SIGTERM);
    for (int g = 0; g < G.gen.n_groups; g++)
        if (G.gen_pid[g] > 0)
            waitpid(G.gen_pid[g], NULL, 0);
    if (G.jobs.items)
        bbuf_close(&G.jobs);
    msgq_destroy(G.msqid); /* 删除队列会让阻塞在 msgrcv 的 recv 线程以 EIDRM 返回 */
    G.msqid = -1;
    if (G.threads_started) {
        pthread_join(G.recv_thr, NULL);
        pthread_join(G.clock_thr, NULL);
        pthread_join(G.ctl_thr, NULL);
    }
    save_state();
    for (int e = 0; e < G.n_engines; e++)
        engine_stop(&G.engines[e]);
    if (G.listen_fd >= 0)
        close(G.listen_fd);
    path_in_run(path, sizeof path, "flowscaped.sock");
    unlink(path);
    shm_destroy(G.shm);
    path_in_run(path, sizeof path, "flowscaped.pid");
    unlink(path);
    log_msg("INFO", "已退出");
}

/* 输出共享内存布局（offsetof），供网关按真实偏移读取，避免在 Python 里手算结构体对齐 */
static int print_layout(void)
{
#define OFF(t, f) (unsigned long)offsetof(t, f)
    printf("{\"size\":%lu,\"magic\":%u,\"version\":%u,\"max_engines\":%d,\"max_groups\":%d,\"name_len\":%d,\n",
           (unsigned long)sizeof(struct shm_layout), GS_SHM_MAGIC, GS_SHM_VERSION, GS_MAX_ENGINES, GS_MAX_GROUPS,
           GS_NAME_LEN);
    printf(" \"hdr\":{\"magic\":%lu,\"version\":%lu,\"seq\":%lu,\"sim_now\":%lu,\"speed\":%lu,\"paused\":%lu,"
           "\"n_engines\":%lu,\"n_groups\":%lu,\"daemon_pid\":%lu,\"started_unix\":%lu,\"jobs_submitted\":%lu,"
           "\"policy\":%lu,\"engine_pid\":%lu,\"engine_restarts\":%lu,\"scenario\":%lu,\"groups\":%lu},\n",
           OFF(struct shm_header, magic), OFF(struct shm_header, version), OFF(struct shm_header, seq),
           OFF(struct shm_header, sim_now), OFF(struct shm_header, speed), OFF(struct shm_header, paused),
           OFF(struct shm_header, n_engines), OFF(struct shm_header, n_groups), OFF(struct shm_header, daemon_pid),
           OFF(struct shm_header, started_unix), OFF(struct shm_header, jobs_submitted), OFF(struct shm_header, policy),
           OFF(struct shm_header, engine_pid), OFF(struct shm_header, engine_restarts), OFF(struct shm_header, scenario),
           OFF(struct shm_header, groups));
    printf(" \"group\":{\"size\":%lu,\"id\":%lu,\"burst_factor\":%lu,\"burst_type\":%lu,\"gen_pid\":%lu,\"submitted\":%lu},\n",
           (unsigned long)sizeof(struct shm_group), OFF(struct shm_group, id), OFF(struct shm_group, burst_factor),
           OFF(struct shm_group, burst_type), OFF(struct shm_group, gen_pid), OFF(struct shm_group, submitted));
    printf(" \"ring\":{\"base\":%lu,\"size\":%lu,\"write_idx\":%lu,\"slots\":%lu,\"slot_size\":%lu,\"n_slots\":%d},\n",
           OFF(struct shm_layout, ring), (unsigned long)sizeof(struct shm_ring), OFF(struct shm_ring, write_idx),
           OFF(struct shm_ring, slots), (unsigned long)sizeof(((struct shm_ring *)0)->slots[0]), GS_RING_SLOTS);
    printf(" \"snap\":{\"base\":%lu,\"size\":%lu,\"seq\":%lu,\"len\":%lu,\"data\":%lu}}\n", OFF(struct shm_layout, snap),
           (unsigned long)sizeof(struct shm_snapshot), OFF(struct shm_snapshot, seq), OFF(struct shm_snapshot, len),
           OFF(struct shm_snapshot, data));
#undef OFF
    return 0;
}

int main(int argc, char **argv)
{
    if (argc == 2 && strcmp(argv[1], "--layout") == 0)
        return print_layout();

    /* 生成器子进程模式：flowscaped --gen <组号> --run <目录> --seed <种子> */
    if (argc >= 7 && strcmp(argv[1], "--gen") == 0)
        return groupgen_main(atoi(argv[2]), argv[4], (unsigned)strtoul(argv[6], NULL, 10));

    memset(&G, 0, sizeof G);
    G.msqid = G.listen_fd = G.pid_fd = -1;
    if (parse_args(argc, argv) < 0)
        return 2;

    char path[PATH_LEN + 64];
    path_in_run(path, sizeof path, "flowscaped.pid");
    int other = pidlock_check(path);
    if (other != 0) {
        fprintf(stderr, "flowscaped 已在运行（pid %d），同一运行目录只允许一个实例\n", other);
        return 1;
    }
    if (!G.foreground) {
        printf("flowscaped 启动中，日志：%s/flowscaped.log\n", G.run_dir);
        fflush(stdout);
        if (daemonize() < 0)
            return 1;
    }
    path_in_run(path, sizeof path, "flowscaped.log");
    log_open(path);
    path_in_run(path, sizeof path, "flowscaped.pid");
    G.pid_fd = pidlock_acquire(path);
    if (G.pid_fd < 0) {
        log_msg("ERROR", "获取 PID 文件锁失败，可能已有实例在运行");
        return 1;
    }
    log_msg("INFO", "flowscaped 启动：场景 %s，策略 %s%s%s，倍速 %.0f，运行目录 %s", G.scenario, G.policies[0],
            G.n_engines > 1 ? " vs " : "", G.n_engines > 1 ? G.policies[1] : "", G.speed, G.run_dir);

    /* 信号：屏蔽后由主线程 sigtimedwait 同步处理（此后创建的线程继承屏蔽字，不会被异步打断） */
    signal(SIGPIPE, SIG_IGN); /* 引擎退出后写管道返回 EPIPE 而不是杀死守护进程 */
    sigemptyset(&g_handled);
    sigaddset(&g_handled, SIGTERM);
    sigaddset(&g_handled, SIGINT);
    sigaddset(&g_handled, SIGHUP);
    sigaddset(&g_handled, SIGCHLD);
    sigprocmask(SIG_BLOCK, &g_handled, NULL);

    pthread_mutex_init(&G.state_mu, NULL);
    if (setup() < 0) {
        log_msg("ERROR", "初始化失败，退出");
        shutdown_all();
        return 1;
    }
    pthread_create(&G.recv_thr, NULL, recv_thread, NULL);
    pthread_create(&G.clock_thr, NULL, clock_thread, NULL);
    pthread_create(&G.ctl_thr, NULL, control_thread, NULL);
    G.threads_started = 1;
    log_msg("INFO", "就绪：%d 个课题组生成器，%d 个调度引擎", G.gen.n_groups, G.n_engines);

    while (!G.stop) {
        struct timespec to = {1, 0};
        siginfo_t si;
        int sig = sigtimedwait(&g_handled, &si, &to);
        if (sig == SIGTERM || sig == SIGINT) {
            log_msg("INFO", "收到信号 %d（来自 pid %d）", sig, si.si_pid);
            G.stop = 1;
        } else if (sig == SIGHUP) {
            reload();
        } else if (sig == SIGCHLD) {
            supervisor_reap();
        }
    }
    shutdown_all();
    return 0;
}
