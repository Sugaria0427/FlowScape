/*
 * genconf.c —— 读取课题组画像
 *
 * fork + exec 运行 `python -m gpusim.cli genconf <场景>`，子进程的 stdout 接到匿名管道，
 * 父进程逐行读取并解析（经典的 popen 手写版：pipe → fork → dup2 → exec → waitpid）。
 */
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

#include "flowscaped.h"

static int type_index(const struct gen_config *c, const char *name)
{
    for (int i = 0; i < c->n_types; i++)
        if (strcmp(c->types[i].name, name) == 0)
            return i;
    return -1;
}

/* 解析 "a:1,b:2" 形式的列表 */
static void parse_pairs(const struct gen_config *c, char *s, double *out)
{
    for (char *save = NULL, *tok = strtok_r(s, ",", &save); tok; tok = strtok_r(NULL, ",", &save)) {
        char *colon = strchr(tok, ':');
        if (!colon)
            continue;
        *colon = '\0';
        int ti = type_index(c, tok);
        if (ti >= 0)
            out[ti] = atof(colon + 1);
    }
}

static int parse_line(struct gen_config *c, char *line)
{
    char *save = NULL;
    char *kw = strtok_r(line, " \t\n", &save);
    if (!kw)
        return 0;
    if (strcmp(kw, "load") == 0) {
        c->load = atof(strtok_r(NULL, " \t\n", &save));
        return 0;
    }
    if (strcmp(kw, "type") == 0) {
        if (c->n_types >= GS_MAX_TYPES)
            return -1;
        struct jobtype_cfg *t = &c->types[c->n_types++];
        memset(t, 0, sizeof *t);
        snprintf(t->name, sizeof t->name, "%s", strtok_r(NULL, " \t\n", &save));
        char *k;
        while ((k = strtok_r(NULL, " \t\n", &save))) {
            char *v = strtok_r(NULL, " \t\n", &save);
            if (!v)
                break;
            if (!strcmp(k, "prio")) t->priority = atoi(v);
            else if (!strcmp(k, "demand")) t->demand = atof(v);
            else if (!strcmp(k, "ckpt")) t->flags |= atoi(v) ? JF_CKPT : 0;
            else if (!strcmp(k, "preempt")) t->flags |= atoi(v) ? JF_PREEMPT : 0;
            else if (!strcmp(k, "share")) t->flags |= atoi(v) ? JF_SHARE : 0;
            else if (!strcmp(k, "report")) t->flags |= atoi(v) ? JF_REPORT : 0;
            else if (!strcmp(k, "nvlink")) t->flags |= atoi(v) ? JF_NVLINK : 0;
            else if (!strcmp(k, "startup")) t->startup_s = atof(v);
            else if (!strcmp(k, "ckint")) t->ckpt_interval_s = atof(v);
            else if (!strcmp(k, "mem")) { t->mem_lo = atof(v); t->mem_hi = atof(strtok_r(NULL, " \t\n", &save)); }
            else if (!strcmp(k, "work")) { t->work_lo = atof(v); t->work_hi = atof(strtok_r(NULL, " \t\n", &save)); }
            else if (!strcmp(k, "slack")) { t->slack_lo = atof(v); t->slack_hi = atof(strtok_r(NULL, " \t\n", &save)); }
            else if (!strcmp(k, "gpus")) {
                char *s2 = NULL;
                for (char *tok = strtok_r(v, ",", &s2); tok && t->n_gpu_opts < 4; tok = strtok_r(NULL, ",", &s2)) {
                    t->gpu_opt[t->n_gpu_opts] = atoi(tok);
                    char *colon = strchr(tok, ':');
                    t->gpu_w[t->n_gpu_opts++] = colon ? atof(colon + 1) : 1.0;
                }
            }
        }
        return 0;
    }
    if (strcmp(kw, "group") == 0) {
        int idx = atoi(strtok_r(NULL, " \t\n", &save));
        if (idx < 0 || idx >= GS_MAX_GROUPS)
            return -1;
        struct group_cfg *g = &c->groups[idx];
        memset(g, 0, sizeof *g);
        snprintf(g->id, sizeof g->id, "%s", strtok_r(NULL, " \t\n", &save));
        char *k;
        while ((k = strtok_r(NULL, " \t\n", &save))) {
            char *v = strtok_r(NULL, " \t\n", &save);
            if (!v)
                break;
            if (!strcmp(k, "weight")) g->weight = atof(v);
            else if (!strcmp(k, "users")) g->users = atoi(v);
            else if (!strcmp(k, "rate")) g->rate_per_h = atof(v);
            else if (!strcmp(k, "est")) { g->est_mu = atof(v); g->est_sigma = atof(strtok_r(NULL, " \t\n", &save)); }
            else if (!strcmp(k, "split")) g->split_prob = atof(v);
            else if (!strcmp(k, "mix")) parse_pairs(c, v, g->mix);
            else if (!strcmp(k, "diurnal")) {
                char *s2 = NULL;
                int h = 0;
                for (char *tok = strtok_r(v, ",", &s2); tok && h < 24; tok = strtok_r(NULL, ",", &s2))
                    g->diurnal[h++] = atof(tok);
            }
        }
        if (idx + 1 > c->n_groups)
            c->n_groups = idx + 1;
        return 0;
    }
    return 0;
}

int genconf_parse_file(struct gen_config *cfg, const char *path)
{
    FILE *f = fopen(path, "r");
    if (!f)
        return -1;
    memset(cfg, 0, sizeof *cfg);
    cfg->load = 1.0;
    char line[4096];
    int bad = 0;
    while (fgets(line, sizeof line, f))
        if (parse_line(cfg, line) < 0)
            bad = 1;
    fclose(f);
    return (bad || cfg->n_groups == 0 || cfg->n_types == 0) ? -1 : 0;
}

/* 运行 Python 导出画像，原样保存到 path（生成器子进程随后各自读取该文件） */
int genconf_fetch(const char *path)
{
    int pfd[2];
    if (pipe(pfd) < 0)
        return -1;
    pid_t pid = fork();
    if (pid < 0)
        return -1;
    if (pid == 0) {
        /* 子进程：恢复信号屏蔽字（主线程已屏蔽 TERM 等），stdout 接到管道写端，exec Python */
        child_reset_signals();
        dup2(pfd[1], STDOUT_FILENO);
        close(pfd[0]);
        close(pfd[1]);
        if (chdir(G.engine_dir) < 0)
            _exit(126);
        execl(G.python, G.python, "-m", "gpusim.cli", "genconf", G.scenario, (char *)NULL);
        _exit(127);
    }
    close(pfd[1]);
    FILE *in = fdopen(pfd[0], "r");
    FILE *out = fopen(path, "w");
    char line[4096];
    while (in && out && fgets(line, sizeof line, in))
        fputs(line, out);
    if (in)
        fclose(in);
    if (out)
        fclose(out);
    int status = 0;
    while (waitpid(pid, &status, 0) < 0 && errno == EINTR)
        ;
    if (!out || !WIFEXITED(status) || WEXITSTATUS(status) != 0) {
        log_msg("ERROR", "导出课题组画像失败（genconf 退出码 %d）", WIFEXITED(status) ? WEXITSTATUS(status) : -1);
        return -1;
    }
    return 0;
}

int genconf_load(struct gen_config *cfg, const char *path)
{
    if (genconf_fetch(path) < 0)
        return -1;
    if (genconf_parse_file(cfg, path) < 0) {
        log_msg("ERROR", "解析课题组画像失败：%s", path);
        return -1;
    }
    log_msg("INFO", "课题组画像：%d 个组，%d 类任务，负载系数 %.2f", cfg->n_groups, cfg->n_types, cfg->load);
    return 0;
}
