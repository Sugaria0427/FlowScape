/** 启动面板：选场景与策略，启动实时仿真（守护进程）或离线回放 */
import { useState } from 'react'

import { api } from '../api'
import { shortLabel } from '../charts'
import { GROUP_ORDER } from '../theme'
import type { Meta } from '../types'

interface Props {
  meta: Meta
  duel?: boolean
  onReplay: (scenario: string, policies: string[]) => void
  title: string
  lead: string
  pending?: string
}

export function Launch({ meta, duel, onReplay, title, lead, pending }: Props) {
  const [scenario, setScenario] = useState('nlp_flood')
  const [p1, setP1] = useState('hcfs')
  const [p2, setP2] = useState('stride')
  const [speed, setSpeed] = useState(120)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const policies = duel ? [p1, p2] : [p1]
  const main = meta.presets.filter((p) => !p.name.startsWith('hcfs_') || p.name === 'hcfs_pack')
  const maxH = Math.max(...meta.scenarios.map((s) => s.duration_h))

  const start = async () => {
    setBusy(true)
    setErr('')
    try {
      await api.daemonStart({ scenario, policies, speed })
    } catch (e) {
      setErr(`启动失败：${(e as Error).message}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="launch">
      <div className="launch-hero">
        <h1>{title}</h1>
        <p className="lead">{lead}</p>
        <LineMap groups={meta.cluster.groups.map((g) => g.id)} />
        <p className="launch-note">
          实时仿真会拉起 flowscaped 守护进程：每个课题组一个生成器进程，经消息队列把任务交给调度引擎，画面数据来自共享内存。
          离线回放直接在网关里跑完整场景，不需要守护进程，适合没有 Linux 环境时演示。
        </p>
      </div>
      <div className="launch-form">
        <fieldset className="scenarios">
          <legend className="lbl">场景</legend>
          {meta.scenarios.map((s) => (
            <label key={s.name} className={'sc' + (s.name === scenario ? ' on' : '')}>
              <input type="radio" name="scenario" value={s.name} checked={s.name === scenario} onChange={() => setScenario(s.name)} />
              <span className="sc-t">{s.title}</span>
              <span className="sc-h"><i style={{ width: `${(s.duration_h / maxH) * 100}%` }} /><em className="num">{s.duration_h} 小时</em></span>
              {s.name === scenario && <span className="sc-d">{s.description}</span>}
            </label>
          ))}
        </fieldset>
        <div className="launch-row">
          <label className="field">
            <span className="lbl">{duel ? '上方策略' : '调度策略'}</span>
            <select value={p1} onChange={(e) => setP1(e.target.value)}>
              {main.map((p) => <option key={p.name} value={p.name}>{shortLabel(p.label)}</option>)}
            </select>
          </label>
          {duel && (
            <label className="field">
              <span className="lbl">下方策略</span>
              <select value={p2} onChange={(e) => setP2(e.target.value)}>
                {main.map((p) => <option key={p.name} value={p.name}>{shortLabel(p.label)}</option>)}
              </select>
            </label>
          )}
          <label className="field">
            <span className="lbl">实时倍速</span>
            <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>
              {[30, 60, 120, 300, 600, 1200].map((x) => <option key={x} value={x}>×{x}（1 秒 = {x >= 60 ? `${x / 60} 分钟` : `${x} 秒`}）</option>)}
            </select>
          </label>
        </div>
        <div className="actions">
          <button className="btn primary big" disabled={busy} onClick={start}>
            {busy ? '正在启动守护进程' : '启动实时仿真'}
          </button>
          <button className="btn big" disabled={Boolean(pending)} onClick={() => onReplay(scenario, policies)}>离线回放</button>
        </div>
        {pending && <p className="state">{pending}</p>}
        {err && <p className="error">{err}</p>}
      </div>
    </div>
  )
}

/** 首屏线路图：六条组色股道上停着列车，汇入 40 格机架；首次加载时列车驶入 */
function LineMap({ groups }: { groups: string[] }) {
  const ids = groups.length ? groups : GROUP_ORDER
  const W = 560
  const H = 250
  const laneY = (i: number) => 24 + i * ((H - 48) / (ids.length - 1))
  const mx = 360
  const my = H / 2
  // 固定伪随机：每次渲染一样的"机房占用"
  const fill = Array.from({ length: 40 }, (_, k) => ((k * 37 + 11) % 17 < 12 ? ids[(k * 7 + 3) % ids.length] : null))
  return (
    <svg className="linemap" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="示意图：六个课题组的任务沿股道排队，汇入 40 卡机房">
      {ids.map((g, i) => {
        const y = laneY(i)
        const n = [5, 2, 3, 6, 1, 4][i % 6]
        return (
          <g key={g}>
            <circle cx={12} cy={y} r={6} fill="none" stroke={`var(--g-${g})`} strokeWidth={2.5} />
            {Array.from({ length: 12 }, (_, k) => <rect key={k} x={40 + k * 18} y={y - 5} width={1.5} height={10} fill="var(--rail-2)" />)}
            <path d={`M34 ${y - 2.5}H262M34 ${y + 2.5}H262`} stroke="var(--rail)" strokeWidth={1} />
            <path d={`M262 ${y}C300 ${y} ${mx - 40} ${my} ${mx} ${my}`} fill="none" stroke="var(--rail)" strokeWidth={1.5} />
            <circle cx={266} cy={y - 12} r={3} fill={n > 4 ? 'var(--critical)' : 'var(--route)'} />
            {Array.from({ length: n }, (_, k) => (
              <rect key={k} className="train" style={{ animationDelay: `${i * 90 + k * 40}ms` }} x={248 - k * 18 - 5} y={y - 5} width={10} height={10} rx={2} fill={`var(--g-${g})`} />
            ))}
          </g>
        )
      })}
      <path d={`M${mx} ${my}H${mx + 20}`} stroke="var(--rail)" strokeWidth={3} />
      {fill.map((g, k) => {
        const r = Math.floor(k / 8)
        const c = k % 8
        return <rect key={k} className="cell" style={{ animationDelay: `${500 + k * 18}ms` }} x={392 + c * 20} y={my - 52 + r * 21} width={16} height={17} rx={2.5}
          fill={g ? `var(--g-${g})` : 'var(--bg)'} stroke={g ? 'none' : 'var(--rail)'} />
      })}
    </svg>
  )
}
