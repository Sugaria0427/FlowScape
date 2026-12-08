/** 传动条部件：播放键、倍速、快捷键、事件刻度、复制此刻链接（指挥中心与对决共用） */
import { useEffect, useRef, useState } from 'react'

import type { ClusterStore } from '../store'
import type { Replay } from '../types'
import { Popover } from './viz/Chip'
import type { Mark } from './viz/Scrubber'

export const REPLAY_SPEEDS = [300, 1200, 3600, 10800]
export const speedLabel = (s: number) => (s >= 3600 ? `1秒=${s / 3600}时` : `1秒=${s / 60}分`)

export function PlayButton({ playing, ended, onClick }: { playing: boolean; ended?: boolean; onClick: () => void }) {
  const label = playing ? '暂停' : ended ? '从头播放' : '播放'
  return (
    <button type="button" className="play" onClick={onClick} aria-label={`${label}（空格）`} title={`${label}（空格）`}>
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden>
        {playing ? <path d="M4 2.5h2.6v11H4zM9.4 2.5H12v11H9.4z" fill="currentColor" /> : ended ? <path d="M3 8a5 5 0 1 0 1.6-3.7M3 2v3.6h3.6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /> : <path d="M4.5 2.5 13 8l-8.5 5.5z" fill="currentColor" />}
      </svg>
    </button>
  )
}

export function SpeedSeg({ speeds, value, onChange }: { speeds: number[]; value: number; onChange: (s: number) => void }) {
  return (
    <div className="seg" role="group" aria-label="回放倍速（数字键 1–4）">
      {speeds.map((s, i) => (
        <button key={s} type="button" className={value === s ? 'on' : ''} aria-pressed={value === s} title={`快捷键 ${i + 1}`} onClick={() => onChange(s)}>
          {speedLabel(s)}
        </button>
      ))}
    </div>
  )
}

/** 回放里值得标出来的时刻：抢占 / 超时（红）、节点故障（琥珀）、错过 DDL（红） */
export function replayMarks(r: Replay): Mark[] {
  const out: Mark[] = []
  for (const e of r.events) {
    if (e.ev === 'preempt' || e.ev === 'timeout') out.push({ t: e.t, kind: 'preempt' })
    else if (e.ev === 'node_down') out.push({ t: e.t, kind: 'node' })
    else if (e.ev === 'ddl_miss') out.push({ t: e.t, kind: 'ddl' })
  }
  return out
}

export function tickerMarks(store: ClusterStore): Mark[] {
  return store.ticker
    .filter((x) => x.kind === 'preempt' || x.kind === 'timeout' || x.kind === 'node' || x.kind === 'ddl')
    .map((x) => ({ t: x.t, kind: x.kind === 'node' ? 'node' : x.kind === 'ddl' ? 'ddl' : 'preempt' }))
}

/** 全局快捷键：焦点在输入框、按钮、滑块上时让位给控件本身 */
export function useShortcuts(map: Record<string, () => void>) {
  const ref = useRef(map)
  ref.current = map
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return
      const el = e.target as HTMLElement
      if (el.closest('input, select, textarea, [role="slider"], [role="dialog"]')) return
      if (e.key === ' ' && el.closest('button')) return
      const key = e.key === ' ' ? 'Space' : e.key.length === 1 ? e.key.toLowerCase() : e.key
      const fn = ref.current[key]
      if (!fn) return
      e.preventDefault()
      fn()
    }
    window.addEventListener('keydown', on)
    return () => window.removeEventListener('keydown', on)
  }, [])
}

export function CopyLink({ build }: { build: () => string }) {
  const [done, setDone] = useState(false)
  return (
    <button type="button" className="btn ghost" title="复制一个直达此刻的链接，答辩时存成书签" onClick={async () => {
      const url = location.origin + build()
      try {
        await navigator.clipboard.writeText(url)
      } catch {
        window.prompt('复制这个链接：', url)
      }
      setDone(true)
      window.setTimeout(() => setDone(false), 1600)
    }}>
      {done ? '已复制' : '复制此刻链接'}
    </button>
  )
}

export function KeyHelp({ extra = [] }: { extra?: [string, string][] }) {
  const rows: [string, string][] = [['空格', '播放 / 暂停'], ['← →', '后退 / 前进 1 小时'], ['1 – 4', '切换倍速'], ...extra, ['Esc', '关闭详情']]
  return (
    <Popover label="?" className="btn icon ghost" align="right" up>
      {() => (
        <div className="keyhelp" aria-label="快捷键">
          <p className="pop-h">快捷键</p>
          <dl>{rows.map(([k, v]) => <div key={k}><dt><span className="kbd">{k}</span></dt><dd>{v}</dd></div>)}</dl>
        </div>
      )}
    </Popover>
  )
}

/**
 * 从启动面板切到大屏时把页面滚回顶部：手机上启动面板很长，滚到底点了“离线回放”之后
 * 滚动容器会保留原来的位置，大屏的状态牌就停在视口上方
 */
export function ScrollTopOnMount() {
  const el = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    el.current?.closest('.page')?.scrollTo(0, 0)
  }, [])
  return <span ref={el} hidden />
}
