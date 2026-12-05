/** 公平性：各组占卡时间线、配额满足率、slowdown、vruntime 赛跑 */
import { useMemo, useState } from 'react'

import { useMeta, useReplays } from '../app-state'
import { Chart, baseOption, cssVar, groupCss } from '../charts'
import { clock } from '../theme'
import type { Replay } from '../types'

const POLICY_CHOICES = ['hcfs', 'stride', 'drf', 'fairshare', 'mlfq', 'fcfs_easy', 'sjf', 'edf']
const BASE_GRAYS = ['#8a9aa8', '#5f6f7c', '#b8c2cb', '#44525e', '#a3adb6']

export function policyColor(p: string, i: number): string {
  return p.startsWith('hcfs') ? cssVar('--g-nlp') : BASE_GRAYS[i % BASE_GRAYS.length]
}

export function FairnessPage() {
  const { meta } = useMeta()
  const [scenario, setScenario] = useState('nlp_flood')
  const [pols, setPols] = useState(['hcfs', 'stride', 'drf', 'fcfs_easy'])
  const { data, loading, error } = useReplays(scenario, pols)

  const toggle = (p: string) =>
    setPols((xs) => (xs.includes(p) ? xs.filter((x) => x !== p) : xs.length >= 4 ? xs : [...xs, p]))

  return (
    <div className="pad">
      <h1>公平性</h1>
      <p className="lead">
        每个课题组按出资占一份保底配额。好的调度既不让一个组长期霸占集群，也不让借用闲置卡的组在别人回来后赖着不走。
        配额满足率 = 实际占卡 ÷ min(保底配额, 当时的需求)，1 表示该组要的保底份额都拿到了。
      </p>
      <div className="toolbar">
        <select value={scenario} onChange={(e) => setScenario(e.target.value)} aria-label="场景">
          {meta?.scenarios.map((s) => <option key={s.name} value={s.name}>{s.title}</option>)}
        </select>
        <div className="checks" role="group" aria-label="对比策略（最多 4 个）">
          {POLICY_CHOICES.map((p) => (
            <label key={p}><input type="checkbox" checked={pols.includes(p)} onChange={() => toggle(p)} />{meta?.presets.find((x) => x.name === p)?.label ?? p}</label>
          ))}
        </div>
      </div>
      {loading && <p className="muted">正在为 {pols.length} 个策略运行同一场景（首次约 5 秒/个）……</p>}
      {error && <p className="error">{error}</p>}
      {data && <FairCharts data={data} />}
    </div>
  )
}

function FairCharts({ data }: { data: Replay[] }) {
  const groups = data[0].cluster.groups
  const opts = useMemo(() => {
    const base = baseOption()
    const ink2 = cssVar('--ink-2')
    const total = data[0].cluster.total_gpus
    const timeline = data.map((r) => ({
      ...base,
      grid: { left: 40, right: 12, top: 12, bottom: 24 },
      legend: { show: false },
      xAxis: { ...(base.xAxis as object), type: 'value', max: (r.summary.duration_h as number) * 3600, axisLabel: { color: ink2, formatter: (v: number) => `${Math.round(v / 3600)}h` } },
      yAxis: { ...(base.yAxis as object), type: 'value', max: total },
      animation: false,
      series: groups.map((g) => ({
        name: g.name, type: 'line', stack: 'h', showSymbol: false, lineStyle: { width: 0 },
        areaStyle: { color: groupCss(g.id), opacity: 0.9 }, itemStyle: { color: groupCss(g.id) },
        data: r.timeseries.map((s) => [s.t, s.groups[g.id]?.held ?? 0]),
      })),
    }))
    const catAxis = { ...(base.xAxis as object), type: 'category', data: groups.map((g) => g.name), axisLabel: { color: ink2, interval: 0, width: 56, overflow: 'break', fontSize: 11 } }
    const bars = (key: string, name: string) => ({
      ...base,
      legend: { ...(base.legend as object), data: data.map((r) => r.policy) },
      tooltip: { ...(base.tooltip as object), trigger: 'axis' },
      xAxis: catAxis,
      yAxis: { ...(base.yAxis as object), type: 'value', name },
      series: data.map((r, i) => ({
        name: r.policy, type: 'bar', barGap: '10%', itemStyle: { color: policyColor(r.policy, i), borderRadius: [3, 3, 0, 0] },
        data: groups.map((g) => Number(r.summary.groups[g.id]?.[key] ?? 0)),
      })),
    })
    const hcfs = data.find((r) => r.policy.startsWith('hcfs'))
    const race = hcfs && {
      ...base,
      legend: { ...(base.legend as object), data: groups.map((g) => g.name) },
      xAxis: { ...(base.xAxis as object), type: 'value', axisLabel: { color: ink2, formatter: (v: number) => clock(v).hhmm } },
      yAxis: { ...(base.yAxis as object), type: 'value', name: '领先最小值（集群·时）' },
      series: groups.map((g) => ({
        name: g.name, type: 'line', showSymbol: false, lineStyle: { width: 2, color: groupCss(g.id) }, itemStyle: { color: groupCss(g.id) },
        data: hcfs.timeseries.filter((s) => s.policy_state?.vruntime_lead_h).map((s) => [s.t, s.policy_state!.vruntime_lead_h![g.id] ?? 0]),
      })),
    }
    return { timeline, sat: bars('satisfaction', '满足率'), slow: bars('avg_slowdown', '平均 slowdown'), race }
  }, [data, groups])

  const rows: [string, string, boolean, (v: number) => string][] = [
    ['组间 Jain 公平指数', 'jain_satisfaction', true, (v) => v.toFixed(3)],
    ['最低组配额满足率', 'min_group_satisfaction', true, (v) => `${(v * 100).toFixed(1)}%`],
    ['最惨组平均 slowdown', 'worst_group_slowdown', false, (v) => v.toFixed(2)],
    ['平均排队（分钟）', 'avg_wait_min', false, (v) => v.toFixed(1)],
    ['DDL 错过率', 'ddl_miss_rate', false, (v) => `${(v * 100).toFixed(1)}%`],
    ['抢占次数', 'preempts', false, (v) => String(v)],
  ]
  return (
    <>
      <div className="panel" style={{ marginBottom: 18, overflowX: 'auto' }}>
        <h3>汇总</h3>
        <p className="sub">单次运行（种子 1）。多种子统计请到"实验室"。每行最优值加粗。</p>
        <table className="data">
          <thead><tr><th>指标</th>{data.map((r) => <th key={r.policy}>{r.policy}</th>)}</tr></thead>
          <tbody>
            {rows.map(([l, k, higher, f]) => {
              const vals = data.map((r) => Number(r.summary[k]))
              const best = higher ? Math.max(...vals) : Math.min(...vals)
              return (
                <tr key={k}><td>{l}</td>{vals.map((v, i) => <td key={i} className={v === best ? 'best' : ''}>{f(v)}</td>)}</tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <div className="grid2">
        <div className="panel">
          <h3>各组配额满足率</h3>
          <p className="sub">越接近 1 越好；本项目算法为蓝色，基线为灰色。</p>
          <Chart option={opts.sat as never} />
        </div>
        <div className="panel">
          <h3>各组平均 slowdown</h3>
          <p className="sub">实际完成时间 ÷ 独占最快卡时的完成时间，越低越好。</p>
          <Chart option={opts.slow as never} />
        </div>
        {opts.timeline.map((o, i) => (
          <div className="panel" key={i}>
            <h3>{(data[i].summary as unknown as { policy_desc?: { label: string } }).policy_desc?.label ?? data[i].policy}：各组占用卡数</h3>
            <p className="sub">堆叠面积，顶端为全集群 {data[0].cluster.total_gpus} 卡。</p>
            <Chart option={o as never} />
          </div>
        ))}
        {opts.race && (
          <div className="panel">
            <h3>HCFS 的 vruntime 赛跑</h3>
            <p className="sub">各组按配额折算后的累计用量，相对落后最多的组。线越往上，这个组越"欠别人"，调度器会让它往后排。</p>
            <Chart option={opts.race as never} />
          </div>
        )}
      </div>
      <GroupLegend groups={groups} />
    </>
  )
}

function GroupLegend({ groups }: { groups: Replay['cluster']['groups'] }) {
  return (
    <p className="muted" style={{ display: 'flex', gap: 14, flexWrap: 'wrap', marginTop: 12, fontSize: 13 }}>
      {groups.map((g) => (
        <span key={g.id}><i style={{ display: 'inline-block', width: 10, height: 10, background: groupCss(g.id), marginRight: 4 }} />{g.name}（保底 {(g.share * 100).toFixed(0)}%）</span>
      ))}
    </p>
  )
}
