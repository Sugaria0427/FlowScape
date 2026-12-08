/** 指挥中心：实时（守护进程）或离线回放 */
import { useEffect, useMemo, useRef, useState } from 'react'

import { api } from '../api'
import { fetchReplay, useApp, useMeta, useTick } from '../app-state'
import { Drawer } from '../components/Drawer'
import { Launch } from '../components/Launch'
import { Board, Director, Legend, MiniCharts, StopConfirm, Ticker } from '../components/Panels'
import { CopyLink, KeyHelp, PlayButton, REPLAY_SPEEDS, ScrollTopOnMount, SpeedSeg, replayMarks, tickerMarks, useShortcuts } from '../components/Transport'
import { Popover } from '../components/viz/Chip'
import { Scrubber } from '../components/viz/Scrubber'
import { useLiveFeed } from '../live'
import { ROOM_FRAC } from '../stage/Stage'
import { StageView } from '../stage/StageView'
import { ClusterStore, ReplayPlayer } from '../store'
import type { Meta, Replay } from '../types'

const LIVE_SPEEDS = [30, 60, 120, 300, 600, 1200, 3000]

export function LivePage() {
  const { palette } = useApp()
  const { meta, error } = useMeta()
  const feed = useLiveFeed()
  const [replay, setReplay] = useState<{ r: Replay; store: ClusterStore; player: ReplayPlayer } | null>(null)
  const [loading, setLoading] = useState('')
  const [engine, setEngine] = useState(0)
  const [selected, setSelected] = useState<number | null>(null)
  const [god, setGod] = useState(true)
  const tick = useTick(250)

  const live = feed.online && feed.stores.length > 0 && !replay
  const store = live ? feed.stores[Math.min(engine, feed.stores.length - 1)] : replay?.store ?? null

  const startReplay = async (scenario: string, policies: string[], seekH = 0, speed = 1200) => {
    setLoading(`正在生成 ${scenario} 的回放，大约 5 秒`)
    try {
      const r = await fetchReplay(scenario, policies[0])
      const st = new ClusterStore(r.cluster)
      const player = new ReplayPlayer(st, r)
      player.seek(seekH * 3600)
      player.speed = speed
      setReplay({ r, store: st, player })
      setSelected(null)
    } catch (e) {
      setLoading(`生成回放失败：${(e as Error).message}`)
      return
    }
    setLoading('')
  }

  // 深链接：/?replay=nlp_flood&policy=hcfs&t=12 直接打开某个回放的某个时刻（演示时可存成书签）
  useEffect(() => {
    const q = new URLSearchParams(location.search)
    const sc = q.get('replay')
    if (sc) startReplay(sc, [q.get('policy') || 'hcfs'], Number(q.get('t') || 0), Number(q.get('speed') || 1200))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  if (error) return <GatewayDown error={error} />
  if (!meta) return <div className="page-body"><p className="state">正在读取集群配置</p></div>
  if (!store)
    return (
      <>
        {feed.online ? (
          <div className="page-body"><p className="state">守护进程在线，正在接入实时数据</p></div>
        ) : (
          <Launch meta={meta} onReplay={startReplay} pending={loading} title="实验室显卡调度台"
            lead="六个课题组共用一个 40 卡的异构集群。选一个场景和调度策略，看任务怎样排队、上卡、被抢占、迁移和完成。" />
        )}
      </>
    )

  return (
    <LiveView
      meta={meta}
      store={store}
      live={live}
      feed={feed}
      replay={replay}
      engine={engine}
      setEngine={setEngine}
      selected={selected}
      setSelected={setSelected}
      god={god}
      setGod={setGod}
      palette={palette}
      tick={tick}
      exitReplay={() => setReplay(null)}
    />
  )
}

export function GatewayDown({ error }: { error: string }) {
  return (
    <div className="page-body">
      <div className="page-head">
        <h1>连不上网关</h1>
        <p>前端的数据都来自网关（FastAPI）。在项目根目录运行 <code>scripts/dev.sh</code>，它会编译守护进程、装好依赖并启动网关，然后刷新本页。</p>
      </div>
      <p className="error">{error}</p>
    </div>
  )
}

interface ViewProps {
  meta: Meta
  store: ClusterStore
  live: boolean
  feed: ReturnType<typeof useLiveFeed>
  replay: { r: Replay; store: ClusterStore; player: ReplayPlayer } | null
  engine: number
  setEngine: (e: number) => void
  selected: number | null
  setSelected: (id: number | null) => void
  god: boolean
  setGod: (g: boolean) => void
  palette: ReturnType<typeof useApp>['palette']
  tick: number
  exitReplay: () => void
}

function LiveView({ meta, store, live, feed, replay, engine, setEngine, selected, setSelected, god, setGod, palette, tick, exitReplay }: ViewProps) {
  const player = replay?.player
  const hdr = feed.hdr
  const [, force] = useState(0)
  const [legend, setLegend] = useState(true)
  const playerRef = useRef(player)
  playerRef.current = player
  const onFrame = useMemo(() => (dt: number) => playerRef.current?.tick(dt), [])
  const segs = replay && selected != null ? replay.r.trajectories[String(selected)] : undefined
  const marks = useMemo(() => (replay ? replayMarks(replay.r) : []), [replay])
  const scenario = live ? hdr?.scenario ?? '' : replay?.r.scenario ?? ''
  const scTitle = meta.scenarios.find((s) => s.name === scenario)?.title ?? scenario
  const redraw = () => force((x) => x + 1)
  // 窄屏下舞台横向滚动：默认把机柜左沿对齐到视口，先看到卡在谁手里，而不是空的排队槽
  const wrap = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const w = wrap.current
    if (w && w.scrollWidth > w.clientWidth) w.scrollLeft = w.scrollWidth * ROOM_FRAC - 8
  }, [])

  const seek = (t: number) => {
    if (!player) return
    player.seek(t)
    redraw()
  }
  const toggle = () => {
    if (player) {
      if (!player.playing && player.t >= player.tEnd) player.seek(player.tStart)
      player.playing = !player.playing
      redraw()
    } else if (hdr) feed.send(hdr.paused ? 'RESUME' : 'PAUSE')
  }
  const setSpeed = (s: number) => {
    if (player) {
      player.speed = s
      redraw()
    }
  }
  useShortcuts({
    Space: toggle,
    ArrowLeft: () => player && seek(player.t - 3600),
    ArrowRight: () => player && seek(player.t + 3600),
    ...Object.fromEntries(REPLAY_SPEEDS.map((s, i) => [String(i + 1), () => setSpeed(s)])),
    g: () => setGod(!god),
    l: () => setLegend((x) => !x),
    Escape: () => setSelected(null),
  })

  return (
    <div className="live">
      <ScrollTopOnMount />
      <Board
        store={store}
        title={store.policyLabel || (live ? hdr?.engines[engine]?.policy ?? '' : '')}
        sub={<><span className={'mode' + (live ? ' on' : '')}>{live ? '实时仿真' : '离线回放'}</span>{scTitle}</>}
        paused={live ? Boolean(hdr?.paused) : Boolean(player && !player.playing)}
      />
      <div className="stage-wrap" ref={wrap}>
        <div className="stage-box">
          <StageView store={store} palette={palette} selected={selected} onSelect={setSelected} onFrame={onFrame} />
        </div>
        {legend && <Legend />}
        {selected != null && store.jobs.has(selected) && (
          <Drawer store={store} jobId={selected} palette={palette} godView={god} segments={segs} onClose={() => setSelected(null)} />
        )}
      </div>
      <div className="transport">
        {player && (
          <>
            <PlayButton playing={player.playing} ended={player.t >= player.tEnd} onClick={toggle} />
            <Scrubber t={player.t} t0={player.tStart} t1={player.tEnd} series={replay!.r.timeseries} groups={store.groups}
              total={store.gpus.size} marks={marks} onSeek={seek} />
            <SpeedSeg speeds={REPLAY_SPEEDS} value={player.speed} onChange={setSpeed} />
          </>
        )}
        {live && hdr && (
          <>
            <PlayButton playing={!hdr.paused} onClick={toggle} />
            <Scrubber t={store.t} t0={store.series[0]?.t ?? store.t0} t1={Math.max(store.t, (store.series[0]?.t ?? 0) + 3600)} series={store.series}
              groups={store.groups} total={store.gpus.size} marks={tickerMarks(store)} />
            <select value={hdr.speed} onChange={(e) => feed.send(`SPEED ${e.target.value}`)} aria-label="实时倍速">
              {LIVE_SPEEDS.map((x) => <option key={x} value={x}>×{x}</option>)}
              {!LIVE_SPEEDS.includes(hdr.speed) && <option value={hdr.speed}>×{hdr.speed}</option>}
            </select>
            {hdr.n_engines > 1 && (
              <div className="seg" role="group" aria-label="查看哪个引擎">
                {hdr.engines.map((e, i) => (
                  <button key={i} type="button" className={i === engine ? 'on' : ''} onClick={() => setEngine(i)}>{e.policy}</button>
                ))}
              </div>
            )}
            <Popover label="制造场面" className="btn" align="right" up>
              {(close) => <Director send={feed.send} close={close} />}
            </Popover>
          </>
        )}
        <span className="t-sep" />
        <label className="switch" title="快捷键 G"><input type="checkbox" checked={god} onChange={(e) => setGod(e.target.checked)} />上帝视角</label>
        <label className="switch" title="快捷键 L"><input type="checkbox" checked={legend} onChange={(e) => setLegend(e.target.checked)} />图例</label>
        {player && replay && (
          <CopyLink build={() => `/?replay=${replay.r.scenario}&policy=${replay.r.policy}&t=${(player.t / 3600).toFixed(1)}&speed=${player.speed}`} />
        )}
        <KeyHelp extra={[['G', '上帝视角'], ['L', '图例']]} />
        {player && <button type="button" className="btn" onClick={exitReplay}>换场景</button>}
        {live && hdr && (
          <Popover label="停止仿真" className="btn danger" align="right" up>
            {(close) => <StopConfirm onStop={() => api.daemonStop()} close={close} />}
          </Popover>
        )}
      </div>
      <div className="bottom">
        <Ticker store={store} onPick={setSelected} />
        <MiniCharts store={store} version={tick} />
      </div>
    </div>
  )
}
