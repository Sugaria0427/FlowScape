/*
 * clock.c —— 仿真时钟线程（消费者）与消息接收线程（生产者）
 *
 * recv 线程：阻塞在 msgrcv 上，收到生成器发来的任务就放进有界缓冲区。
 * clock 线程：以固定真实节拍（默认 100ms）推进仿真时钟 sim_now += 节拍 × 倍速，
 *   写入共享内存头部（seqlock），然后把缓冲区里的任务统一编号、广播给所有引擎，
 *   最后发 tick 让引擎推进到 sim_now。对决模式下两个引擎收到完全相同的任务与时钟，对比公平。
 */
#include <errno.h>
#include <stdio.h>
#include <sys/ipc.h>
#include <sys/msg.h>
#include <time.h>

#include "flowscaped.h"

void *recv_thread(void *arg)
{
    (void)arg;
    struct job_msg m;
    while (!G.stop) {
        ssize_t n = msgrcv(G.msqid, &m, sizeof m.p, 0, 0);
        if (n < 0) {
            if (errno == EINTR)
                continue;
            break; /* EIDRM：关闭时队列被删除 */
        }
        if (bbuf_put(&G.jobs, &m.p) < 0)
            break;
    }
    return NULL;
}

static int job_json(char *buf, size_t cap, uint64_t id, const struct job_payload *p)
{
    const struct gen_config *c = &G.gen;
    const char *gid = p->group < c->n_groups ? c->groups[p->group].id : "unknown";
    const char *type = p->type < c->n_types ? c->types[p->type].name : "train";
#define B(f) ((p->flags & (f)) ? "true" : "false")
    return snprintf(buf, cap,
                    "{\"t\":\"job\",\"id\":%llu,\"group\":\"%s\",\"user\":\"%s-u%d\",\"type\":\"%s\","
                    "\"gpu_count\":%d,\"mem\":%.1f,\"work\":%.2f,\"walltime\":%.1f,\"priority\":%d,"
                    "\"demand\":%.3f,\"checkpointable\":%s,\"preemptible\":%s,\"shareable\":%s,"
                    "\"reports_progress\":%s,\"need_nvlink\":%s,\"startup_s\":%.1f,\"ckpt_interval_s\":%.1f,"
                    "\"deadline_rel\":%.1f}\n",
                    (unsigned long long)id, gid, gid, p->user, type, p->gpu_count, p->mem, p->work, p->walltime,
                    p->priority, p->demand, B(JF_CKPT), B(JF_PREEMPT), B(JF_SHARE), B(JF_REPORT), B(JF_NVLINK),
                    p->startup_s, p->ckpt_interval_s, p->deadline_rel);
#undef B
}

static void ts_add_ms(struct timespec *t, int ms)
{
    t->tv_nsec += (long)ms * 1000000L;
    while (t->tv_nsec >= 1000000000L) {
        t->tv_nsec -= 1000000000L;
        t->tv_sec++;
    }
}

void *clock_thread(void *arg)
{
    (void)arg;
    struct job_payload batch[256];
    char line[1024];
    struct timespec next;
    clock_gettime(CLOCK_MONOTONIC, &next);
    unsigned long tick = 0;
    int snap_every = 500 / G.tick_ms > 0 ? 500 / G.tick_ms : 1; /* 约每 0.5 秒真实时间一份快照 */
    while (!G.stop) {
        /* 1. 推进时钟（写者：state_mu 串行化 + seqlock 发布） */
        pthread_mutex_lock(&G.state_mu);
        double now = G.shm->hdr.sim_now;
        if (!G.shm->hdr.paused) {
            now += G.tick_ms / 1000.0 * G.shm->hdr.speed;
            shm_hdr_begin(G.shm);
            G.shm->hdr.sim_now = now;
            shm_hdr_end(G.shm);
        }
        pthread_mutex_unlock(&G.state_mu);

        /* 2. 消费有界缓冲区：统一编号后广播给所有引擎 */
        int n;
        while ((n = bbuf_drain(&G.jobs, batch, 256)) > 0) {
            for (int i = 0; i < n; i++) {
                uint64_t id = ++G.next_job_id;
                job_json(line, sizeof line, id, &batch[i]);
                for (int e = 0; e < G.n_engines; e++)
                    engine_send(&G.engines[e], line);
            }
            pthread_mutex_lock(&G.state_mu);
            shm_hdr_begin(G.shm);
            G.shm->hdr.jobs_submitted = G.next_job_id;
            shm_hdr_end(G.shm);
            pthread_mutex_unlock(&G.state_mu);
        }

        /* 3. 让引擎推进到 now */
        snprintf(line, sizeof line, "{\"t\":\"tick\",\"now\":%.3f,\"snap\":%s}\n", now,
                 (tick++ % (unsigned long)snap_every) == 0 ? "true" : "false");
        for (int e = 0; e < G.n_engines; e++)
            engine_send(&G.engines[e], line);

        ts_add_ms(&next, G.tick_ms);
        while (clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &next, NULL) == EINTR)
            ;
    }
    return NULL;
}
