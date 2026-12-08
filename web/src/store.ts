/**
 * 前端状态层：用调度事件流重建集群状态（实时与回放共用同一个 reducer）。
 * 实时模式另外用引擎快照校正（快照是权威数据）；回放模式由 ReplayPlayer 驱动时间轴。
 */
import type { ClusterMeta, Explain, Replay, SimEvent, Snapshot, TimeSample } from './types'
import { TYPE_LABEL } from './theme'

export type JobStatus = 'pending' | 'starting' | 'running' | 'ckpt' | 'preempting' | 'done' | 'timeout' | 'failed'

export interface JobView {
  id: number
  group: string
  user: string
  type: string
  gpuCount: number
  mem: number
  walltime: number
  priority: number
  deadline: number | null
  checkpointable: boolean
  preemptible: boolean
  shareable: boolean
  status: JobStatus
  gpus: string[]
  lastGpus: string[]
  mode: string
  link: string
  guaranteed: boolean
  submit: number
  queueSince: number
  queueTime: number
  firstStart: number | null
  finish: number | null
  preempts: number
  migrations: number
  lostWork: number
  ddlMissed: boolean
  work: number | null // 回放模式才知道（上帝视角）
  doneWork: number
  rate: number
  rateSince: number
  explain: Explain | null
  preemptExplain: Explain | null
  history: { t: number; ev: string; text: string }[]
  live?: {
    progress: number
    reported: number | null
    estRemaining: number
    realRemaining: number | null
    runElapsed: number
  }
}

export interface Alloc {
  job: number
  group: string
  share: number
  slices: number
  mode: string
}

export interface GpuView {
  id: string
  node: string
  index: number
  domain: string | null
  model: string
  healthy: boolean
  allocs: Alloc[]
  reservedFor: number | null
}

export interface TickerItem {
  t: number
  kind: string
  text: string
  job?: number
  group?: string
}

export type Effect =
  | { kind: 'arrive'; job: number; group: string }
  | { kind: 'start'; job: number; group: string; gpus: string[]; guaranteed: boolean; migrated: boolean }
  | { kind: 'preempt'; job: number; group: string; gpus: string[]; killed: boolean }
  | { kind: 'requeue'; job: number; group: string; gpus: string[] }
  | { kind: 'finish'; job: number; group: string; gpus: string[]; ok: boolean }
  | { kind: 'node'; node: string; down: boolean }
  | { kind: 'reserve'; job: number; gpus: string[] }

export interface Kpi {
  done: number
  throughputH: number
  avgWaitMin: number
  util: number
  queue: number
  running: number
  jain: number
  ddlMissed: number
  preempts: number
}

const MIG_SLICES = 7
const MPS_DEMAND: Record<string, number> = { debug: 0.3, inference: 0.6 } // 与 config/groups.json 的 demand 一致

export class ClusterStore {
  t = 0
  t0 = 0
  jobs = new Map<number, JobView>()
  gpus = new Map<string, GpuView>()
  gpuOrder: string[] = []
  groups: ClusterMeta['groups']
  ticker: TickerItem[] = []
  series: TimeSample[] = []
  policyLabel = ''
  kpiOverride: Kpi | null = null
  groupOverride: Snapshot['groups'] | null = null
  policyState: TimeSample['policy_state'] | null = null
  version = 0
  /** 未结束的任务（每帧只遍历它们，不遍历全部历史任务） */
  active = new Set<number>()
  /** 实时模式：已结束任务超过上限时裁剪最旧的（回放模式要支持拖动，不裁剪） */
  pruneTerminal = false
  private gsCache: { v: number; data: ReturnType<ClusterStore['computeGroupStatus']> } | null = null
  private counters = { done: 0, preempts: 0, kills: 0, ddlMissed: 0, waitSum: 0 }
  private satInt = new Map<string, number>()
  private activeInt = new Map<string, number>()
  private lastInt = 0
  private effectListeners = new Set<(e: Effect) => void>()
  animate = true

  cluster: ClusterMeta

  constructor(cluster: ClusterMeta) {
    this.cluster = cluster
    this.groups = cluster.groups
    this.reset()
  }

  reset(t0 = 0): void {
    this.t = this.t0 = this.lastInt = t0
    this.jobs.clear()
    this.active.clear()
    this.gsCache = null
    this.gpus.clear()
    this.gpuOrder = []
    for (const n of this.cluster.nodes)
      for (const g of n.gpus) {
        this.gpus.set(g.id, { id: g.id, node: n.name, index: g.index, domain: g.domain, model: n.model, healthy: true, allocs: [], reservedFor: null })
        this.gpuOrder.push(g.id)
      }
    this.ticker = []
    this.series = []
    this.counters = { done: 0, preempts: 0, kills: 0, ddlMissed: 0, waitSum: 0 }
    this.satInt.clear()
    this.activeInt.clear()
    this.kpiOverride = null
    this.groupOverride = null
    this.version++
  }

  onEffect(fn: (e: Effect) => void): () => void {
    this.effectListeners.add(fn)
    return () => this.effectListeners.delete(fn)
  }

  private fx(e: Effect): void {
    if (this.animate) for (const fn of this.effectListeners) fn(e)
  }

  groupName(gid: string): string {
    return this.groups.find((g) => g.id === gid)?.name ?? gid
  }

  private say(t: number, kind: string, text: string, job?: number, group?: string): void {
    this.ticker.push({ t, kind, text, job, group })
    if (this.ticker.length > 300) this.ticker.splice(0, this.ticker.length - 300)
  }

  // ------------------------------------------------------------ 统计积分
  advanceClock(t: number): void {
    if (t <= this.t) return
    const dt = t - this.lastInt
    if (dt > 0) {
      const ent = this.entitled()
      const held = this.heldByGroup()
      const pend = this.pendingGpusByGroup()
      for (const g of this.groups) {
        const demand = (held.get(g.id) ?? 0) + (pend.get(g.id) ?? 0)
        const target = Math.min(ent.get(g.id) ?? 0, demand)
        if (target > 1e-9) {
          this.satInt.set(g.id, (this.satInt.get(g.id) ?? 0) + Math.min(1, (held.get(g.id) ?? 0) / target) * dt)
          this.activeInt.set(g.id, (this.activeInt.get(g.id) ?? 0) + dt)
        }
      }
      this.lastInt = t
    }
    this.t = t
    this.version++
  }

  // ------------------------------------------------------------ reducer
  apply(ev: SimEvent): void {
    const t = ev.t
    if (t > this.t) this.advanceClock(t)
    const id = ev.job as number | undefined
    const j = id != null ? this.jobs.get(id) : undefined
    switch (ev.ev) {
      case 'arrive': {
        const nj: JobView = {
          id: id!, group: String(ev.group), user: String(ev.user ?? ''), type: String(ev.type), gpuCount: Number(ev.gpu_count),
          mem: Number(ev.mem), walltime: Number(ev.walltime), priority: Number(ev.priority ?? 1),
          deadline: (ev.deadline as number | null) ?? null, checkpointable: Boolean(ev.checkpointable),
          preemptible: Boolean(ev.preemptible), shareable: Boolean(ev.shareable), status: 'pending', gpus: [], lastGpus: [],
          mode: 'exclusive', link: 'local', guaranteed: false, submit: t, queueSince: t, queueTime: 0, firstStart: null,
          finish: null, preempts: 0, migrations: 0, lostWork: 0, ddlMissed: false, work: null, doneWork: 0, rate: 0,
          rateSince: t, explain: null, preemptExplain: null, history: [{ t, ev: 'arrive', text: '提交' }],
        }
        const w = this.works.get(nj.id)
        if (w != null) nj.work = w
        this.jobs.set(nj.id, nj)
        this.active.add(nj.id)
        this.fx({ kind: 'arrive', job: nj.id, group: nj.group })
        break
      }
      case 'start': {
        if (!j) break
        const gpus = ev.gpus as string[]
        const mode = String(ev.mode)
        const slices = Number(ev.slices ?? 0)
        j.queueTime += t - j.queueSince
        j.status = 'starting'
        j.gpus = gpus
        j.mode = mode
        j.link = String(ev.link)
        j.guaranteed = Boolean(ev.guaranteed)
        j.firstStart ??= t
        if (ev.migrated) j.migrations++
        j.explain = (ev.explain as Explain) ?? null
        j.rate = 0
        for (const gid of gpus) {
          const g = this.gpus.get(gid)
          if (!g) continue
          const share = mode === 'exclusive' ? 1 : mode === 'mig' ? slices / MIG_SLICES : (MPS_DEMAND[j.type] ?? 1)
          g.allocs.push({ job: j.id, group: j.group, share, slices, mode })
          if (g.reservedFor === j.id) g.reservedFor = null
        }
        for (const g of this.gpus.values()) if (g.reservedFor === j.id) g.reservedFor = null
        j.history.push({ t, ev: 'start', text: `开工 → ${gpus.join('、')}` })
        this.say(t, 'start', j.explain?.text || `${this.groupName(j.group)} #${j.id} 开工`, j.id, j.group)
        this.fx({ kind: 'start', job: j.id, group: j.group, gpus, guaranteed: j.guaranteed, migrated: Boolean(ev.migrated) })
        break
      }
      case 'phase': {
        if (!j) break
        j.status = 'running'
        j.rate = Number(ev.rate ?? 0)
        j.rateSince = t
        j.history.push({ t, ev: 'phase', text: `启动完成，速率 ${j.rate.toFixed(2)}` })
        break
      }
      case 'ckpt': {
        if (!j) break
        if (j.work) j.doneWork = Number(ev.progress) * j.work
        j.rateSince = t
        if (j.status !== 'preempting') j.status = 'running'
        j.history.push({ t, ev: 'ckpt', text: `checkpoint 已保存（${(Number(ev.progress) * 100).toFixed(0)}%）` })
        break
      }
      case 'preempt': {
        if (!j) break
        this.freeze(j, t)
        j.status = 'preempting'
        j.preempts++
        j.preemptExplain = (ev.explain as Explain) ?? null
        this.counters.preempts++
        if (ev.killed) this.counters.kills++
        j.history.push({ t, ev: 'preempt', text: ev.killed ? '被强杀（无 checkpoint）' : `被抢占，宽限 ${Number(ev.grace_s).toFixed(0)} 秒存盘` })
        this.say(t, 'preempt', j.preemptExplain?.text || `#${j.id} 被抢占`, j.id, j.group)
        this.fx({ kind: 'preempt', job: j.id, group: j.group, gpus: j.gpus, killed: Boolean(ev.killed) })
        break
      }
      case 'requeue': {
        if (!j) break
        const gpus = j.gpus
        this.release(j)
        j.status = 'pending'
        j.queueSince = t
        j.rate = 0
        j.lostWork += Number(ev.lost_work ?? 0)
        if (j.work) j.doneWork = Number(ev.progress ?? 0) * j.work
        const why = ev.reason === 'node_down' ? '节点故障，回滚到 checkpoint 重新排队' : `重新排队，从 ${(Number(ev.progress) * 100).toFixed(0)}% 继续`
        j.history.push({ t, ev: 'requeue', text: why })
        if (ev.reason === 'node_down') this.say(t, 'fail', `${this.groupName(j.group)} #${j.id} ${why}`, j.id, j.group)
        this.fx({ kind: 'requeue', job: j.id, group: j.group, gpus })
        break
      }
      case 'finish':
      case 'timeout':
      case 'fail': {
        if (!j) break
        const gpus = j.gpus
        this.freeze(j, t)
        this.release(j)
        j.status = ev.ev === 'finish' ? 'done' : ev.ev === 'timeout' ? 'timeout' : 'failed'
        this.active.delete(j.id)
        this.prune()
        j.finish = t
        if (j.work && ev.ev === 'finish') j.doneWork = j.work
        if (ev.ev === 'finish') {
          this.counters.done++
          this.counters.waitSum += j.queueTime
        }
        j.history.push({ t, ev: ev.ev, text: ev.ev === 'finish' ? '完成' : ev.ev === 'timeout' ? '超过 walltime 被强杀' : '多次故障，失败' })
        if (ev.ev === 'timeout') this.say(t, 'timeout', `${this.groupName(j.group)} #${j.id} 超过自报时长 ${(j.walltime / 3600).toFixed(1)}h 被强杀`, j.id, j.group)
        this.fx({ kind: 'finish', job: j.id, group: j.group, gpus, ok: ev.ev === 'finish' })
        break
      }
      case 'ddl_miss': {
        if (!j) break
        j.ddlMissed = true
        this.counters.ddlMissed++
        this.say(t, 'ddl', `${this.groupName(j.group)} #${j.id} 错过 DDL`, j.id, j.group)
        break
      }
      case 'reserve': {
        const gpus = ev.gpus as string[]
        for (const g of this.gpus.values()) if (g.reservedFor === id) g.reservedFor = null
        for (const gid of gpus) {
          const g = this.gpus.get(gid)
          if (g) g.reservedFor = id ?? null
        }
        const ex = ev.explain as Explain
        this.say(t, 'reserve', ex?.text || `为 #${id} 预留 ${gpus.length} 张卡`, id, String(ev.group))
        this.fx({ kind: 'reserve', job: id!, gpus })
        break
      }
      case 'node_down':
      case 'node_up': {
        const down = ev.ev === 'node_down'
        for (const g of this.gpus.values()) if (g.node === ev.node) g.healthy = !down
        this.say(t, 'node', down ? `节点 ${ev.node} 宕机，上面的任务回滚重排` : `节点 ${ev.node} 恢复`)
        this.fx({ kind: 'node', node: String(ev.node), down })
        break
      }
      case 'policy': {
        const p = ev.policy as { label?: string }
        this.policyLabel = p?.label ?? ''
        this.say(t, 'policy', `调度策略切换为 ${this.policyLabel}`)
        break
      }
    }
    this.version++
  }

  private freeze(j: JobView, t: number): void {
    if (j.rate > 0) j.doneWork += j.rate * (t - j.rateSince)
    j.rateSince = t
    j.rate = 0
  }

  private release(j: JobView): void {
    for (const gid of j.gpus) {
      const g = this.gpus.get(gid)
      if (g) g.allocs = g.allocs.filter((a) => a.job !== j.id)
    }
    j.lastGpus = j.gpus
    j.gpus = []
  }

  *activeJobs(): Generator<JobView> {
    for (const id of this.active) {
      const j = this.jobs.get(id)
      if (j) yield j
    }
  }

  /** 实时模式长时间运行时，只保留最近的已结束任务（字幕、抽屉引用不到的任务会显示为空） */
  private prune(max = 3000, keep = 2000): void {
    if (!this.pruneTerminal || this.jobs.size <= max) return
    for (const [id, j] of this.jobs) {
      if (this.jobs.size <= keep) break
      if (!this.active.has(id) && j.status !== 'pending') this.jobs.delete(id)
    }
  }

  /** 回放模式：上帝视角下每个任务的真实工作量 */
  works = new Map<number, number>()

  // ------------------------------------------------------------ 实时快照校正
  applySnapshot(s: Snapshot): void {
    this.advanceClock(s.t)
    this.policyLabel = s.policy?.label ?? this.policyLabel
    const seen = new Set<number>()
    for (const p of [...s.pending, ...s.running]) {
      seen.add(p.id)
      let j = this.jobs.get(p.id)
      if (!j) {
        const q = p as unknown as Record<string, unknown>
        this.apply({ ...q, t: Number(q.submit ?? s.t), ev: 'arrive', job: p.id })
        j = this.jobs.get(p.id)!
      }
      j.status = p.status === 'pending' ? 'pending' : ((p.phase ?? 'running') as JobStatus)
      if (p.status === 'pending' && j.gpus.length) this.release(j)
      j.gpus = p.gpus
      j.work = p.work
      j.live = { progress: p.progress, reported: p.reported_progress, estRemaining: p.est_remaining, realRemaining: p.real_remaining, runElapsed: p.run_elapsed }
    }
    for (const id of [...this.active])
      if (!seen.has(id)) {
        const j = this.jobs.get(id)!
        j.gpus = []
        j.status = 'done'
        this.active.delete(id)
      }
    this.prune()
    for (const sg of s.gpus) {
      const g = this.gpus.get(sg.id)
      if (!g) continue
      g.healthy = sg.healthy
      g.reservedFor = sg.reserved
      g.allocs = sg.allocs.map((a) => ({ job: a.job, group: a.group, share: a.share, slices: a.slices, mode: sg.mode }))
    }
    this.kpiOverride = {
      done: s.kpi.done, throughputH: s.kpi.throughput_h, avgWaitMin: s.kpi.avg_wait_min, util: s.kpi.util,
      queue: s.kpi.queue, running: s.kpi.running, jain: s.kpi.jain, ddlMissed: s.kpi.ddl_missed, preempts: s.kpi.preempts,
    }
    this.groupOverride = s.groups
    this.policyState = s.policy_state ?? null
    const heldMap: TimeSample['groups'] = {}
    for (const [gid, g] of Object.entries(s.groups)) heldMap[gid] = { held: g.held, pending: g.pending_jobs, pending_gpus: 0, attained_h: 0 }
    // 快照很密（高倍速下每几十秒仿真时间一张），走势图每仿真分钟留一个点就够
    const last = this.series[this.series.length - 1]
    if (!last || s.t - last.t >= 60 || s.t < last.t)
      this.series.push({ t: s.t, util: s.kpi.util, eff_util: s.kpi.eff_util, queue: s.kpi.queue, running: s.kpi.running, pending_gpus: 0, groups: heldMap, policy_state: s.policy_state })
    if (this.series.length > 3000) this.series.splice(0, this.series.length - 3000)
    this.version++
  }

  // ------------------------------------------------------------ 派生数据
  healthyCount(): number {
    let n = 0
    for (const g of this.gpus.values()) if (g.healthy) n++
    return n
  }

  entitled(): Map<string, number> {
    const n = this.healthyCount()
    return new Map(this.groups.map((g) => [g.id, n * g.share]))
  }

  heldByGroup(): Map<string, number> {
    const m = new Map<string, number>()
    for (const g of this.gpus.values())
      for (const a of g.allocs) {
        const f = a.mode === 'exclusive' ? 1 : a.mode === 'mig' ? a.slices / MIG_SLICES : Math.min(1, a.share)
        m.set(a.group, (m.get(a.group) ?? 0) + f)
      }
    return m
  }

  pendingGpusByGroup(): Map<string, number> {
    const m = new Map<string, number>()
    for (const j of this.activeJobs()) if (j.status === 'pending') m.set(j.group, (m.get(j.group) ?? 0) + j.gpuCount)
    return m
  }

  /** 每组排队中的任务（按本轮排队开始时间） */
  pendingByGroup(): Map<string, JobView[]> {
    const m = new Map<string, JobView[]>(this.groups.map((g) => [g.id, []]))
    for (const j of this.activeJobs()) if (j.status === 'pending') m.get(j.group)?.push(j)
    for (const l of m.values()) l.sort((a, b) => a.queueSince - b.queueSince || a.id - b.id)
    return m
  }

  /** 按版本号缓存：舞台每帧、React 面板每次渲染都会调用 */
  groupStatus() {
    if (this.gsCache?.v !== this.version) this.gsCache = { v: this.version, data: this.computeGroupStatus() }
    return this.gsCache.data
  }

  private computeGroupStatus(): { id: string; name: string; entitled: number; held: number; pending: number; satNow: number; satAvg: number }[] {
    const ent = this.entitled()
    const held = this.heldByGroup()
    const pend = this.pendingGpusByGroup()
    const pendJobs = new Map<string, number>()
    for (const j of this.activeJobs()) if (j.status === 'pending') pendJobs.set(j.group, (pendJobs.get(j.group) ?? 0) + 1)
    return this.groups.map((g) => {
      const o = this.groupOverride?.[g.id]
      const h = held.get(g.id) ?? 0
      const e = ent.get(g.id) ?? 0
      const target = Math.min(e, h + (pend.get(g.id) ?? 0))
      const act = this.activeInt.get(g.id) ?? 0
      return {
        id: g.id, name: g.name, entitled: o?.entitled ?? e, held: o?.held ?? h, pending: o?.pending_jobs ?? pendJobs.get(g.id) ?? 0,
        satNow: o?.sat_now ?? (target > 1e-9 ? Math.min(1, h / target) : 1),
        satAvg: o?.sat_avg ?? (act > 0 ? (this.satInt.get(g.id) ?? 0) / act : 1),
      }
    })
  }

  kpi(): Kpi {
    if (this.kpiOverride) return this.kpiOverride
    const hours = Math.max((this.t - this.t0) / 3600, 1e-6)
    let held = 0
    for (const v of this.heldByGroup().values()) held += v
    let queue = 0
    let running = 0
    for (const j of this.activeJobs()) {
      if (j.status === 'pending') queue++
      else if (j.gpus.length) running++
    }
    const sats = this.groupStatus().filter((g) => (this.activeInt.get(g.id) ?? 0) > 0).map((g) => g.satAvg)
    const sum = sats.reduce((a, b) => a + b, 0)
    const sq = sats.reduce((a, b) => a + b * b, 0)
    return {
      done: this.counters.done, throughputH: this.counters.done / hours,
      avgWaitMin: this.counters.done ? this.counters.waitSum / this.counters.done / 60 : 0,
      util: held / Math.max(1, this.healthyCount()), queue, running, jain: sats.length && sq ? (sum * sum) / (sats.length * sq) : 1,
      ddlMissed: this.counters.ddlMissed, preempts: this.counters.preempts,
    }
  }

  progressOf(j: JobView): number | null {
    if (j.live) return j.live.progress
    if (!j.work) return null
    return Math.min(1, (j.doneWork + (j.rate > 0 ? j.rate * (this.t - j.rateSince) : 0)) / j.work)
  }

  describeJob(j: JobView): string {
    return `${this.groupName(j.group)} · ${TYPE_LABEL[j.type] ?? j.type} #${j.id}`
  }
}

/** 回放播放器：按仿真时间推进事件流，支持暂停、倍速、拖动 */
export class ReplayPlayer {
  idx = 0
  t: number
  speed = 1200
  playing = true
  readonly tStart: number
  readonly tEnd: number
  private seriesIdx = 0

  store: ClusterStore
  replay: Replay

  constructor(store: ClusterStore, replay: Replay) {
    this.store = store
    this.replay = replay
    const evs = replay.events
    this.tStart = 0
    this.tEnd = Math.max(evs.length ? evs[evs.length - 1].t : 0, (replay.summary.duration_h as number) * 3600)
    this.t = this.tStart
    for (const j of replay.jobs) store.works.set(j.id, j.work)
    store.reset(this.tStart)
    const desc = (replay.summary as { policy_desc?: { label?: string } }).policy_desc
    store.policyLabel = desc?.label ?? replay.policy
  }

  tick(dtMs: number): void {
    if (!this.playing) return
    this.t = Math.min(this.tEnd, this.t + (dtMs / 1000) * this.speed)
    this.applyUntil(this.t)
    if (this.t >= this.tEnd) this.playing = false
  }

  private applyUntil(t: number): void {
    const evs = this.replay.events
    while (this.idx < evs.length && evs[this.idx].t <= t) this.store.apply(evs[this.idx++])
    const ts = this.replay.timeseries
    while (this.seriesIdx < ts.length && ts[this.seriesIdx].t <= t) {
      const s = ts[this.seriesIdx++]
      this.store.series.push(s)
      if (s.policy_state) this.store.policyState = s.policy_state
    }
    this.store.advanceClock(t)
  }

  seek(t: number): void {
    const s = this.store
    s.animate = false
    s.reset(this.tStart)
    for (const j of this.replay.jobs) s.works.set(j.id, j.work)
    this.idx = 0
    this.seriesIdx = 0
    this.t = Math.max(this.tStart, Math.min(this.tEnd, t))
    this.applyUntil(this.t)
    s.animate = true
  }
}
