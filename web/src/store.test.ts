/**
 * 前端 reducer 与引擎真实状态对账：用引擎批处理导出的完整事件流喂给 ClusterStore，
 * 在每个采样时刻比较各组占卡数、排队任务数，结束时比较每个任务的最终状态。
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import { ClusterStore, ReplayPlayer } from './store'
import type { ClusterMeta, Replay } from './types'

const REPO = resolve(__dirname, '../..')

function clusterMeta(): ClusterMeta {
  const c = JSON.parse(readFileSync(join(REPO, 'config/cluster.json'), 'utf-8'))
  const g = JSON.parse(readFileSync(join(REPO, 'config/groups.json'), 'utf-8'))
  const wsum = g.groups.reduce((a: number, x: { weight: number }) => a + x.weight, 0)
  const nodes = c.nodes.map((n: { name: string; inter: string; model: string; count: number; nvlink_domain: number }) => {
    const dom = c.gpu_models[n.model].nvlink ? n.nvlink_domain : 0
    return {
      name: n.name, inter: n.inter, model: n.model,
      gpus: Array.from({ length: n.count }, (_, i) => ({ id: `${n.name}/g${i}`, index: i, domain: dom ? `${n.name}/d${Math.floor(i / dom)}` : null })),
    }
  })
  return {
    scenario: 'test', models: c.gpu_models, nodes,
    groups: g.groups.map((x: { id: string; name: string; weight: number }) => ({ ...x, share: x.weight / wsum, diurnal: [], diurnal_name: 'flat' })),
    job_types: g.job_types, total_gpus: nodes.reduce((a: number, n: { gpus: unknown[] }) => a + n.gpus.length, 0), total_capacity: 0,
  } as ClusterMeta
}

function exportReplay(scenario: string, policy: string): Replay {
  const out = join(mkdtempSync(join(tmpdir(), 'flowscape-')), 'r.json')
  execFileSync('uv', ['run', '--project', join(REPO, 'engine'), 'gpusim', 'batch', scenario, policy, '--events', '--out', out], { stdio: 'ignore' })
  const r = JSON.parse(readFileSync(out, 'utf-8'))
  return { ...r, scenario, policy, seed: 1, cluster: clusterMeta() } as Replay
}

describe.each([
  ['tide', 'hcfs'],
  ['nlp_flood', 'mlfq@pack'],
])('reducer 与引擎对账：%s / %s', (scenario, policy) => {
  const r = exportReplay(scenario, policy)

  it('每个采样时刻的各组占卡数与排队数一致', () => {
    const store = new ClusterStore(r.cluster)
    store.animate = false
    let checked = 0
    let i = 0
    for (const s of r.timeseries) {
      // 采样发生在同一时刻的事件之前：只应用严格早于采样时刻的事件
      while (i < r.events.length && r.events[i].t < s.t) store.apply(r.events[i++])
      const held = store.heldByGroup()
      for (const [gid, v] of Object.entries(s.groups)) expect(held.get(gid) ?? 0).toBeCloseTo(v.held, 1)
      expect(store.kpi().queue).toBe(s.queue)
      checked++
    }
    expect(checked).toBeGreaterThan(100)
  }, 120_000)

  it('回放结束时每个任务的最终状态一致，未结束任务集合为空', () => {
    const store = new ClusterStore(r.cluster)
    const player = new ReplayPlayer(store, r)
    player.seek(player.tEnd + 1)
    const want: Record<string, string> = { done: 'done', timeout: 'timeout', failed: 'failed' }
    for (const j of r.jobs) {
      if (!want[j.status]) continue
      expect(store.jobs.get(j.id)?.status, `#${j.id}`).toBe(want[j.status])
    }
    const unfinished = r.jobs.filter((j) => !want[j.status]).length
    expect(store.active.size).toBe(unfinished)
  }, 120_000)

  it('实时模式裁剪只删除已结束任务', () => {
    const store = new ClusterStore(r.cluster)
    store.pruneTerminal = true
    for (const ev of r.events) store.apply(ev)
    for (const id of store.active) expect(store.jobs.has(id)).toBe(true)
    expect(store.jobs.size).toBeLessThanOrEqual(Math.max(3000, store.active.size))
  }, 120_000)
})
