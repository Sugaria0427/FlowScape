/** 集群与课题组：机房拓扑、卡型号、课题组画像（配额、任务构成、昼夜活跃曲线） */
import { useMemo, useState } from 'react'

import { useMeta } from '../app-state'
import { Chart, baseOption, cssVar, groupCss } from '../charts'
import { TYPE_LABEL } from '../theme'

const TYPE_ORDER = ['debug', 'inference', 'train', 'train_dist', 'ddl']
const TYPE_TONE = ['#b7d3f6', '#86b6ef', '#5598e7', '#256abf', '#104281'] // 同一色相由浅到深，不借用状态色

export function ClusterPage() {
  const [scenario, setScenario] = useState('baseline_day')
  const { meta, error } = useMeta(scenario)
  const c = meta?.cluster
  const diurnal = useMemo(() => {
    if (!c) return null
    const base = baseOption()
    return {
      ...base,
      legend: { ...(base.legend as object), data: c.groups.map((g) => g.name) },
      xAxis: { ...(base.xAxis as object), type: 'category', data: Array.from({ length: 24 }, (_, h) => `${h}时`), axisLabel: { color: cssVar('--ink-2'), interval: 2 } },
      yAxis: { ...(base.yAxis as object), type: 'value', name: '每小时提交任务数' },
      series: c.groups.map((g) => {
        const curve = g.diurnal
        return {
          name: g.name, type: 'line', smooth: true, showSymbol: false, lineStyle: { width: 2, color: groupCss(g.id) }, itemStyle: { color: groupCss(g.id) },
          data: Array.from({ length: 24 }, (_, h) => +(g.rate_per_h * (curve?.[h] ?? 1)).toFixed(2)),
        }
      }),
    }
  }, [c])

  if (error) return <div className="pad"><p className="error">{error}</p></div>
  if (!meta || !c) return <div className="pad muted">正在读取集群配置……</div>
  const diurnalNames = meta.cluster.groups.map((g) => g.diurnal_name)

  return (
    <div className="pad">
      <h1>集群与课题组</h1>
      <p className="lead">虚拟机房共 {c.total_gpus} 张卡，算力合计相当于 {c.total_capacity.toFixed(0)} 张 V100。显存是硬约束，算力是软约束：多卡训练被最慢的那张卡拖累，跨节点通信还要再打折扣。</p>
      <div className="toolbar">
        <select value={scenario} onChange={(e) => setScenario(e.target.value)} aria-label="场景">
          {meta.scenarios.map((s) => <option key={s.name} value={s.name}>{s.title}</option>)}
        </select>
        <span className="muted">{meta.scenarios.find((s) => s.name === scenario)?.description}</span>
      </div>
      <div className="panel" style={{ marginBottom: 18, overflowX: 'auto' }}>
        <h3>机房</h3>
        <p className="sub">同一 NVLink 域内的卡之间通信最快；没有 NVLink 的卡只能走 PCIe；跨节点走 IB 或以太网。</p>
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
      <h3 style={{ margin: '0 0 10px' }}>课题组</h3>
      <div className="groups" style={{ marginBottom: 18 }}>
        {c.groups.map((g, gi) => (
          <div key={g.id} className="panel gcard" style={{ ['--c' as string]: groupCss(g.id) }}>
            <h3>{g.name}</h3>
            <p className="sub">保底 {(g.share * 100).toFixed(0)}%（约 {(g.share * c.total_gpus).toFixed(1)} 卡），{g.users} 名成员，平均每小时 {g.rate_per_h} 个任务，{diurnalNames[gi] === 'night' ? '夜间活跃' : diurnalNames[gi] === 'day' ? '白天活跃' : '全天平稳'}</p>
            <div className="mix" aria-label="任务构成">
              {TYPE_ORDER.filter((t) => g.mix[t]).map((t) => (
                <span key={t} title={`${TYPE_LABEL[t]} ${(g.mix[t] * 100).toFixed(0)}%`} style={{ width: `${g.mix[t] * 100}%`, background: TYPE_TONE[TYPE_ORDER.indexOf(t)] }} />
              ))}
            </div>
            <p className="muted" style={{ margin: 0, fontSize: 12 }}>
              {TYPE_ORDER.filter((t) => g.mix[t]).map((t) => `${TYPE_LABEL[t]} ${(g.mix[t] * 100).toFixed(0)}%`).join('，')}
              {g.split_prob > 0 ? `；${(g.split_prob * 100).toFixed(0)}% 的训练会被拆成几个小任务提交` : ''}
            </p>
          </div>
        ))}
      </div>
      <div className="panel">
        <h3>一天中的提交节奏</h3>
        <p className="sub">昼夜不同的活跃时段制造"潮汐"：一个组闲着时，它的配额可以借给别人。</p>
        {diurnal && <Chart option={diurnal as never} />}
      </div>
    </div>
  )
}
