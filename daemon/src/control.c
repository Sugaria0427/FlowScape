/*
 * control.c —— Unix 域套接字控制通道（gpuctl 命令行工具与网关都走这里）
 *
 * 每个连接一个分离线程，按行读命令、按行回复；网关保持长连接，gpuctl 发一条就断开。
 * 套接字文件权限 0600：只有同一用户能控制守护进程。
 *
 * 导演事件的落地：
 *   BURST/CALM  → 改共享内存里该组的突发参数，再给该组生成器进程发 SIGUSR1 让它立即重新采样
 *   NODE_*      → 通过管道给所有引擎发 ctl 命令
 *   SPEED/PAUSE → 改共享内存头部（clock 线程下个节拍生效）
 */
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#include "flowscaped.h"

/*
 * sockaddr_un.sun_path 只有 108 字节，而运行目录的绝对路径（含中文）可能更长。
 * 解决办法：打开目录得到 dirfd，用 "/proc/self/fd/<dirfd>/<文件名>" 这个短路径 bind，
 * 内核会沿着 dirfd 解析到真实目录。gpuctl 和网关连接时用同样的办法。
 */
int control_listen(const char *path)
{
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0)
        return -1;
    struct sockaddr_un addr = {.sun_family = AF_UNIX};
    int dirfd = -1;
    if (strlen(path) < sizeof addr.sun_path) {
        strcpy(addr.sun_path, path);
    } else {
        char dir[PATH_LEN];
        snprintf(dir, sizeof dir, "%s", path);
        char *slash = strrchr(dir, '/');
        if (!slash) {
            close(fd);
            errno = ENAMETOOLONG;
            return -1;
        }
        *slash = '\0';
        dirfd = open(dir, O_PATH | O_DIRECTORY | O_CLOEXEC);
        if (dirfd < 0) {
            close(fd);
            return -1;
        }
        snprintf(addr.sun_path, sizeof addr.sun_path, "/proc/self/fd/%d/%s", dirfd, slash + 1);
    }
    unlink(path);
    int ok = bind(fd, (struct sockaddr *)&addr, sizeof addr) == 0 && chmod(path, 0600) == 0 && listen(fd, 8) == 0;
    if (dirfd >= 0)
        close(dirfd);
    if (!ok) {
        close(fd);
        return -1;
    }
    return fd;
}

/* 只允许字母数字、下划线、连字符、点：防止拼进 JSON 时注入 */
static int safe_name(const char *s)
{
    if (!s || !*s || strlen(s) >= GS_NAME_LEN)
        return 0;
    for (; *s; s++)
        if (!isalnum((unsigned char)*s) && *s != '_' && *s != '-' && *s != '.')
            return 0;
    return 1;
}

static int group_index(const char *id)
{
    for (int i = 0; i < G.gen.n_groups; i++)
        if (strcmp(G.gen.groups[i].id, id) == 0)
            return i;
    return -1;
}

static int type_index(const char *name)
{
    for (int i = 0; i < G.gen.n_types; i++)
        if (strcmp(G.gen.types[i].name, name) == 0)
            return i;
    return -1;
}

static void broadcast(const char *line)
{
    for (int e = 0; e < G.n_engines; e++)
        engine_send(&G.engines[e], line);
}

static void handle(char *cmd, char *resp, size_t cap)
{
    char *save = NULL;
    char *op = strtok_r(cmd, " \t\r\n", &save);
    char *a1 = strtok_r(NULL, " \t\r\n", &save);
    char *a2 = strtok_r(NULL, " \t\r\n", &save);
    char *a3 = strtok_r(NULL, " \t\r\n", &save);
    char line[512];
    if (!op) {
        snprintf(resp, cap, "ERR 空命令");
        return;
    }
    for (char *p = op; *p; p++)
        *p = (char)toupper((unsigned char)*p);

    if (!strcmp(op, "STATUS")) {
        double speed;
        uint32_t paused;
        double now = shm_read_clock(G.shm, &speed, &paused);
        int n = snprintf(resp, cap, "OK sim_now=%.1f speed=%.1f paused=%u jobs=%llu engines=", now, speed, paused,
                         (unsigned long long)G.next_job_id);
        for (int e = 0; e < G.n_engines && n < (int)cap; e++)
            n += snprintf(resp + n, cap - (size_t)n, "%s%s(pid %d)", e ? "," : "", G.engines[e].policy,
                          G.engines[e].pid);
        n += snprintf(resp + n, cap - (size_t)n, " generators=");
        for (int g = 0; g < G.gen.n_groups && n < (int)cap; g++)
            n += snprintf(resp + n, cap - (size_t)n, "%s%s(pid %d)", g ? "," : "", G.gen.groups[g].id, G.gen_pid[g]);
        return;
    }
    if (!strcmp(op, "SPEED") && a1) {
        double x = atof(a1);
        if (x <= 0 || x > 100000) {
            snprintf(resp, cap, "ERR 倍速范围 (0, 100000]");
            return;
        }
        pthread_mutex_lock(&G.state_mu);
        shm_hdr_begin(G.shm);
        G.shm->hdr.speed = x;
        shm_hdr_end(G.shm);
        pthread_mutex_unlock(&G.state_mu);
        log_msg("INFO", "倍速 → %.1f", x);
        snprintf(resp, cap, "OK speed=%.1f", x);
        return;
    }
    if (!strcmp(op, "PAUSE") || !strcmp(op, "RESUME")) {
        pthread_mutex_lock(&G.state_mu);
        shm_hdr_begin(G.shm);
        G.shm->hdr.paused = !strcmp(op, "PAUSE");
        shm_hdr_end(G.shm);
        pthread_mutex_unlock(&G.state_mu);
        snprintf(resp, cap, "OK %s", op);
        return;
    }
    if (!strcmp(op, "POLICY") && a1 && a2) {
        int e = atoi(a1);
        if (e < 0 || e >= G.n_engines || !safe_name(a2)) {
            snprintf(resp, cap, "ERR 用法：POLICY <引擎号> <策略名>");
            return;
        }
        snprintf(G.engines[e].policy, GS_NAME_LEN, "%s", a2);
        pthread_mutex_lock(&G.state_mu);
        shm_hdr_begin(G.shm);
        snprintf(G.shm->hdr.policy[e], GS_NAME_LEN, "%s", a2);
        shm_hdr_end(G.shm);
        pthread_mutex_unlock(&G.state_mu);
        snprintf(line, sizeof line, "{\"t\":\"ctl\",\"action\":\"set_policy\",\"policy\":\"%s\"}\n", a2);
        engine_send(&G.engines[e], line);
        log_msg("INFO", "引擎 %d 切换策略 → %s", e, a2);
        snprintf(resp, cap, "OK engine %d policy=%s", e, a2);
        return;
    }
    if ((!strcmp(op, "BURST") && a1 && a2) || (!strcmp(op, "CALM") && a1)) {
        int gi = group_index(a1);
        int ti = a3 ? type_index(a3) : -1;
        if (gi < 0 || (a3 && ti < 0)) {
            snprintf(resp, cap, "ERR 未知课题组或任务类型");
            return;
        }
        double factor = !strcmp(op, "CALM") ? 1.0 : atof(a2);
        if (factor < 1.0 || factor > 50.0) {
            snprintf(resp, cap, "ERR 突发倍数范围 [1, 50]");
            return;
        }
        pthread_mutex_lock(&G.state_mu);
        shm_hdr_begin(G.shm);
        G.shm->hdr.groups[gi].burst_factor = factor;
        G.shm->hdr.groups[gi].burst_type = !strcmp(op, "CALM") ? -1 : ti;
        shm_hdr_end(G.shm);
        pid_t gp = G.gen_pid[gi];
        pthread_mutex_unlock(&G.state_mu);
        if (gp > 0)
            kill(gp, SIGUSR1); /* 信号通知：让生成器立刻按新参数重新采样 */
        log_msg("INFO", "导演：%s 组到达率 ×%.1f%s%s", a1, factor, a3 ? "，类型 " : "", a3 ? a3 : "");
        snprintf(resp, cap, "OK %s burst=%.1f", a1, factor);
        return;
    }
    if (!strcmp(op, "NODE_DOWN") && safe_name(a1)) {
        double h = a2 ? atof(a2) : 0.0;
        snprintf(line, sizeof line, "{\"t\":\"ctl\",\"action\":\"node_down\",\"node\":\"%s\",\"dur_h\":%.2f}\n", a1, h);
        broadcast(line);
        log_msg("INFO", "导演：节点 %s 宕机 %.1f 小时", a1, h);
        snprintf(resp, cap, "OK node_down %s", a1);
        return;
    }
    if (!strcmp(op, "NODE_UP") && safe_name(a1)) {
        snprintf(line, sizeof line, "{\"t\":\"ctl\",\"action\":\"node_up\",\"node\":\"%s\"}\n", a1);
        broadcast(line);
        snprintf(resp, cap, "OK node_up %s", a1);
        return;
    }
    if (!strcmp(op, "ADD_NODE") && safe_name(a1) && safe_name(a2) && a3) {
        int count = atoi(a3);
        if (count < 1 || count > 16) {
            snprintf(resp, cap, "ERR 卡数范围 [1, 16]");
            return;
        }
        snprintf(line, sizeof line,
                 "{\"t\":\"ctl\",\"action\":\"add_node\",\"name\":\"%s\",\"model\":\"%s\",\"count\":%d,"
                 "\"inter\":\"ib\",\"nvlink_domain\":%d}\n", a1, a2, count, count >= 4 ? 4 : 0);
        broadcast(line);
        log_msg("INFO", "导演：新增节点 %s（%d × %s）", a1, count, a2);
        snprintf(resp, cap, "OK add_node %s", a1);
        return;
    }
    if (!strcmp(op, "SNAPSHOT")) {
        broadcast("{\"t\":\"ctl\",\"action\":\"snapshot\"}\n");
        snprintf(resp, cap, "OK");
        return;
    }
    if (!strcmp(op, "QUIT")) {
        G.stop = 1;
        kill(getpid(), SIGTERM); /* 唤醒主线程的 sigtimedwait，走统一的优雅退出流程 */
        snprintf(resp, cap, "OK bye");
        return;
    }
    snprintf(resp, cap, "ERR 未知命令或参数不足：%s", op);
}

static void *client_main(void *arg)
{
    int fd = (int)(intptr_t)arg;
    FILE *in = fdopen(fd, "r");
    char cmd[512], resp[2048];
    while (in && !G.stop && fgets(cmd, sizeof cmd, in)) {
        handle(cmd, resp, sizeof resp);
        size_t len = strlen(resp);
        resp[len++] = '\n';
        if (write(fd, resp, len) < 0)
            break;
    }
    if (in)
        fclose(in); /* 同时关闭 fd */
    else
        close(fd);
    return NULL;
}

void *control_thread(void *arg)
{
    (void)arg;
    while (!G.stop) {
        struct pollfd p = {.fd = G.listen_fd, .events = POLLIN};
        int r = poll(&p, 1, 500); /* 超时返回检查 stop 标志 */
        if (r <= 0)
            continue;
        int c = accept4(G.listen_fd, NULL, NULL, SOCK_CLOEXEC);
        if (c < 0)
            continue;
        pthread_t t;
        if (pthread_create(&t, NULL, client_main, (void *)(intptr_t)c) == 0)
            pthread_detach(t);
        else
            close(c);
    }
    return NULL;
}
