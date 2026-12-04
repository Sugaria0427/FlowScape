/*
 * bbuf.c —— 有界缓冲区（经典生产者-消费者）
 *
 *   生产者：recv 线程（从消息队列收到的新任务）
 *   消费者：clock 线程（每个 tick 把缓冲区里的任务批量转交给调度引擎）
 *
 * 互斥锁保护 head/count；两个条件变量分别表示"不满"和"不空"：
 * 缓冲区满时生产者在 not_full 上等待（反压：消息会积压在内核消息队列里，不会丢），
 * 消费者取走后 signal 唤醒它。
 */
#include <stdlib.h>

#include "flowscaped.h"

int bbuf_init(struct bbuf *b, int cap)
{
    b->items = calloc((size_t)cap, sizeof *b->items);
    if (!b->items)
        return -1;
    b->cap = cap;
    b->head = b->count = 0;
    b->closed = 0;
    pthread_mutex_init(&b->mu, NULL);
    pthread_cond_init(&b->not_full, NULL);
    pthread_cond_init(&b->not_empty, NULL);
    return 0;
}

int bbuf_put(struct bbuf *b, const struct job_payload *p)
{
    pthread_mutex_lock(&b->mu);
    while (b->count == b->cap && !b->closed)
        pthread_cond_wait(&b->not_full, &b->mu); /* 满：等待消费者腾位置 */
    if (b->closed) {
        pthread_mutex_unlock(&b->mu);
        return -1;
    }
    b->items[(b->head + b->count) % b->cap] = *p;
    b->count++;
    pthread_cond_signal(&b->not_empty);
    pthread_mutex_unlock(&b->mu);
    return 0;
}

/* 非阻塞地取出至多 max 个（clock 线程按固定节拍消费，不在这里等待） */
int bbuf_drain(struct bbuf *b, struct job_payload *out, int max)
{
    pthread_mutex_lock(&b->mu);
    int n = b->count < max ? b->count : max;
    for (int i = 0; i < n; i++)
        out[i] = b->items[(b->head + i) % b->cap];
    b->head = (b->head + n) % b->cap;
    b->count -= n;
    if (n > 0)
        pthread_cond_broadcast(&b->not_full);
    pthread_mutex_unlock(&b->mu);
    return n;
}

void bbuf_close(struct bbuf *b)
{
    pthread_mutex_lock(&b->mu);
    b->closed = 1;
    pthread_cond_broadcast(&b->not_full);
    pthread_cond_broadcast(&b->not_empty);
    pthread_mutex_unlock(&b->mu);
}
