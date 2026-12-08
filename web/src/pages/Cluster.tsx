/** 集群与课题组：机架图、配额构成、每组画像、提交节奏热力图 */
import { useMemo, useState } from 'react'

import { useApp, useMeta } from '../app-state'
import { Chart, baseOption, cellSeries, cssVar, groupCss, inkOn, mix } from '../charts'
import { TYPE_LABEL } from '../theme'
import type { ClusterMeta } from '../types'
import { GatewayDown } from './Live'

const TYPE_ORDER = ['debug', 'inference', 'train', 'train_dist', 'ddl']
const TYPE_TONE = ['#b7d3f6', '#86b6ef', '#5598e7', '#256abf', '#104281'] // 同一色相由浅到深：任务从轻到重

export function ClusterPage() {
  const [scenario, setScenario] = useState('baseline_day')
  const [asTable, setAsTable] = useState(false)
  const { theme } = useApp() // 主题变化时按新的 CSS 变量重算配色
  const { meta, error } = useMeta(scenario)
  const c = meta?.cluster

  const heat = useMemo(() => {
    if (!c) return null
    const base = baseOption()
    const bg = cssVar('--bg')
    const rows = c.groups
    const vals = rows.map((g) => Array.from({ length: 24 }, (_, h) => g.rate_per_h * (g.diurnal?.[h] ?? 1)))
    const peaks = vals.map((r) => Math.max(...r, 1e-9))
    const data = rows.flatMap((g, y) => vals[y].map((v, h) => ({
      value: [h, y, +v.toFixed(2)],
      itemStyle: { color: mix(bg, groupCss(g.id), 0.08 + 0.92 * (v / peaks[y])) },
    })))
    return {
      ...base,
      grid: { left: 150, right: 16, top: 8, bottom: 30 },
      tooltip: { ...(base.tooltip as object), trigger: 'item', formatter: (p: { value: [number, number, number] }) => `${rows[p.value[1]].name}<br/>${p.value[0]}:00–${p.value[0] + 1}:00，平均每小时 ${p.value[2]} 个任务` },
      xAxis: { type: 'category', data: Array.from({ length: 24 }, (_, h) => `${h}`), axisPointer: { show: false }, axisLine: { show: false }, axisTick: { show: false }, axisLabel: { color: cssVar('--ink-2'), fontFamily: cssVar('--num'), interval: 2, formatter: (v: string) => `${v}时` } },
      yAxis: {
        type: 'category', data: rows.map((g) => g.name), inverse: true, axisLine: { show: false }, axisTick: { show: false },
        axisLabel: { color: cssVar('--ink'), fontSize: 13, formatter: (v: string, i: number) => `{g_${rows[i].id}|}  ${v}`, rich: Object.fromEntries(rows.map((g) => [`g_${g.id}`, { width: 9, height: 9, borderRadius: 2, backgroundColor: groupCss(g.id) }])) },
      },
      series: [cellSeries(data)],
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [c, theme])

  if (error) return <GatewayDown error={error} />
  if (!meta || !c) return <div className="page-body"><p className="state">正在读取集群配置</p></div>
  const sc = meta.scenarios.find((s) => s.name === scenario)

  return (
    <div className="page-body">
      <div className="page-head">
        <h1>集群与课题组</h1>
        <p>虚拟机房共 {c.total_gpus} 张卡，算力合计相当于 {c.total_capacity.toFixed(0)} 张 V100。显存是硬约束，算力是软约束：多卡训练会被最慢的那张卡拖累，跨节点通信还要再打折扣。</p>
      </div>
      <div className="controls">
        <label className="field">
          <span className="lbl">场景（决定课题组的到达率与昼夜节奏）</span>
          <select value={scenario} onChange={(e) => setScenario(e.target.value)}>
            {meta.scenarios.map((s) => <option key={s.name} value={s.name}>{s.title}</option>)}
          </select>
        </label>
        {sc && <p className="muted" style={{ margin: 0, maxWidth: '60ch', alignSelf: 'end', paddingBottom: 6 }}>{sc.description}</p>}
      </div>

      <section className="section">
        <header>
          <h2>机房</h2>
          <span className="sub">每个方块是一张卡，与底色反差越大算力越强；托架线框住同一个 NVLink 域，虚线表示卡间只能走 PCIe。</span>
          <SpeedKey c={c} />
          <button className="btn ghost" style={{ marginLeft: 'auto' }} onClick={() => setAsTable((x) => !x)}>{asTable ? '看机架图' : '看表格'}</button>
        </header>
        {asTable ? <NodeTable c={c} /> : <Racks c={c} />}
      </section>

      <section className="section">
        <header><h2>保底配额怎么分</h2><span className="sub">按出资比例；某组闲着时，它的份额可以借给别人，但主人回来就要还。</span></header>
        <div className="sharebar" role="img" aria-label="各组保底配额占比">
          {c.groups.map((g) => (
            <span key={g.id} className={inkOn(groupCss(g.id)) === '#ffffff' ? 'on-dark' : 'on-light'} style={{ flexGrow: g.share, background: `var(--g-${g.id})` }} title={`${g.name} ${(g.share * 100).toFixed(0)}%`}>
              <b>{g.name}</b><em className="num">{(g.share * 100).toFixed(0)}%<small>，约 {+(g.share * c.total_gpus).toFixed(1)} 卡</small></em>
            </span>
          ))}
        </div>
      </section>

      <section className="section">
        <header><h2>课题组画像</h2><span className="sub">任务构成从轻到重：调试、推理、训练、分布式训练、DDL 冲刺。</span></header>
        <ul className="type-key">
          {TYPE_ORDER.map((t, i) => <li key={t}><i style={{ background: TYPE_TONE[i] }} />{TYPE_LABEL[t]}</li>)}
        </ul>
        <div className="gcards">
          {c.groups.map((g) => (
            <article key={g.id} className="gcard" style={{ ['--c' as string]: groupCss(g.id) }}>
              <h3>{g.name}</h3>
              <dl>
                <div><dt>保底</dt><dd className="num">{(g.share * 100).toFixed(0)}%</dd></div>
                <div><dt>成员</dt><dd className="num">{g.users}</dd></div>
                <div><dt>任务/时</dt><dd className="num">{g.rate_per_h}</dd></div>
                <div><dt>活跃时段</dt><dd>{g.diurnal_name === 'night' ? '夜间' : g.diurnal_name === 'day' ? '白天' : '全天'}</dd></div>
              </dl>
              <div className="mix" aria-label="任务构成">
                {TYPE_ORDER.filter((t) => g.mix[t]).map((t) => (
                  <span key={t} title={`${TYPE_LABEL[t]} ${(g.mix[t] * 100).toFixed(0)}%`} style={{ flexGrow: g.mix[t], background: TYPE_TONE[TYPE_ORDER.indexOf(t)] }} />
                ))}
              </div>
              <p className="muted">
                {TYPE_ORDER.filter((t) => g.mix[t]).map((t) => `${TYPE_LABEL[t]} ${(g.mix[t] * 100).toFixed(0)}%`).join('，')}
                {g.split_prob > 0 ? `；${(g.split_prob * 100).toFixed(0)}% 的训练会被拆成几个小任务提交` : ''}
              </p>
            </article>
          ))}
        </div>
      </section>

      <section className="section">
        <header><h2>一天中的提交节奏</h2><span className="sub">每行按本组自己的峰值着色，格子越浓表示这个小时越忙；悬停看具体数值。昼夜错开的活跃时段制造"潮汐"：一个组闲着时，它的配额可以借给别人。</span></header>
        {heat && <Chart option={heat as never} className="chart" style={{ height: 60 + c.groups.length * 40 }} />}
      </section>
    </div>
  )
}

/** 机架图：每台节点一行，每张卡一个方块；颜色按相对算力走单色顺序色阶 */
/** 卡的灰阶：从底色向墨色混合，算力越强越接近墨色；暗色主题下就是越亮，亮色主题下越深 */
function speedTone(c: ClusterMeta): { lo: number; hi: number; tone: (s: number) => string } {
  const speeds = Object.values(c.models).map((m) => m.speed)
  const lo = Math.min(...speeds)
  const hi = Math.max(...speeds)
  return { lo, hi, tone: (s: number) => `color-mix(in srgb, var(--ink) ${Math.round(22 + 70 * ((s - lo) / Math.max(1e-9, hi - lo)))}%, var(--bg))` }
}

/** 图注旁的算力色阶：实际出现的几档算力各一格 */
function SpeedKey({ c }: { c: ClusterMeta }) {
  const { tone } = speedTone(c)
  const speeds = [...new Set(Object.values(c.models).map((m) => m.speed))].sort((a, b) => a - b)
  return (
    <span className="speed-key" aria-label={`算力色阶 ×${speeds[0]} 到 ×${speeds[speeds.length - 1]}`}>
      <em className="num">×{speeds[0]}</em>
      {speeds.map((s) => <i key={s} style={{ background: tone(s) }} title={`×${s}`} />)}
      <em className="num">×{speeds[speeds.length - 1]}</em>
    </span>
  )
}

function Racks({ c }: { c: ClusterMeta }) {
  const { tone } = speedTone(c)
  return (
    <div className="racks">
      {c.nodes.map((n, ni) => {
        // 上电顺序：前面各节点的卡数之和 + 本节点内的序号
        const k0 = c.nodes.slice(0, ni).reduce((a, x) => a + x.gpus.length, 0)
        const m = c.models[n.model]
        const doms = new Map<string, number[]>()
        n.gpus.forEach((g, i) => g.domain && doms.set(g.domain, [...(doms.get(g.domain) ?? []), i]))
        return (
          <div className="rack" key={n.name}>
            <div className="rack-id"><b className="tape">{n.name}</b><span>{n.model}</span></div>
            <div className="rack-gpus">
              <div className="slots">
                {n.gpus.map((g, gi) => <span key={g.id} className="slot" style={{ background: tone(m.speed), '--k': k0 + gi } as React.CSSProperties} title={`${g.id}：${n.model}，${m.mem}G，×${m.speed}`} />)}
              </div>
              <svg className="brackets" viewBox={`0 0 ${n.gpus.length * 40} 8`} preserveAspectRatio="none" aria-hidden>
                {doms.size
                  ? [...doms.values()].map((ix, k) => <path key={k} d={`M${Math.min(...ix) * 40 + 2},0V6H${Math.max(...ix) * 40 + 38}V0`} fill="none" stroke="var(--ink-2)" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />)
                  : <path d={`M2,6H${n.gpus.length * 40 - 2}`} stroke="var(--ink-2)" strokeWidth="1.5" strokeDasharray="3 4" vectorEffect="non-scaling-stroke" />}
              </svg>
            </div>
            <dl className="rack-spec">
              <div><dt>显存</dt><dd className="num">{m.mem}G</dd></div>
              <div><dt>算力</dt><dd className="num">×{m.speed}</dd></div>
              <div><dt>切分</dt><dd>{m.mig ? 'MIG + MPS' : 'MPS'}</dd></div>
              <div><dt>节点互联</dt><dd>{n.inter === 'ib' ? 'InfiniBand' : '以太网'}</dd></div>
            </dl>
          </div>
        )
      })}
    </div>
  )
}

function NodeTable({ c }: { c: ClusterMeta }) {
  return (
    <div style={{ overflowX: 'auto' }}>
      <table className="data">
        <thead><tr><th>节点</th><th>型号</th><th>卡数</th><th>显存</th><th>相对算力</th><th>NVLink 域</th><th>切分</th><th>节点互联</th></tr></thead>
        <tbody>
          {c.nodes.map((n) => {
            const m = c.models[n.model]
            const doms = new Set(n.gpus.map((g) => g.domain).filter(Boolean))
            return (
              <tr key={n.name}>
                <td>{n.name}</td><td>{n.model}</td><td>{n.gpus.length}</td><td>{m.mem} GB</td><td>×{m.speed}</td>
                <td>{doms.size ? `${doms.size} 个，每个 ${n.gpus.length / doms.size} 卡` : '无'}</td>
                <td>{m.mig ? 'MIG（最多 7 片）+ MPS' : 'MPS'}</td><td>{n.inter === 'ib' ? 'InfiniBand' : '以太网'}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
