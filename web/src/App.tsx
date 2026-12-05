import { NavLink, Route, Routes } from 'react-router-dom'

import { useApp } from './app-state'
import { ClusterPage } from './pages/Cluster'
import { DuelPage } from './pages/Duel'
import { FairnessPage } from './pages/Fairness'
import { LabPage } from './pages/Lab'
import { LivePage } from './pages/Live'
import { TimelinePage } from './pages/Timeline'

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
        <Routes>
          <Route path="/" element={<LivePage />} />
          <Route path="/duel" element={<DuelPage />} />
          <Route path="/fairness" element={<FairnessPage />} />
          <Route path="/timeline" element={<TimelinePage />} />
          <Route path="/lab" element={<LabPage />} />
          <Route path="/cluster" element={<ClusterPage />} />
        </Routes>
      </main>
    </div>
  )
}
