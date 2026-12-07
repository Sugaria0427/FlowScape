/** 与引擎 / 网关交换的数据结构（字段名与 engine/gpusim 输出一致） */

export interface ModelSpec {
  name: string
  mem: number
  speed: number
  mig: boolean
  mps: boolean
  nvlink: boolean
  arch: number
  tier: number
}

export interface ClusterMeta {
  scenario: string
  models: Record<string, ModelSpec>
  nodes: { name: string; inter: string; model: string; gpus: { id: string; index: number; domain: string | null }[] }[]
  groups: {
    id: string
    name: string
    weight: number
    share: number
    users: number
    rate_per_h: number
    mix: Record<string, number>
    diurnal: number[]
    diurnal_name: string
    split_prob: number
  }[]
  job_types: Record<string, Record<string, unknown>>
  total_gpus: number
  total_capacity: number
}

export interface ScenarioMeta {
  name: string
  title: string
  description: string
  duration_h: number
  load: number
  /** 场景事件（突发、节点故障），不含任务构成 */
  events?: ScenarioEvent[]
  /** 各组逐小时的期望到达率（个/时），网关按生成器同一公式算出 */
  arrivals?: Record<string, number[]>
}

export interface ScenarioEvent {
  kind: 'burst' | 'node_down' | string
  at_h: number
  dur_h: number
  group?: string
  node?: string
  factor?: number
}

export interface PresetMeta {
  name: string
  label: string
  queue: string
  placement: string
  backfill: string
  preempt: string
  ours: boolean
}

export interface Meta {
  scenarios: ScenarioMeta[]
  presets: PresetMeta[]
  cluster: ClusterMeta
}

/** 调度事件（engine/gpusim/sim/engine.py 的 emit） */
export interface SimEvent {
  t: number
  ev: string
  job?: number
  group?: string
  [k: string]: unknown
}

export interface Explain {
  policy?: string
  rank?: number
  queue_len?: number
  score?: number
  breakdown?: Record<string, unknown>
  placement?: { gpus: string[]; mode: string; slices: number; link: string; note: string; candidates: Record<string, unknown>[] }
  guaranteed?: boolean
  backfilled?: boolean
  cost?: Record<string, number | boolean>
  verdict?: {
    beneficiary: number
    gain: number
    cost: number
    worth: boolean
    gain_detail: Record<string, number>
    victims: Record<string, unknown>[]
    target_gpus: string[]
  }
  reason?: string
  text?: string
  drain_h?: number
}

export interface Segment {
  start: number
  end: number | null
  phase: string
  gpus: string[]
  rate: number
  note: string
}

export interface JobRecord {
  id: number
  group: string
  user: string
  type: string
  gpu_count: number
  mem: number
  work: number
  walltime: number
  submit: number
  deadline: number | null
  status: string
  first_start: number | null
  finish: number | null
  queue_time: number
  jct: number | null
  slowdown: number | null
  preempts: number
  migrations: number
  fails: number
  lost_work: number
  ddl_missed: boolean
  acc: Record<string, number>
}

export interface TimeSample {
  t: number
  util: number
  eff_util: number
  queue: number
  running: number
  pending_gpus: number
  groups: Record<string, { held: number; pending: number; pending_gpus: number; attained_h: number }>
  policy_state?: { vruntime_lead_h?: Record<string, number>; quota?: Record<string, number>; held?: Record<string, number> }
}

export interface Summary {
  policy: string
  scenario: string
  [k: string]: unknown
  groups: Record<string, Record<string, number | string>>
}

export interface Replay {
  scenario: string
  policy: string
  seed: number
  summary: Summary
  events: SimEvent[]
  trajectories: Record<string, Segment[]>
  jobs: JobRecord[]
  timeseries: TimeSample[]
  cluster: ClusterMeta
}

/** 实时模式：共享内存头部 */
export interface DaemonHdr {
  sim_now: number
  speed: number
  paused: boolean
  n_engines: number
  daemon_pid: number
  jobs_submitted: number
  scenario: string
  engines: { policy: string; pid: number; restarts: number }[]
  groups: { id: string; burst_factor: number; burst_type: number; gen_pid: number; submitted: number }[]
}

/** 实时模式：引擎快照中的任务（job_public） */
export interface JobPublic {
  id: number
  group: string
  type: string
  status: string
  phase: string | null
  gpus: string[]
  progress: number
  reported_progress: number | null
  est_remaining: number
  real_remaining: number | null
  run_elapsed: number
  wait: number
  queue_time: number
  walltime: number
  rate: number
  work: number
}

export interface Snapshot {
  t: number
  policy: { name: string; label: string }
  gpus: { id: string; healthy: boolean; allocs: { job: number; group: string; share: number; slices: number; phase: string | null }[]; reserved: number | null; mode: string }[]
  groups: Record<string, { name: string; entitled: number; held: number; borrowed: number; pending_jobs: number; sat_now: number; sat_avg: number }>
  kpi: Record<string, number>
  policy_state?: TimeSample['policy_state']
  pending: JobPublic[]
  running: JobPublic[]
}
