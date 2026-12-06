import { Suspense, lazy } from 'react'
import { NavLink, Route, Routes } from 'react-router-dom'

import { useApp } from './app-state'

// 各页面按需加载：打开指挥中心时不必下载实验室、公平性等页面的 ECharts 代码
const LivePage = lazy(() => import('./pages/Live').then((m) => ({ default: m.LivePage })))
const DuelPage = lazy(() => import('./pages/Duel').then((m) => ({ default: m.DuelPage })))
const FairnessPage = lazy(() => import('./pages/Fairness').then((m) => ({ default: m.FairnessPage })))
const TimelinePage = lazy(() => import('./pages/Timeline').then((m) => ({ default: m.TimelinePage })))
const LabPage = lazy(() => import('./pages/Lab').then((m) => ({ default: m.LabPage })))
const ClusterPage = lazy(() => import('./pages/Cluster').then((m) => ({ default: m.ClusterPage })))

const LINKS: [string, string][] = [
  ['/', '指挥中心'],
  ['/duel', '算法对决'],
  ['/fairness', '公平性'],
  ['/timeline', '调度轨迹'],
  ['/lab', '实验室'],
  ['/cluster', '集群与课题组'],
]

export default function App() {
  const { theme, toggleTheme } = useApp()
  return (
    <div className="shell">
      <nav className="nav" aria-label="主导航">
        <div className="brand">
          <b>FlowScape</b>
          <span>实验室显卡调度台</span>
        </div>
        {LINKS.map(([to, label]) => (
          <NavLink key={to} to={to} end={to === '/'} className={({ isActive }) => (isActive ? 'active' : '')}>
            {label}
          </NavLink>
        ))}
        <span className="spacer" />
        <button className="btn" onClick={toggleTheme} aria-label="切换明暗主题">
          {theme === 'dark' ? '切到亮色（投影用）' : '切到暗色'}
        </button>
      </nav>
      <main className="page">
        <Suspense fallback={<div className="launch muted">正在加载……</div>}>
        <Routes>
          <Route path="/" element={<LivePage />} />
          <Route path="/duel" element={<DuelPage />} />
          <Route path="/fairness" element={<FairnessPage />} />
          <Route path="/timeline" element={<TimelinePage />} />
          <Route path="/lab" element={<LabPage />} />
          <Route path="/cluster" element={<ClusterPage />} />
        </Routes>
        </Suspense>
      </main>
    </div>
  )
}
