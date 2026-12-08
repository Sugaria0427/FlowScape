/** 公平性：各组配额满足率与 slowdown 点图、汇总表、各策略占卡小多图、vruntime 赛跑 */
import { useMemo, useState } from 'react'

import { useApp, useMeta, useReplays } from '../app-state'
import { Chart, baseOption, bucketMean, cssVar, dotPlotOption, groupCss, isOurs, policyColor, shortLabel, timeAxis } from '../charts'
import { Chip } from '../components/viz/Chip'
import { VuMeters } from '../components/viz/HeadPanels'
import { InlineBar } from '../components/viz/InlineBar'
import type { Meta, Replay } from '../types'

const POLICY_CHOICES = ['hcfs', 'stride', 'drf', 'fairshare', 'mlfq', 'fcfs_easy', 'sjf', 'edf']

export function FairnessPage() {
  const { meta } = useMeta()
  const [scenario, setScenario] = useState('nlp_flood')
  const [pols, setPols] = useState(['hcfs', 'stride', 'drf', 'fcfs_easy'])
  const { data, loading, error } = useReplays(scenario, pols)
  // 表头显示本项目算法（没选就用第一个策略）的各组配额满足率
  const main = data?.find((r) => isOurs(r.policy)) ?? data?.[0]

  const toggle = (p: string) =>
    setPols((xs) => (xs.includes(p) ? (xs.length > 1 ? xs.filter((x) => x !== p) : xs) : xs.length >= 4 ? xs : [...xs, p]))

  return (
    <div className="page-body">
      <div className="page-head has-panel">
        <h1>公平性</h1>
        <p>每个课题组按出资占一份保底配额。好的调度既不让一个组长期霸占集群，也不让借用闲置卡的组在别人回来后赖着不走。配额满足率 = 实际占卡 ÷ min(保底配额, 当时的需求)，1 表示该组要的保底份额都拿到了。</p>
        <VuMeters title={`${shortLabel(meta?.presets.find((x) => x.name === main?.policy)?.label ?? '本项目算法')} 下各组拿到的保底份额`}
          groups={(meta?.cluster.groups ?? []).map((g) => ({ id: g.id, name: g.name, value: main ? Number(main.summary.groups[g.id]?.satisfaction ?? NaN) : null }))
            .map((g) => ({ ...g, value: g.value != null && isFinite(g.value) ? g.value : null }))} />
      </div>
      <div className="controls">
        <label className="field">
          <span className="lbl">场景</span>
          <select value={scenario} onChange={(e) => setScenario(e.target.value)}>
            {meta?.scenarios.map((s) => <option key={s.name} value={s.name}>{s.title}</option>)}
          </select>
        </label>
        <div className="field">
          <span className="lbl">对比策略（最多 4 个，同一随机种子）</span>
          <div className="chips" role="group" aria-label="对比策略">
            {POLICY_CHOICES.map((p) => {
              const on = pols.includes(p)
              return (
                <Chip key={p} on={on} color={policyColor(p)} disabled={!on && pols.length >= 4} onClick={() => toggle(p)}
                  title={meta?.presets.find((x) => x.name === p)?.label}>
                  {shortLabel(meta?.presets.find((x) => x.name === p)?.label ?? p)}
                </Chip>
              )
            })}
          </div>
        </div>
      </div>
      {meta && <GroupKey groups={meta.cluster.groups} />}
      {loading && <p className="state">正在让 {pols.length} 个策略跑同一个场景，第一次每个约 5 秒</p>}
      {error && <p className="error">{error}</p>}
      {data && meta && <FairCharts data={data} meta={meta} scenario={scenario} />}
    </div>
  )
}

export function GroupKey({ groups }: { groups: Meta['cluster']['groups'] }) {
  return (
    <ul className="groupkey" aria-label="课题组颜色">
      {groups.map((g) => (
        <li key={g.id}><i style={{ background: `var(--g-${g.id})` }} />{g.name}<span>保底 {(g.share * 100).toFixed(0)}%</span></li>
      ))}
    </ul>
  )
}

function FairCharts({ data, meta, scenario }: { data: Replay[]; meta: Meta; scenario: string }) {
  const { theme } = useApp() // 主题变化时按新的 CSS 变量重算配色
  const groups = data[0].cluster.groups
  const label = (p: string) => shortLabel(meta.presets.find((x) => x.name === p)?.label ?? p)
  const total = data[0].cluster.total_gpus

  const opts = useMemo(() => {
    const base = baseOption()
    const ink2 = cssVar('--ink-2')
    const rows = groups.map((g) => ({ id: g.id, name: g.name }))
    const series = (key: string) => data.map((r) => ({ name: label(r.policy), policy: r.policy, values: groups.map((g) => Number(r.summary.groups[g.id]?.[key] ?? NaN)) }))
    const hc = data.find((r) => isOurs(r.policy))
    const others = data.filter((r) => !isOurs(r.policy))
    // 右侧注记：HCFS 与同一行里最好的基线之差
    // 窄屏上右侧注记会把绘图区挤没，差距改在汇总表里看
    const delta = (key: string, higher: boolean, fmt: (d: number) => string) =>
      hc && others.length && window.innerWidth > 720
        ? groups.map((g) => {
            const h = Number(hc.summary.groups[g.id]?.[key])
            const vs = others.map((r) => Number(r.summary.groups[g.id]?.[key])).filter(isFinite)
            if (!isFinite(h) || !vs.length) return ''
            const best = higher ? Math.max(...vs) : Math.min(...vs)
            return fmt(higher ? h - best : best - h)
          })
        : undefined
    const sat = dotPlotOption({
      rows, series: series('satisfaction'),
      x: { min: 0, max: 1, fmt: (v) => `${Math.round(v * 100)}%`, name: '越靠右越好' },
      notes: delta('satisfaction', true, (d) => (Math.abs(d) < 0.005 ? '与最好的基线持平' : `${d > 0 ? '比最好的基线高' : '比最好的基线低'} ${Math.abs(d * 100).toFixed(0)} 点`)),
    })
    const slow = dotPlotOption({
      rows, series: series('avg_slowdown'),
      x: { log: true, min: 1, fmt: (v) => `${+v.toFixed(1)}×`, name: '越靠左越好（对数轴）' },
      notes: delta('avg_slowdown', false, (d) => (Math.abs(d) < 0.05 ? '与最好的基线持平' : d > 0 ? `比最好的基线低 ${d.toFixed(1)}` : `比最好的基线高 ${(-d).toFixed(1)}`)),
    })
    const timeline = data.map((r) => ({
      ...base,
      grid: { left: 34, right: 10, top: 10, bottom: 24 },
      legend: { show: false },
      tooltip: { ...(base.tooltip as object), valueFormatter: (v: unknown) => (typeof v === 'number' ? v.toFixed(1) + ' 卡' : String(v)) },
      xAxis: { ...(base.xAxis as object), ...timeAxis(0, (r.summary.duration_h as number) * 3600, 4) },
      yAxis: { ...(base.yAxis as object), type: 'value', max: total, interval: total / 2 },
      animation: false,
      series: groups.map((g) => ({
        name: g.name, type: 'line', stack: 'h', showSymbol: false, lineStyle: { width: 0 },
        areaStyle: { color: groupCss(g.id), opacity: 0.9 }, itemStyle: { color: groupCss(g.id) },
        // 30 分钟均值：小图只看谁占了大头，逐事件阶梯在这个尺寸下只剩噪声
        data: bucketMean(r.timeseries, 1800, (s) => s.groups[g.id]?.held ?? 0),
      })),
    }))
    const race = hc && {
      ...base,
      grid: { left: 48, right: 20, top: 52, bottom: 28 },
      legend: { ...(base.legend as object), data: groups.map((g) => g.name), left: 'auto', right: 0 },
      xAxis: { ...(base.xAxis as object), ...timeAxis(0, (hc.summary.duration_h as number) * 3600, 8) },
      yAxis: { ...(base.yAxis as object), type: 'value', min: (v: { min: number }) => Math.min(0, Math.floor(v.min / 10) * 10), name: '领先最落后组（集群·时）', nameLocation: 'end', nameGap: 16, nameTextStyle: { color: ink2, fontSize: 12, align: 'left', padding: [0, 0, 0, -40] } },
      series: groups.map((g) => ({
        name: g.name, type: 'line', showSymbol: false, lineStyle: { width: 2, color: groupCss(g.id) }, itemStyle: { color: groupCss(g.id) },
        data: hc.timeseries.filter((s) => s.policy_state?.vruntime_lead_h).map((s) => [s.t, s.policy_state!.vruntime_lead_h![g.id] ?? 0]),
      })),
    }
    return { sat, slow, timeline, race }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, groups, theme])

  const rows: [string, string, boolean, (v: number) => string][] = [
    ['最吃亏组的配额满足率', 'min_group_satisfaction', true, (v) => `${(v * 100).toFixed(1)}%`],
    ['组间 Jain 公平指数', 'jain_satisfaction', true, (v) => v.toFixed(3)],
    ['最吃亏组平均 slowdown', 'worst_group_slowdown', false, (v) => v.toFixed(2)],
    ['平均排队（分钟）', 'avg_wait_min', false, (v) => v.toFixed(1)],
    ['DDL 错过率', 'ddl_miss_rate', false, (v) => `${(v * 100).toFixed(1)}%`],
    ['抢占次数', 'preempts', false, (v) => String(v)],
  ]

  return (
    <>
      <Finding data={data} label={label} scenario={meta.scenarios.find((s) => s.name === scenario)?.title ?? scenario} />
      <div className="cols">
        <section className="section">
          <header><h2>各组拿到的保底份额</h2></header>
          <p className="sub">每行一个课题组，每个点是一个策略的平均配额满足率；细线的长短就是策略之间的差距。</p>
          <Chart option={opts.sat} className="chart dot-chart" />
        </section>
        <section className="section">
          <header><h2>各组的平均 slowdown</h2></header>
          <p className="sub">实际完成时间 ÷ 独占最快卡时的完成时间。1× 表示一点没被耽误。</p>
          <Chart option={opts.slow} className="chart dot-chart" />
        </section>
      </div>
      <section className="section">
        <header><h2>汇总</h2><span className="sub">单次运行（种子 1），每行最优值加粗并用高亮条标出。多种子的均值与标准差请到"实验室"。</span></header>
        <div style={{ overflowX: 'auto' }}>
          <table className="data">
            <thead>
              <tr><th>指标</th>{data.map((r) => <th key={r.policy}><span className="th-pol"><i style={{ background: policyColor(r.policy) }} />{label(r.policy)}</span></th>)}</tr>
            </thead>
            <tbody>
              {rows.map(([l, k, higher, f]) => {
                const vals = data.map((r) => Number(r.summary[k]))
                const best = higher ? Math.max(...vals) : Math.min(...vals)
                const max = Math.max(...vals.map(Math.abs), 1e-9)
                return (
                  <tr key={k}>
                    <td>{l}<span className="muted">{higher ? '　越高越好' : '　越低越好'}</span></td>
                    {vals.map((v, i) => <td key={i}><InlineBar text={f(v)} frac={Math.abs(v) / max} best={v === best} color={policyColor(data[i].policy)} /></td>)}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </section>
      <section className="section">
        <header><h2>各策略下谁占着卡</h2><span className="sub">堆叠面积，顶端为全集群 {total} 卡；四张图的纵轴一致，可以直接比。</span></header>
        <div className="multiples">
          {opts.timeline.map((o, i) => (
            <figure key={i}>
              <figcaption><i style={{ background: policyColor(data[i].policy) }} />{label(data[i].policy)}</figcaption>
              <Chart option={o as never} className="chart mini-chart" />
            </figure>
          ))}
        </div>
      </section>
      {opts.race && (
        <section className="section">
          <header><h2>HCFS 的 vruntime 赛跑</h2></header>
          <p className="sub">各组按配额折算后的累计用量，相对落后最多的组。线越往上，这个组越"欠别人"，调度器会让它往后排；线收拢说明各组被拉回到同一起跑线。</p>
          <Chart option={opts.race as never} className="chart race-big" />
        </section>
      )}
    </>
  )
}

/** 由数据生成的一句结论：数字全部来自本次运行，HCFS 不占优时如实写 */
function Finding({ data, label, scenario }: { data: Replay[]; label: (p: string) => string; scenario: string }) {
  const minSat = (r: Replay) => Number(r.summary.min_group_satisfaction)
  const jain = (r: Replay) => Number(r.summary.jain_satisfaction)
  const byMin = [...data].sort((a, b) => minSat(b) - minSat(a))
  const byJain = [...data].sort((a, b) => jain(b) - jain(a))
  const hc = data.find((r) => isOurs(r.policy))
  if (!hc || data.length < 2) {
    const top = byMin[0]
    return <p className="finding">在「{scenario}」下，{label(top.policy)} 让最吃亏的课题组拿到最多的保底份额：<b>{(minSat(top) * 100).toFixed(0)}%</b>。</p>
  }
  const rival = byMin.find((r) => r !== hc)!
  const d = (minSat(hc) - minSat(rival)) * 100
  const rank = byJain.indexOf(hc) + 1
  return (
    <p className="finding">
      在「{scenario}」下，{label(hc.policy)} 让最吃亏的课题组也拿到 <b>{(minSat(hc) * 100).toFixed(0)}%</b> 的保底份额，
      {Math.abs(d) < 0.5 ? `与 ${label(rival.policy)} 持平` : `比${d > 0 ? '次优' : '最优'}的 ${label(rival.policy)} ${d > 0 ? '高' : '低'} `}
      {Math.abs(d) >= 0.5 && <><b>{Math.abs(d).toFixed(1)}</b> 个百分点</>}；
      组间 Jain 公平指数 <b>{jain(hc).toFixed(3)}</b>，{rank === 1 ? `${data.length} 个策略里最高` : `在 ${data.length} 个策略里排第 ${rank}`}。
    </p>
  )
}
