/** 任务详情抽屉：时长（上帝视角 vs 调度器视角）、调度解释、抢占判断、生命周期轨迹 */
import type { ClusterStore, JobView } from '../store'
import { LINK_LABEL, MODE_LABEL, STATUS_LABEL, clock, dur, groupColor, hex, type Palette } from '../theme'
import type { Explain, Segment } from '../types'

interface Props {
  store: ClusterStore
  jobId: number
  palette: Palette
  godView: boolean
  segments?: Segment[]
  onClose: () => void
}

const at = (t: number | null | undefined) => {
  if (t == null) return '—'
  const c = clock(t)
  return `第 ${c.day} 天 ${c.hhmm}`
}

export function Drawer({ store, jobId, palette, godView, segments, onClose }: Props) {
  const j = store.jobs.get(jobId)
  if (!j) return null
  const now = store.t
  const color = hex(groupColor(palette, j.group))
  const progress = store.progressOf(j)
  const waiting = j.queueTime + (j.status === 'pending' ? now - j.queueSince : 0)
  const running = j.live?.runElapsed ?? (j.gpus.length && j.firstStart != null ? now - (lastStart(j) ?? now) : 0)
  return (
    <aside className="drawer" aria-label={`任务 ${j.id} 详情`}>
      <button className="btn close" onClick={onClose}>关闭</button>
      <h2 style={{ borderLeft: `4px solid ${color}`, paddingLeft: 8 }}>{store.describeJob(j)}</h2>
      <p className="muted" style={{ margin: '4px 0 12px' }}>
        {STATUS_LABEL[j.status]}
        {j.gpus.length ? `，${j.guaranteed ? '保证型（配额内，不会被抢占）' : '机会型（借用闲置卡）'}` : ''}
      </p>
      <dl>
        <dt>提交人</dt><dd>{j.user || '—'}</dd>
        <dt>资源需求</dt><dd>{j.gpuCount} 张卡，每卡显存 {j.mem}G</dd>
        <dt>自报时长上限</dt><dd>{dur(j.walltime)}（超过会被强杀）</dd>
        {j.deadline != null && <><dt>截止时间</dt><dd>{at(j.deadline)}{j.ddlMissed ? '，已错过' : ''}</dd></>}
        <dt>提交</dt><dd>{at(j.submit)}</dd>
        <dt>首次开工</dt><dd>{at(j.firstStart)}</dd>
        {j.finish != null && <><dt>结束</dt><dd>{at(j.finish)}</dd></>}
        <dt>checkpoint</dt><dd>{j.checkpointable ? '支持，被抢占时可从存盘处恢复' : '不支持，被抢占即进度全失'}</dd>
      </dl>

      <h4>时长</h4>
      <dl>
        <dt>累计排队</dt><dd>{dur(waiting)}</dd>
        <dt>本次已运行</dt><dd>{j.gpus.length ? dur(running) : '—'}</dd>
        <dt>被抢占 / 迁移</dt><dd>{j.preempts} 次 / {j.migrations} 次{j.lostWork > 0 ? `，作废工作量 ${dur(j.lostWork)}（V100 当量）` : ''}</dd>
      </dl>
      {j.live && (
        <>
          <div className="kv" style={{ marginTop: 8 }}>
            <span>调度器看到的进度</span><span>{j.live.reported == null ? '不上报（非训练任务）' : `${(j.live.reported * 100).toFixed(0)}%（带噪声的上报）`}</span>
            <span>调度器估计剩余</span><span>{dur(j.live.estRemaining)}</span>
            {godView && <><span>真实剩余</span><span>{dur(j.live.realRemaining)}</span></>}
          </div>
        </>
      )}
      {godView && progress != null && (
        <>
          <div className="pbar" title="真实进度（上帝视角）"><span style={{ width: `${progress * 100}%`, background: color }} />{j.live?.reported != null && <em style={{ left: `${j.live.reported * 100}%` }} />}</div>
          <div className="muted" style={{ fontSize: 12 }}>
            真实进度 {(progress * 100).toFixed(0)}%{j.live?.reported != null ? '，黄线为调度器看到的上报值' : ''}
          </div>
        </>
      )}
      {!godView && <p className="muted" style={{ fontSize: 12 }}>打开"上帝视角"可以对照真实进度与剩余时间。</p>}

      {segments && segments.length > 0 && (
        <>
          <h4>生命周期轨迹</h4>
          <Track j={j} segs={segments} now={now} color={color} />
        </>
      )}

      {j.explain && <ExplainCard title="为什么这样调度" ex={j.explain} />}
      {j.preemptExplain && <PreemptCard ex={j.preemptExplain} />}

      <h4>事件记录</h4>
      <ul className="hist">
        {j.history.map((h, i) => (
          <li key={i}><span className="t">{at(h.t).replace('第 ', 'D').replace(' 天 ', ' ')}</span><span>{h.text}</span></li>
        ))}
      </ul>
    </aside>
  )
}

function lastStart(j: JobView): number | null {
  for (let i = j.history.length - 1; i >= 0; i--) if (j.history[i].ev === 'start') return j.history[i].t
  return null
}

function ExplainCard({ title, ex }: { title: string; ex: Explain }) {
  const b = (ex.breakdown ?? {}) as Record<string, unknown>
  const pl = ex.placement
  const skip = new Set(['why', 'hcfs'])
  return (
    <>
      <h4>{title}</h4>
      <div className="explain">
        {ex.text && <p>{ex.text}</p>}
        <div className="kv">
          <span>策略</span><span>{ex.policy}</span>
          {ex.rank != null && <><span>队列排名</span><span>第 {ex.rank} / {ex.queue_len} 位{ex.backfilled ? '（回填插空）' : ''}</span></>}
          {Object.entries(b).filter(([k, v]) => !skip.has(k) && v != null).map(([k, v]) => (
            <Fragment2 key={k} k={BK[k] ?? k} v={typeof v === 'number' ? +v.toFixed(3) : String(v)} />
          ))}
          {pl && <><span>放置</span><span>{MODE_LABEL[pl.mode] ?? pl.mode}，{LINK_LABEL[pl.link] ?? pl.link}{pl.note ? `，${pl.note}` : ''}</span></>}
        </div>
        {pl?.candidates?.length ? (
          <table className="cands" style={{ marginTop: 8 }}>
            <thead><tr><th>候选卡组</th><th>型号</th><th>互联</th><th>有效速率</th></tr></thead>
            <tbody>
              {pl.candidates.map((c, i) => (
                <tr key={i} style={i === 0 ? { fontWeight: 600 } : undefined}>
                  <td>{(c.gpus as string[]).join(' ')}</td><td>{String(c.model ?? c.mode ?? '')}</td>
                  <td>{LINK_LABEL[String(c.link)] ?? String(c.link ?? '')}</td><td>{c.rate != null ? String(c.rate) : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
      </div>
    </>
  )
}

function PreemptCard({ ex }: { ex: Explain }) {
  const c = ex.cost ?? {}
  const v = ex.verdict
  return (
    <>
      <h4>为什么被抢占</h4>
      <div className="explain">
        {ex.text && <p>{ex.text}</p>}
        <div className="kv">
          <span>丢失进度</span><span>{dur(Number(c.lost_s))}{c.killed ? '（无 checkpoint，全部作废）' : ''}</span>
          <span>保存耗时</span><span>{dur(Number(c.save_s))}</span>
          <span>恢复与启动</span><span>{dur(Number(c.restore_s))}</span>
          <span>总代价</span><span>{(Number(c.cost_gpu_s) / 3600).toFixed(2)} 卡·时</span>
          {v && <><span>受益方收益</span><span>{(v.gain / 3600).toFixed(2)} 卡·时（#{v.beneficiary}）</span>
            <span>判断</span><span>{v.worth ? '收益大于代价，执行' : '不值得'}</span></>}
        </div>
      </div>
    </>
  )
}

function Fragment2({ k, v }: { k: string; v: string | number }) {
  return <><span>{k}</span><span>{v}</span></>
}

const BK: Record<string, string> = {
  tier: '所在层', group_vr_lead_h: 'vruntime 领先（集群·时）', user_vr_h: '用户 vruntime（时）', quota_used: '组已占卡数',
  quota: '组保底卡数', slack_h: 'DDL 余量（时）', submit: '提交时刻', est_gpu_h: '自报卡·时', priority: '静态优先级',
  aging: '老化加分', deadline_in_h: '距截止（时）', level: 'MLFQ 级别', attained_h: '已获服务（V100·时）',
  fs_factor: '公平份额因子', age: '等待因子', pass: 'Stride pass', dominant_share: '主导份额',
}

const PHASE_COLOR: Record<string, string> = { starting: 'var(--ink-2)', ckpt: '#ffffff', preempting: 'var(--critical)' }

function Track({ j, segs, now, color }: { j: JobView; segs: Segment[]; now: number; color: string }) {
  const t0 = j.submit
  const t1 = Math.max(j.finish ?? now, ...segs.map((s) => s.end ?? now), t0 + 1)
  const W = 360
  const x = (t: number) => ((t - t0) / (t1 - t0)) * W
  const vis = segs.filter((s) => s.start <= now)
  return (
    <div>
      <svg width="100%" viewBox={`0 0 ${W} 34`} role="img" aria-label="任务生命周期：灰色为排队，彩色为运行，红色为被抢占">
        <rect x={0} y={12} width={x(Math.min(now, t1))} height={10} fill="var(--rail)" />
        {vis.map((s, i) => {
          const e = Math.min(s.end ?? now, now)
          const fill = s.phase === 'running' ? color : PHASE_COLOR[s.phase] ?? 'var(--ink-2)'
          return <rect key={i} x={x(s.start)} y={8} width={Math.max(1, x(e) - x(s.start))} height={18} fill={fill} opacity={s.phase === 'starting' ? 0.6 : 1}><title>{`${s.phase} ${s.gpus.join(',')} 速率 ${s.rate}`}</title></rect>
        })}
      </svg>
      <ul className="hist">
        {vis.filter((s) => s.phase === 'starting').map((s, i) => (
          <li key={i}><span className="t">第 {i + 1} 次</span><span>{s.gpus.join('、')}{s.note ? `（${s.note}）` : ''}</span></li>
        ))}
      </ul>
    </div>
  )
}
