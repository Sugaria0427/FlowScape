/** 算法对决：同一份负载、两个策略左右同步播放，中间计分板 */
import { useEffect, useMemo, useRef, useState } from 'react'

import { fetchReplay, useApp, useMeta, useTick } from '../app-state'
import { Drawer } from '../components/Drawer'
import { Launch } from '../components/Launch'
import { Clock } from '../components/Panels'
import { useLiveFeed } from '../live'
import { StageView } from '../stage/StageView'
import { ClusterStore, ReplayPlayer } from '../store'
import type { Replay } from '../types'

interface Side {
  r?: Replay
  store: ClusterStore
  player?: ReplayPlayer
  label: string
}

export function DuelPage() {
  const { palette } = useApp()
  const { meta, error } = useMeta()
  const feed = useLiveFeed()
  const [sides, setSides] = useState<Side[] | null>(null)
  const [loading, setLoading] = useState('')
  const [selected, setSelected] = useState<{ side: number; id: number } | null>(null)
  const tick = useTick(300)
  const [, force] = useState(0)

  const liveSides: Side[] | null =
    feed.online && feed.stores.length === 2 && !sides
      ? feed.stores.map((s, i) => ({ store: s, label: feed.hdr?.engines[i]?.policy ?? `引擎 ${i}` }))
      : null
  const active = sides ?? liveSides

  const start = async (scenario: string, policies: string[]) => {
    setLoading('正在为两个策略各跑一遍同一份负载……')
    try {
      const rs = await Promise.all(policies.map((p) => fetchReplay(scenario, p)))
      setSides(rs.map((r) => {
        const st = new ClusterStore(r.cluster)
        const pl = new ReplayPlayer(st, r)
        pl.seek(0)
        return { r, store: st, player: pl, label: st.policyLabel }
      }))
      setLoading('')
    } catch (e) {
      setLoading(`失败：${(e as Error).message}`)
    }
  }

  // 深链接：/duel?scenario=nlp_flood&a=hcfs&b=stride&t=10
  useEffect(() => {
    const q = new URLSearchParams(location.search)
    const sc = q.get('scenario')
    if (!sc) return
    start(sc, [q.get('a') || 'hcfs', q.get('b') || 'stride']).then(() => {
      const t = Number(q.get('t') || 0) * 3600
      if (t) setSides((xs) => (xs?.forEach((s) => s.player?.seek(t)), xs ? [...xs] : xs))
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const sidesRef = useRef(active)
  sidesRef.current = active
  // 左侧舞台的帧回调驱动两个播放器，保证同一时钟
  const onFrame = useMemo(() => (dt: number) => sidesRef.current?.forEach((s) => s.player?.tick(dt)), [])

  if (error) return <div className="launch"><p className="error">{error}</p></div>
  if (!meta) return <div className="launch muted">正在读取配置……</div>
  if (!active)
    return (
      <>
        <Launch meta={meta} duel onReplay={start} title="算法对决"
          lead="两个调度策略吃同一份任务流（同一随机种子、同一时钟），左右同步播放。哪边股道先堵死、哪边卡空着，一眼就能看出来。" />
        {feed.online && feed.stores.length === 1 && <p className="launch muted">当前守护进程只跑了一个策略；对决需要启动时选两个策略。</p>}
        {loading && <p className="launch muted">{loading}</p>}
      </>
    )

  const [A, B] = active
  const p0 = A.player
  const done = p0 && p0.t >= p0.tEnd
  return (
    <div className="duel">
      <div className="bar">
        <Clock t={A.store.t} />
        {p0 && (
          <div className="replaybar">
            <button className="btn" onClick={() => { active.forEach((s) => s.player && (s.player.playing = !p0.playing)); force((x) => x + 1) }}>
              {p0.playing ? '暂停' : '播放'}
            </button>
            <div className="seg">
              {[1200, 3600, 10800].map((sp) => (
                <button key={sp} className={p0.speed === sp ? 'on' : ''} onClick={() => { active.forEach((s) => s.player && (s.player.speed = sp)); force((x) => x + 1) }}>
                  1秒={sp >= 3600 ? `${sp / 3600}时` : `${sp / 60}分`}
                </button>
              ))}
            </div>
            <input type="range" min={0} max={p0.tEnd} step={60} value={p0.t} aria-label="回放进度"
              onChange={(e) => { active.forEach((s) => s.player?.seek(Number(e.target.value))); force((x) => x + 1) }} />
            <button className="btn" onClick={() => setSides(null)}>换一组</button>
          </div>
        )}
        {!p0 && <span className="muted">实时对决：守护进程把同一批任务同时广播给两个引擎</span>}
      </div>
      <div className="duel-body">
        {[A, B].map((s, i) => (
          <div className="duel-side" key={i}>
            <h2>{s.label}</h2>
            <div className="stage-wrap">
              <StageView store={s.store} palette={palette} compact selected={selected?.side === i ? selected.id : null}
                onSelect={(id) => setSelected(id == null ? null : { side: i, id })} onFrame={i === 0 ? onFrame : undefined} />
              {selected?.side === i && s.store.jobs.has(selected.id) && (
                <Drawer store={s.store} jobId={selected.id} palette={palette} godView segments={s.r?.trajectories[String(selected.id)]} onClose={() => setSelected(null)} />
              )}
            </div>
          </div>
        ))}
        <Score a={A} b={B} tick={tick} done={Boolean(done)} />
      </div>
    </div>
  )
}

function Score({ a, b, done }: { a: Side; b: Side; tick: number; done: boolean }) {
  const ka = a.store.kpi()
  const kb = b.store.kpi()
  const minSat = (s: ClusterStore) => Math.min(...s.groupStatus().map((g) => g.satAvg))
  const rows: [string, number, number, boolean, (v: number) => string][] = [
    ['已完成任务', ka.done, kb.done, true, (v) => String(v)],
    ['吞吐量（个/时）', ka.throughputH, kb.throughputH, true, (v) => v.toFixed(1)],
    ['平均排队（分钟）', ka.avgWaitMin, kb.avgWaitMin, false, (v) => v.toFixed(0)],
    ['占卡率', ka.util, kb.util, true, (v) => `${(v * 100).toFixed(0)}%`],
    ['排队中', ka.queue, kb.queue, false, (v) => String(v)],
    ['组间公平 Jain', ka.jain, kb.jain, true, (v) => v.toFixed(3)],
    ['最惨组配额满足率', minSat(a.store), minSat(b.store), true, (v) => `${(v * 100).toFixed(0)}%`],
    ['DDL 错过', ka.ddlMissed, kb.ddlMissed, false, (v) => String(v)],
    ['抢占次数', ka.preempts, kb.preempts, false, (v) => String(v)],
  ]
  const sa = a.r?.summary as Record<string, number> | undefined
  const sb = b.r?.summary as Record<string, number> | undefined
  const final: [string, string, boolean, (v: number) => string][] = [
    ['平均完成时间 JCT（时）', 'avg_jct_h', false, (v) => v.toFixed(2)],
    ['短任务平均排队（分）', 'short_avg_wait_min', false, (v) => v.toFixed(0)],
    ['最惨组 slowdown', 'worst_group_slowdown', false, (v) => v.toFixed(1)],
    ['Goodput 比例', 'goodput_ratio', true, (v) => `${(v * 100).toFixed(1)}%`],
  ]
  return (
    <div className="score" aria-label="计分板">
      {rows.map(([l, x, y, higher, f]) => {
        const aw = x !== y && (higher ? x > y : x < y)
        const bw = x !== y && !aw
        return (
          <div className="row" key={l}>
            <span className="l">{l}</span>
            <span className={'a' + (aw ? ' win' : '')}>{f(x)}</span>
            <span className="vs">对</span>
            <span className={'b' + (bw ? ' win' : '')}>{f(y)}</span>
          </div>
        )
      })}
      {done && sa && sb && (
        <>
          <h3 style={{ margin: '14px 0 4px', fontSize: 14 }}>全场战报（含排空阶段）</h3>
          {final.map(([l, key, higher, f]) => {
            const x = sa[key]
            const y = sb[key]
            const aw = x !== y && (higher ? x > y : x < y)
            return (
              <div className="row" key={key}>
                <span className="l">{l}</span>
                <span className={'a' + (aw ? ' win' : '')}>{f(x)}</span>
                <span className="vs">对</span>
                <span className={'b' + (!aw && x !== y ? ' win' : '')}>{f(y)}</span>
              </div>
            )
          })}
        </>
      )}
      <p className="muted" style={{ fontSize: 12, marginTop: 10 }}>领先的一方数字下有底线。</p>
    </div>
  )
}

