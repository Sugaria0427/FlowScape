import { Suspense, lazy } from 'react'
import { Link, NavLink, Route, Routes } from 'react-router-dom'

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
        <Link to="/" className="brand" aria-label="FlowScape 首页">
          <b className="tape">FlowScape</b>
          <span>实验室显卡调度台</span>
        </Link>
        <ul className="keys">
          {LINKS.map(([to, label]) => (
            <li key={to}>
              <NavLink to={to} end={to === '/'} className={({ isActive }) => (isActive ? 'active' : '')}>
                <i className="led" aria-hidden />
                {label}
              </NavLink>
            </li>
          ))}
        </ul>
        <span className="spacer vent" aria-hidden />
        <button className="btn ghost" onClick={toggleTheme} title={theme === 'dark' ? '亮色主题更适合投影仪' : '切回暗色主题'}>
          {theme === 'dark' ? '亮色' : '暗色'}
        </button>
      </nav>
      <main className="page">
        <Suspense fallback={<div className="page-body"><p className="state">正在加载页面</p></div>}>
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
