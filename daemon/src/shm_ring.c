/*
 * shm_ring.c —— POSIX 共享内存：守护进程写，生成器进程与网关读
 *
 * 同步手段选择：读者是其他进程（包括 Python 网关），进程间互斥锁无法跨语言使用，
 * 也不希望慢读者拖住写者，因此：
 *   - 头部 / 快照：seqlock。写者先把 seq 加 1（变奇数）→ 写数据 → 再加 1（变偶数）；
 *     读者读前后两次 seq，相等且为偶数才算读到一致的数据，否则重试。读者不加锁、不阻塞写者。
 *   - 事件：单写多读环形缓冲区。写者写完槽位后用 release 语义发布 write_idx；
 *     读者记住自己读到的位置，落后超过一圈（被覆盖）时直接跳到最新，丢弃旧事件。
 * 同一时刻只有一个线程写同一个引擎的 ring/snapshot（该引擎的 reader 线程），头部写由 state_mu 串行化。
 */
#include <fcntl.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

#include "flowscaped.h"

struct shm_layout *shm_create(void)
{
    shm_unlink(GS_SHM_NAME); /* 清理上次异常退出的残留 */
    int fd = shm_open(GS_SHM_NAME, O_CREAT | O_RDWR | O_EXCL, 0644);
    if (fd < 0)
        return NULL;
    if (ftruncate(fd, sizeof(struct shm_layout)) < 0) {
        close(fd);
        return NULL;
    }
    struct shm_layout *s = mmap(NULL, sizeof *s, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    close(fd); /* 映射建立后 fd 不再需要 */
    if (s == MAP_FAILED)
        return NULL;
    memset(&s->hdr, 0, sizeof s->hdr);
    for (int e = 0; e < GS_MAX_ENGINES; e++) {
        s->ring[e].write_idx = 0;
        s->snap[e].seq = 0;
        s->snap[e].len = 0;
    }
    s->hdr.magic = GS_SHM_MAGIC;
    s->hdr.version = GS_SHM_VERSION;
    return s;
}

void shm_destroy(struct shm_layout *s)
{
    if (s)
        munmap(s, sizeof *s);
    shm_unlink(GS_SHM_NAME);
}

void shm_hdr_begin(struct shm_layout *s)
{
    __atomic_add_fetch(&s->hdr.seq, 1, __ATOMIC_ACQ_REL); /* 变奇数：正在写 */
    __atomic_thread_fence(__ATOMIC_RELEASE);
}

void shm_hdr_end(struct shm_layout *s)
{
    __atomic_thread_fence(__ATOMIC_RELEASE);
    __atomic_add_fetch(&s->hdr.seq, 1, __ATOMIC_RELEASE); /* 变偶数：写完 */
}

double shm_read_clock(struct shm_layout *s, double *speed, uint32_t *paused)
{
    uint64_t a, b;
    double now;
    do {
        a = __atomic_load_n(&s->hdr.seq, __ATOMIC_ACQUIRE);
        now = s->hdr.sim_now;
        if (speed) *speed = s->hdr.speed;
        if (paused) *paused = s->hdr.paused;
        __atomic_thread_fence(__ATOMIC_ACQUIRE);
        b = __atomic_load_n(&s->hdr.seq, __ATOMIC_RELAXED);
    } while ((a & 1) || a != b);
    return now;
}

void shm_ring_push(struct shm_layout *s, int eng, const char *line, size_t len)
{
    struct shm_ring *r = &s->ring[eng];
    uint64_t idx = __atomic_load_n(&r->write_idx, __ATOMIC_RELAXED);
    size_t cap = sizeof r->slots[0].data;
    if (len > cap)
        len = cap; /* 超长事件截断（网关会丢弃无法解析的行） */
    memcpy(r->slots[idx % GS_RING_SLOTS].data, line, len);
    r->slots[idx % GS_RING_SLOTS].len = (uint32_t)len;
    __atomic_store_n(&r->write_idx, idx + 1, __ATOMIC_RELEASE); /* 发布 */
}

void shm_snap_write(struct shm_layout *s, int eng, const char *data, size_t len)
{
    struct shm_snapshot *sn = &s->snap[eng];
    if (len > GS_SNAP_SZ)
        return; /* 快照过大直接放弃本次（保持旧快照） */
    __atomic_add_fetch(&sn->seq, 1, __ATOMIC_ACQ_REL);
    __atomic_thread_fence(__ATOMIC_RELEASE);
    memcpy(sn->data, data, len);
    sn->len = (uint32_t)len;
    __atomic_thread_fence(__ATOMIC_RELEASE);
    __atomic_add_fetch(&sn->seq, 1, __ATOMIC_RELEASE);
}
