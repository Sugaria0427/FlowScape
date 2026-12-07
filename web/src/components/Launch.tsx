/** 启动面板：选场景与策略，启动实时仿真（守护进程）或离线回放 */
import { useState } from 'react'

import { api } from '../api'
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
  const sc = meta.scenarios.find((s) => s.name === scenario)
  const policies = duel ? [p1, p2] : [p1]
  const main = meta.presets.filter((p) => !p.name.startsWith('hcfs_') || p.name === 'hcfs_pack')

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
      <h1>{title}</h1>
      <p className="lead">{lead}</p>
      <div className="form">
        <label htmlFor="sc">场景</label>
        <select id="sc" value={scenario} onChange={(e) => setScenario(e.target.value)}>
          {meta.scenarios.map((s) => <option key={s.name} value={s.name}>{s.title}（{s.duration_h} 小时）</option>)}
        </select>
        {sc && <div className="desc">{sc.description}</div>}
        <label htmlFor="p1">{duel ? '左侧策略' : '调度策略'}</label>
        <select id="p1" value={p1} onChange={(e) => setP1(e.target.value)}>
          {main.map((p) => <option key={p.name} value={p.name}>{p.label}</option>)}
        </select>
        {duel && (
          <>
            <label htmlFor="p2">右侧策略</label>
            <select id="p2" value={p2} onChange={(e) => setP2(e.target.value)}>
              {main.map((p) => <option key={p.name} value={p.name}>{p.label}</option>)}
            </select>
          </>
        )}
        <label htmlFor="sp">实时倍速</label>
        <select id="sp" value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>
          {[30, 60, 120, 300, 600, 1200].map((x) => <option key={x} value={x}>×{x}（1 秒 = {x >= 60 ? `${x / 60} 分钟` : `${x} 秒`}）</option>)}
        </select>
      </div>
      <div className="actions">
        <button className="btn primary" disabled={busy} onClick={start}>
          {busy ? '正在启动守护进程……' : '启动实时仿真'}
        </button>
        <button className="btn" onClick={() => onReplay(scenario, policies)}>离线回放</button>
      </div>
      <p className="muted" style={{ fontSize: 13, marginTop: 14 }}>
        实时仿真会拉起 flowscaped 守护进程：每个课题组一个生成器进程，经消息队列把任务交给调度引擎，
        画面数据来自共享内存。离线回放直接在网关里跑完整场景，不需要守护进程，适合在没有 Linux 环境时演示。
      </p>
      {pending && <p className="state">{pending}</p>}
      {err && <p className="error">{err}</p>}
    </div>
  )
}
