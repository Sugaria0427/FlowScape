/** 全局：主题、元信息缓存、回放缓存 */
import { createContext, useContext, useEffect, useState } from 'react'

import { api } from './api'
import { PALETTES, type Palette, type ThemeName } from './theme'
import type { Meta, Replay } from './types'

function loadTheme(): ThemeName {
  const q = new URLSearchParams(location.search).get('theme')
  if (q === 'light' || q === 'dark') return q
  try {
    return (localStorage.getItem('flowscape-theme') as ThemeName) || 'dark'
  } catch {
    return 'dark'
  }
}

interface AppCtx {
  theme: ThemeName
  palette: Palette
  toggleTheme: () => void
}

const Ctx = createContext<AppCtx>({ theme: 'dark', palette: PALETTES.dark, toggleTheme: () => {} })

/** 同步写 <html data-theme>：图表在渲染期间读 CSS 变量，必须先于状态更新切换，否则会读到上一个主题的颜色 */
function applyTheme(t: ThemeName): ThemeName {
  document.documentElement.dataset.theme = t
  return t
}

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [theme, setTheme] = useState<ThemeName>(() => applyTheme(loadTheme()))
  useEffect(() => {
    try {
      localStorage.setItem('flowscape-theme', theme)
    } catch {
      /* 隐私模式等场景无法持久化，不影响使用 */
    }
  }, [theme])
  const toggleTheme = () => setTheme(applyTheme(theme === 'dark' ? 'light' : 'dark'))
  return (
    <Ctx.Provider value={{ theme, palette: PALETTES[theme], toggleTheme }}>
      {children}
    </Ctx.Provider>
  )
}

export const useApp = () => useContext(Ctx)

const metaCache = new Map<string, Promise<Meta>>()
export function useMeta(scenario = 'baseline_day'): { meta: Meta | null; error: string } {
  const [meta, setMeta] = useState<Meta | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let alive = true
    if (!metaCache.has(scenario)) metaCache.set(scenario, api.meta(scenario))
    metaCache
      .get(scenario)!
      .then((m) => alive && (setMeta(m), setError('')))
      .catch((e) => {
        metaCache.delete(scenario)
        if (alive) setError(`无法连接网关：${e.message}。请先启动网关（scripts/dev.sh）。`)
      })
    return () => {
      alive = false
    }
  }, [scenario])
  return { meta, error }
}

const replayCache = new Map<string, Promise<Replay>>()
export function fetchReplay(scenario: string, policy: string, seed = 1): Promise<Replay> {
  const key = `${scenario}|${policy}|${seed}`
  if (!replayCache.has(key)) {
    const p = api.replay(scenario, policy, seed)
    p.catch(() => replayCache.delete(key))
    replayCache.set(key, p)
  }
  return replayCache.get(key)!
}

export function useReplays(scenario: string, policies: string[], seed = 1): { data: Replay[] | null; loading: boolean; error: string } {
  const [data, setData] = useState<Replay[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const key = policies.join(',')
  useEffect(() => {
    let alive = true
    if (!policies.length) return
    setLoading(true)
    setError('')
    Promise.all(policies.map((p) => fetchReplay(scenario, p, seed)))
      .then((r) => alive && setData(r))
      .catch((e) => alive && setError(e.message))
      .finally(() => alive && setLoading(false))
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scenario, key, seed])
  return { data, loading, error }
}

/** 以固定频率触发重渲染（Pixi 自己 60fps，React 面板 4~5fps 足够） */
export function useTick(ms = 250): number {
  const [n, setN] = useState(0)
  useEffect(() => {
    const id = window.setInterval(() => setN((x) => x + 1), ms)
    return () => window.clearInterval(id)
  }, [ms])
  return n
}
