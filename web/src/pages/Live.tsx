/** 指挥中心：实时（守护进程）或离线回放 */
import { useEffect, useMemo, useRef, useState } from 'react'

import { api } from '../api'
import { fetchReplay, useApp, useMeta, useTick } from '../app-state'
import { Drawer } from '../components/Drawer'
import { Launch } from '../components/Launch'
import { Clock, Director, Kpis, Legend, MiniCharts, Ticker } from '../components/Panels'
import { useLiveFeed } from '../live'
import { StageView } from '../stage/StageView'
import { ClusterStore, ReplayPlayer } from '../store'
import type { Replay } from '../types'

const SPEEDS = [300, 1200, 3600, 10800]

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
    setLoading(`正在生成 ${scenario} 的回放（约 5 秒）……`)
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

  if (error) return <div className="launch"><h1>连不上网关</h1><p className="error">{error}</p></div>
  if (!meta) return <div className="launch muted">正在读取集群配置……</div>
  if (!store)
    return (
      <>
        {feed.online && <div className="launch muted">守护进程在线，正在接入实时数据……</div>}
        {!feed.online && (
          <Launch meta={meta} onReplay={startReplay} title="实验室显卡调度台"
            lead="六个课题组共用一个 40 卡的异构集群。选一个场景和调度策略，看任务如何排队、上卡、被抢占、迁移和完成。" />
        )}
        {loading && <p className="launch muted">{loading}</p>}
      </>
    )

  return (
    <LiveView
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

interface ViewProps {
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

function LiveView({ store, live, feed, replay, engine, setEngine, selected, setSelected, god, setGod, palette, tick, exitReplay }: ViewProps) {
  const player = replay?.player
  const hdr = feed.hdr
  const [, force] = useState(0)
  const playerRef = useRef(player)
  playerRef.current = player
  const onFrame = useMemo(() => (dt: number) => playerRef.current?.tick(dt), [])
  const segs = replay && selected != null ? replay.r.trajectories[String(selected)] : undefined

  return (
    <div className="live">
      <div className="bar">
        <Clock t={store.t} />
        <div style={{ display: 'grid', gap: 2 }}>
          <strong>{store.policyLabel || (live ? hdr?.engines[engine]?.policy : '')}</strong>
          <span className="muted" style={{ fontSize: 12 }}>
            {live ? `实时仿真：${hdr?.scenario}` : `离线回放：${replay?.r.scenario}`}
          </span>
        </div>
        {live && hdr && (
          <>
            {hdr.n_engines > 1 && (
              <div className="seg" role="group" aria-label="查看哪个引擎">
                {hdr.engines.map((e, i) => (
                  <button key={i} className={i === engine ? 'on' : ''} onClick={() => setEngine(i)}>{e.policy}</button>
                ))}
              </div>
            )}
            <button className="btn" onClick={() => feed.send(hdr.paused ? 'RESUME' : 'PAUSE')}>{hdr.paused ? '继续' : '暂停'}</button>
            <select value={hdr.speed} onChange={(e) => feed.send(`SPEED ${e.target.value}`)} aria-label="倍速">
              {[30, 60, 120, 300, 600, 1200, 3000].map((x) => <option key={x} value={x}>×{x}</option>)}
              {![30, 60, 120, 300, 600, 1200, 3000].includes(hdr.speed) && <option value={hdr.speed}>×{hdr.speed}</option>}
            </select>
            <Director send={feed.send} />
            <button className="btn danger" onClick={() => api.daemonStop()}>停止守护进程</button>
          </>
        )}
        {player && (
          <div className="replaybar">
            <button className="btn" onClick={() => { player.playing = !player.playing; force((x) => x + 1) }}>
              {player.playing ? '暂停' : player.t >= player.tEnd ? '已结束' : '播放'}
            </button>
            <div className="seg" role="group" aria-label="回放倍速">
              {SPEEDS.map((s) => (
                <button key={s} className={player.speed === s ? 'on' : ''} onClick={() => { player.speed = s; force((x) => x + 1) }}>
                  {s >= 3600 ? `1秒=${s / 3600}时` : `1秒=${s / 60}分`}
                </button>
              ))}
            </div>
            <input type="range" min={player.tStart} max={player.tEnd} step={60} value={player.t}
              onChange={(e) => { player.seek(Number(e.target.value)); force((x) => x + 1) }} aria-label="回放进度" />
            <button className="btn" onClick={exitReplay}>换场景</button>
          </div>
        )}
        <label className="muted" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <input type="checkbox" checked={god} onChange={(e) => setGod(e.target.checked)} />上帝视角
        </label>
        <Kpis k={store.kpi()} />
      </div>
      <div className="stage-wrap">
        <StageView store={store} palette={palette} selected={selected} onSelect={setSelected} onFrame={onFrame} />
        <Legend />
        {selected != null && store.jobs.has(selected) && (
          <Drawer store={store} jobId={selected} palette={palette} godView={god} segments={segs} onClose={() => setSelected(null)} />
        )}
      </div>
      <div className="bottom">
        <Ticker store={store} onPick={setSelected} />
        <MiniCharts store={store} version={tick} />
      </div>
    </div>
  )
}
