/** 实时数据：WebSocket → 每个引擎一个 ClusterStore */
import { useEffect, useRef, useState } from 'react'

import { LiveSocket, api, type LiveMsg, type LiveSample } from './api'
import { ClusterStore } from './store'
import type { DaemonHdr, SimEvent, Snapshot, TimeSample } from './types'

const toSample = (s: LiveSample): TimeSample => ({
  t: s.t, util: s.util, eff_util: s.eff_util, queue: s.queue, running: s.running, pending_gpus: 0,
  groups: Object.fromEntries(Object.entries(s.groups).map(([g, v]) => [g, { held: v.held, pending: v.pending, pending_gpus: 0, attained_h: 0 }])),
})

export interface LiveFeed {
  connected: boolean
  online: boolean
  hdr: DaemonHdr | null
  stores: ClusterStore[]
  send: (cmd: string) => void
  lastCtl: string
}

export function useLiveFeed(): LiveFeed {
  const [connected, setConnected] = useState(false)
  const [online, setOnline] = useState(false)
  const [hdr, setHdr] = useState<DaemonHdr | null>(null)
  const [stores, setStores] = useState<ClusterStore[]>([])
  const [lastCtl, setLastCtl] = useState('')
  const sock = useRef<LiveSocket | null>(null)
  const buf = useRef<{ events: Map<number, SimEvent[]>; snaps: Map<number, Snapshot>; series: Map<number, LiveSample[]>; scenario: string; stores: ClusterStore[] }>({
    events: new Map(), snaps: new Map(), series: new Map(), scenario: '', stores: [],
  })

  useEffect(() => {
    const s = new LiveSocket()
    sock.current = s
    const b = buf.current

    const rebuild = (h: DaemonHdr) => {
      if (b.scenario === h.scenario) return // 已建好或正在拉取元信息
      b.scenario = h.scenario
      const sc = h.scenario
      api.meta(sc).then((m) => {
        if (b.scenario !== sc) return
        const list = Array.from({ length: h.n_engines }, (_, e) => {
          const st = new ClusterStore(m.cluster)
          st.pruneTerminal = true // 实时模式可能连续跑几个小时，裁剪已结束的旧任务
          st.animate = false
          for (const ev of b.events.get(e) ?? []) st.apply(ev)
          st.series = (b.series.get(e) ?? []).map(toSample)
          const sn = b.snaps.get(e)
          if (sn) st.applySnapshot(sn)
          st.animate = true
          return st
        })
        b.stores = list
        setStores(list)
      }).catch(() => {
        b.scenario = '' // 元信息拉取失败：清掉标记，下一次头部消息到来时重试
      })
    }

    s.onStatus = setConnected
    s.onMessage = (m: LiveMsg) => {
      switch (m.type) {
        case 'init': {
          b.events.clear()
          b.snaps.clear()
          for (const [e, evs] of Object.entries(m.events)) b.events.set(Number(e), evs)
          for (const [e, sn] of Object.entries(m.snaps)) b.snaps.set(Number(e), sn)
          b.series.clear()
          for (const [e, ss] of Object.entries(m.series ?? {})) b.series.set(Number(e), ss)
          setOnline(m.online)
          setHdr(m.hdr)
          b.stores = []
          b.scenario = ''
          setStores([])
          if (m.hdr) rebuild(m.hdr)
          break
        }
        case 'hdr':
          setHdr(m.hdr)
          setOnline(true)
          rebuild(m.hdr)
          b.stores.forEach((st) => st.advanceClock(m.hdr.sim_now))
          break
        case 'events': {
          const arr = b.events.get(m.e) ?? []
          arr.push(...m.items)
          if (arr.length > 1500) arr.splice(0, arr.length - 1500)
          b.events.set(m.e, arr)
          const st = b.stores[m.e]
          if (st) for (const ev of m.items) st.apply(ev)
          break
        }
        case 'snap':
          b.snaps.set(m.e, m.data)
          b.stores[m.e]?.applySnapshot(m.data)
          break
        case 'online':
          setOnline(true)
          break
        case 'offline':
          setOnline(false)
          setHdr(null)
          b.stores = []
          b.scenario = ''
          b.events.clear()
          b.snaps.clear()
          b.series.clear()
          setStores([])
          break
        case 'ctl_result':
          setLastCtl(m.resp)
          break
      }
    }
    s.connect()
    return () => s.close()
  }, [])

  return { connected, online, hdr, stores, send: (cmd) => sock.current?.send(cmd), lastCtl }
}
