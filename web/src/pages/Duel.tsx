/** 算法对决：同一份负载、两个策略上下同步播放，右侧拔河计分板 */
import { useEffect, useMemo, useRef, useState } from 'react'

import { fetchReplay, useApp, useMeta, useTick } from '../app-state'
import { Chart, baseOption, cssVar, timeAxis } from '../charts'
import { Drawer } from '../components/Drawer'
import { Launch } from '../components/Launch'
import { Clock } from '../components/Panels'
import { CopyLink, KeyHelp, PlayButton, REPLAY_SPEEDS, ScrollTopOnMount, SpeedSeg, replayMarks, useShortcuts } from '../components/Transport'
import { Scrubber } from '../components/viz/Scrubber'
import { TugRow, winner } from '../components/viz/TugRow'
import { useLiveFeed } from '../live'
import { StageView } from '../stage/StageView'
import { ClusterStore, ReplayPlayer } from '../store'
import type { Replay } from '../types'
import { GatewayDown } from './Live'

interface Side {
  r?: Replay
  store: ClusterStore
  player?: ReplayPlayer
  label: string
}

type Row = [string, number, number, boolean, (v: number) => string]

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
    setLoading('正在让两个策略各跑一遍同一份负载')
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
  // 上方舞台的帧回调驱动两个播放器，保证同一时钟
  const onFrame = useMemo(() => (dt: number) => sidesRef.current?.forEach((s) => s.player?.tick(dt)), [])
  const marks = useMemo(() => (sides ? sides.flatMap((s) => (s.r ? replayMarks(s.r) : [])).sort((a, b) => a.t - b.t) : []), [sides])

  const p0 = active?.[0].player
  const redraw = () => force((x) => x + 1)
  const seek = (t: number) => {
    active?.forEach((s) => s.player?.seek(t))
    redraw()
  }
  const toggle = () => {
    if (!p0 || !active) return
    const restart = !p0.playing && p0.t >= p0.tEnd
    active.forEach((s) => {
      if (!s.player) return
      if (restart) s.player.seek(s.player.tStart)
      s.player.playing = !p0.playing || restart
    })
    redraw()
  }
  const setSpeed = (sp: number) => {
    active?.forEach((s) => s.player && (s.player.speed = sp))
    redraw()
  }
  useShortcuts({
    Space: toggle,
    ArrowLeft: () => p0 && seek(p0.t - 3600),
    ArrowRight: () => p0 && seek(p0.t + 3600),
    ...Object.fromEntries(REPLAY_SPEEDS.map((s, i) => [String(i + 1), () => setSpeed(s)])),
    Escape: () => setSelected(null),
  })

  if (error) return <GatewayDown error={error} />
  if (!meta) return <div className="page-body"><p className="state">正在读取配置</p></div>
  if (!active)
    return (
      <>
        <Launch meta={meta} duel onReplay={start} pending={loading} title="算法对决"
          lead="两个调度策略吃同一份任务流（同一随机种子、同一时钟），上下同步播放。哪边的队列先堵死、哪边的卡空着，一眼就能看出来。" />
        {feed.online && feed.stores.length === 1 && <p className="page-body muted">当前守护进程只跑了一个策略；要对决，启动时选两个策略。</p>}
      </>
    )

  const [A, B] = active
  const done = Boolean(p0 && p0.t >= p0.tEnd)
  const rows = scoreRows(A, B)
  const aw = rows.filter((r) => winner(r[1], r[2], r[3]) < 0).length
  const bw = rows.filter((r) => winner(r[1], r[2], r[3]) > 0).length

  return (
    <div className="duel">
      <ScrollTopOnMount />
      <header className="duel-head">
        <Clock t={A.store.t} />
        <div className="side-name a"><strong>{A.label}</strong><span>上方</span></div>
        <div className="tally num" aria-label={`比分 ${aw} 比 ${bw}`}>
          {/* 翻牌：key 随分数变化，分数一变整块翻下来 */}
          <span className={'flap' + (aw > bw ? ' lead' : '')}><b key={aw}>{aw}</b></span><i>:</i><span className={'flap' + (bw > aw ? ' lead' : '')}><b key={bw}>{bw}</b></span>
        </div>
        <div className="side-name b"><strong>{B.label}</strong><span>下方</span></div>
        <p className="tally-note">按右侧 {rows.length} 项指标逐项比，谁好谁得一分</p>
      </header>
      <div className="duel-body">
        <div className="duel-stages">
          {[A, B].map((s, i) => (
            <div className="duel-side" key={i}>
              <span className="side-tag"><b>{s.label}</b></span>
              <StageView store={s.store} palette={palette} compact selected={selected?.side === i ? selected.id : null}
                onSelect={(id) => setSelected(id == null ? null : { side: i, id })} onFrame={i === 0 ? onFrame : undefined} />
              {selected?.side === i && s.store.jobs.has(selected.id) && (
                <Drawer store={s.store} jobId={selected.id} palette={palette} godView segments={s.r?.trajectories[String(selected.id)]} onClose={() => setSelected(null)} />
              )}
            </div>
          ))}
        </div>
        <Score a={A} b={B} rows={rows} tick={tick} done={done} />
      </div>
      <div className="transport">
        {p0 && sides ? (
          <>
            <PlayButton playing={p0.playing} ended={done} onClick={toggle} />
            <Scrubber t={p0.t} t0={p0.tStart} t1={p0.tEnd} series={sides[0].r!.timeseries} groups={A.store.groups} total={A.store.gpus.size} marks={marks} onSeek={seek} />
            <SpeedSeg speeds={REPLAY_SPEEDS} value={p0.speed} onChange={setSpeed} />
            <span className="t-sep" />
            <CopyLink build={() => `/duel?scenario=${sides[0].r!.scenario}&a=${sides[0].r!.policy}&b=${sides[1].r!.policy}&t=${(p0.t / 3600).toFixed(1)}`} />
            <KeyHelp />
            <button type="button" className="btn" onClick={() => setSides(null)}>换一组</button>
          </>
        ) : (
          <span className="muted">实时对决：守护进程把同一批任务同时广播给两个引擎</span>
        )}
      </div>
    </div>
  )
}

function scoreRows(a: Side, b: Side): Row[] {
  const ka = a.store.kpi()
  const kb = b.store.kpi()
  const minSat = (s: ClusterStore) => Math.min(...s.groupStatus().map((g) => g.satAvg))
  return [
    ['已完成任务', ka.done, kb.done, true, (v) => String(v)],
    ['吞吐量（个/时）', ka.throughputH, kb.throughputH, true, (v) => v.toFixed(1)],
    ['平均排队（分钟）', ka.avgWaitMin, kb.avgWaitMin, false, (v) => v.toFixed(0)],
    ['占卡率', ka.util, kb.util, true, (v) => `${(v * 100).toFixed(0)}%`],
    ['排队中', ka.queue, kb.queue, false, (v) => String(v)],
    ['组间公平 Jain', ka.jain, kb.jain, true, (v) => v.toFixed(3)],
    ['最吃亏组的配额满足率', minSat(a.store), minSat(b.store), true, (v) => `${(v * 100).toFixed(0)}%`],
    ['DDL 错过', ka.ddlMissed, kb.ddlMissed, false, (v) => String(v)],
    ['抢占次数', ka.preempts, kb.preempts, false, (v) => String(v)],
  ]
}

function Score({ a, b, rows, tick, done }: { a: Side; b: Side; rows: Row[]; tick: number; done: boolean }) {
  const sa = a.r?.summary as Record<string, number> | undefined
  const sb = b.r?.summary as Record<string, number> | undefined
  const final: Row[] = sa && sb ? [
    ['平均完成时间 JCT（时）', sa.avg_jct_h, sb.avg_jct_h, false, (v) => v.toFixed(2)],
    ['短任务平均排队（分）', sa.short_avg_wait_min, sb.short_avg_wait_min, false, (v) => v.toFixed(0)],
    ['最吃亏组 slowdown', sa.worst_group_slowdown, sb.worst_group_slowdown, false, (v) => v.toFixed(1)],
    ['Goodput 比例', sa.goodput_ratio, sb.goodput_ratio, true, (v) => `${(v * 100).toFixed(1)}%`],
  ] : []
  return (
    <aside className="score" aria-label="计分板">
      <div className="score-cols" aria-hidden><span>{a.label}</span><span>{b.label}</span></div>
      {rows.map(([l, x, y, hi, f]) => <TugRow key={l} label={l} a={x} b={y} higherBetter={hi} fmt={f} />)}
      <QueueRace a={a} b={b} tick={tick} />
      {done && final.length > 0 && (
        <section className="final">
          <h3>全场战报（含排空阶段）</h3>
          {final.map(([l, x, y, hi, f]) => <TugRow key={l} label={l} a={x} b={y} higherBetter={hi} fmt={f} />)}
        </section>
      )}
    </aside>
  )
}

/** 两边排队任务数随时间变化：同一量纲共用一条 y 轴，线尾直接标策略名 */
function QueueRace({ a, b, tick }: { a: Side; b: Side; tick: number }) {
  const { theme } = useApp() // 主题变化时按新的 CSS 变量重算配色
  const option = useMemo(() => {
    const base = baseOption()
    const ink = cssVar('--ink')
    const ink2 = cssVar('--ink-2')
    const line = (s: Side, color: string, dash: boolean) => ({
      name: s.label, type: 'line', showSymbol: false, step: 'end',
      lineStyle: { width: 2, color, type: dash ? 'dashed' : 'solid' }, itemStyle: { color },
      data: s.store.series.map((p) => [p.t, p.queue]),
    })
    return {
      ...base,
      grid: { left: 30, right: 12, top: 30, bottom: 22 },
      legend: { ...(base.legend as object), data: [a.label, b.label], icon: 'path://M0,4h24v2H0z', itemWidth: 22, itemHeight: 4, formatter: (n: string) => (n === b.label && n !== a.label ? `${n}（虚线）` : n) },
      tooltip: { ...(base.tooltip as object), valueFormatter: (v: unknown) => String(v) },
      // x 轴跟着播放进度伸长（至少 6 小时），不预先铺满全程，免得前几个小时的曲线挤在最左边
      xAxis: { ...(base.xAxis as object), ...timeAxis(0, Math.max(a.store.t, b.store.t, 6 * 3600), 4) },
      yAxis: { ...(base.yAxis as object), type: 'value', splitNumber: 3, minInterval: 1 },
      animation: false,
      series: [line(a, ink, false), line(b, ink2, true)],
    }
    // tick 触发重算
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [a, b, Math.floor(tick / 6), theme])
  return (
    <section className="race">
      <h3>排队任务数</h3>
      <Chart option={option as never} className="chart race-chart" />
    </section>
  )
}
