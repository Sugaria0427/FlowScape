/** 网关 HTTP / WebSocket 访问 */
import type { DaemonHdr, Meta, Replay, SimEvent, Snapshot } from './types'

async function j<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, init)
  if (!r.ok) {
    let msg = `${r.status} ${r.statusText}`
    try {
      const b = await r.json()
      msg = b.detail || msg
    } catch {
      /* 非 JSON 错误体 */
    }
    throw new Error(msg)
  }
  return r.json() as Promise<T>
}

const post = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

export const api = {
  meta: (scenario = 'baseline_day') => j<Meta>(`/api/meta?scenario=${encodeURIComponent(scenario)}`),
  replay: (scenario: string, policy: string, seed = 1) =>
    j<Replay>(`/api/replay?scenario=${encodeURIComponent(scenario)}&policy=${encodeURIComponent(policy)}&seed=${seed}`),
  daemonStatus: () => j<{ online: boolean; hdr: DaemonHdr | null; daemon_built: boolean }>('/api/daemon/status'),
  daemonStart: (b: { scenario: string; policies: string[]; speed: number; seed?: number }) =>
    j<{ ok: boolean; msg: string }>('/api/daemon/start', post(b)),
  daemonStop: () => j<{ ok: boolean }>('/api/daemon/stop', post({})),
  ctl: (cmd: string) => j<{ ok: boolean; resp: string }>('/api/ctl', post({ cmd })),
  labRun: (b: { scenarios: string[]; policies: string[]; seeds: number[]; loads: number[]; plots: boolean }) =>
    j<LabJob>('/api/lab/run', post(b)),
  labJob: (id: string) => j<LabJob>(`/api/lab/jobs/${id}`),
  labJobs: () => j<LabJob[]>('/api/lab/jobs'),
}

export interface LabJob {
  id: string
  status: 'running' | 'done' | 'error'
  done: number
  total: number
  elapsed_s: number
  error: string
  spec: { scenarios: string[]; policies: string[]; seeds: number[]; loads: (number | null)[] }
  table?: { scenario: string; policy: string; load: number | null; [m: string]: { mean: number; std: number } | string | number | null }[]
  groups?: Record<string, string>[]
  files?: string[]
}

/** 实时 WebSocket：自动重连；按引擎号分发事件与快照 */
/** 网关按仿真时间抽样保存的指标历史（每 5 分钟一个），新连上的页面用它补全走势图 */
export interface LiveSample {
  t: number
  util: number
  eff_util: number
  queue: number
  running: number
  groups: Record<string, { held: number; pending: number }>
}

export type LiveMsg =
  | { type: 'init'; hdr: DaemonHdr | null; snaps: Record<string, Snapshot>; events: Record<string, SimEvent[]>; series?: Record<string, LiveSample[]>; online: boolean }
  | { type: 'hdr'; hdr: DaemonHdr }
  | { type: 'events'; e: number; items: SimEvent[] }
  | { type: 'snap'; e: number; data: Snapshot }
  | { type: 'online' }
  | { type: 'offline' }
  | { type: 'ctl_result'; ok: boolean; resp: string; req?: number }

export class LiveSocket {
  private ws: WebSocket | null = null
  private closed = false
  private timer: number | undefined
  onMessage: (m: LiveMsg) => void = () => {}
  onStatus: (connected: boolean) => void = () => {}

  connect(): void {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws'
    const ws = new WebSocket(`${proto}://${location.host}/ws`)
    this.ws = ws
    ws.onopen = () => this.onStatus(true)
    ws.onmessage = (e) => this.onMessage(JSON.parse(e.data) as LiveMsg)
    ws.onclose = () => {
      this.onStatus(false)
      if (!this.closed) this.timer = window.setTimeout(() => this.connect(), 1500)
    }
  }

  send(cmd: string): void {
    this.ws?.send(JSON.stringify({ type: 'ctl', cmd }))
  }

  close(): void {
    this.closed = true
    window.clearTimeout(this.timer)
    this.ws?.close()
  }
}
