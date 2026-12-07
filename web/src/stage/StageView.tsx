/** React 包装：挂载 Pixi 舞台，悬停提示，点击选中任务 */
import { useEffect, useRef, useState } from 'react'

import type { ClusterStore } from '../store'
import { LINK_LABEL, MODE_LABEL, STATUS_LABEL, dur, type Palette } from '../theme'
import { Stage, type HoverInfo } from './Stage'

interface Props {
  store: ClusterStore
  palette: Palette
  compact?: boolean
  selected: number | null
  onSelect: (id: number | null) => void
  onFrame?: (dtMs: number) => void
}

export function StageView({ store, palette, compact, selected, onSelect, onFrame }: Props) {
  const el = useRef<HTMLDivElement>(null)
  const stage = useRef<Stage | null>(null)
  const [hover, setHover] = useState<HoverInfo | null>(null)
  const frameCb = useRef(onFrame)
  frameCb.current = onFrame
  const selectCb = useRef(onSelect)
  selectCb.current = onSelect

  useEffect(() => {
    const s = new Stage(el.current!, store, palette, compact)
    stage.current = s
    let alive = true
    s.onHover = setHover
    s.onSelect = (id) => selectCb.current(id)
    s.onFrame = (dt) => frameCb.current?.(dt)
    s.init().then(() => {
      if (!alive) s.destroy()
    })
    return () => {
      alive = false
      stage.current = null
      s.destroy()
    }
    // 舞台只创建一次；store / palette 变化通过下面的 effect 同步
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    stage.current?.bindStore(store)
  }, [store])
  useEffect(() => {
    stage.current?.setPalette(palette)
  }, [palette])
  useEffect(() => {
    if (stage.current) stage.current.selected = selected
  }, [selected])

  const rect = el.current?.getBoundingClientRect()
  return (
    <div className="stage" ref={el} aria-label="GPU 集群调度舞台">
      {hover && rect && <Tip store={store} h={hover} left={hover.x + 14} top={hover.y + 14} maxW={rect.width} />}
    </div>
  )
}

function Tip({ store, h, left, top, maxW }: { store: ClusterStore; h: HoverInfo; left: number; top: number; maxW: number }) {
  const j = h.jobId != null ? store.jobs.get(h.jobId) : undefined
  const g = h.gpuId ? store.gpus.get(h.gpuId) : undefined
  const x = Math.min(left, maxW - 330)
  if (h.kind === 'node' && h.node) return <NodeTip store={store} name={h.node} left={x} top={top} />
  if (h.kind === 'group' && h.group) return <GroupTip store={store} id={h.group} left={x} top={top} />
  return (
    <div className="tooltip" style={{ left: x, top }}>
      {g && (
        <div className="muted">
          {g.id}，{g.model}
          {!g.healthy ? '，故障' : ''}
          {g.reservedFor != null ? `，为 #${g.reservedFor} 预留` : ''}
          {g.allocs.length > 1 ? `，${g.allocs.length} 个任务共享（${MODE_LABEL[g.allocs[0].mode]}）` : ''}
        </div>
      )}
      {j ? (
        <>
          <b>{store.describeJob(j)}</b>
          <div>
            {j.gpuCount} 卡，每卡 {j.mem}G，{STATUS_LABEL[j.status]}
            {j.gpus.length ? `，${LINK_LABEL[j.link] ?? ''}` : ''}
          </div>
          <div className="muted">
            {j.status === 'pending'
              ? `已等待 ${dur(store.t - j.queueSince)}，自报 ${dur(j.walltime)}`
              : j.guaranteed
                ? '保证型：配额内，不会被抢占'
                : j.gpus.length
                  ? '机会型：借用闲置卡，可能被收回'
                  : ''}
          </div>
          <div className="muted">点击查看完整轨迹与调度解释</div>
        </>
      ) : (
        !g?.allocs.length && <div className="muted">空闲</div>
      )}
    </div>
  )
}

function NodeTip({ store, name, left, top }: { store: ClusterStore; name: string; left: number; top: number }) {
  const n = store.cluster.nodes.find((x) => x.name === name)
  if (!n) return null
  const m = store.cluster.models[n.model]
  const gpus = n.gpus.map((g) => store.gpus.get(g.id)).filter(Boolean)
  const busy = gpus.filter((g) => g!.allocs.length).length
  const bad = gpus.filter((g) => !g!.healthy).length
  const doms = new Set(n.gpus.map((g) => g.domain).filter(Boolean)).size
  return (
    <div className="tooltip" style={{ left, top }}>
      <b>{n.name}，{n.model} × {n.gpus.length}</b>
      {m && <div>显存 {m.mem}G，相对算力 ×{m.speed}{m.mig ? '，可切 MIG' : ''}</div>}
      <div className="muted">{doms ? `${doms} 个 NVLink 域` : '卡间走 PCIe'}，节点间{n.inter === 'ib' ? ' InfiniBand' : '以太网'}</div>
      <div className="muted">{bad ? `${bad} 张故障，` : ''}{busy} / {n.gpus.length} 张在用</div>
    </div>
  )
}

function GroupTip({ store, id, left, top }: { store: ClusterStore; id: string; left: number; top: number }) {
  const g = store.groupStatus().find((x) => x.id === id)
  if (!g) return null
  return (
    <div className="tooltip" style={{ left, top }}>
      <b>{g.name}</b>
      <div>占 {g.held.toFixed(1)} 卡，保底 {g.entitled.toFixed(1)} 卡{g.held > g.entitled + 1e-6 ? `，其中 ${(g.held - g.entitled).toFixed(1)} 卡是借来的` : ''}</div>
      <div className="muted">排队 {g.pending} 个；当前满足率 {(g.satNow * 100).toFixed(0)}%，至今平均 {(g.satAvg * 100).toFixed(0)}%</div>
    </div>
  )
}
