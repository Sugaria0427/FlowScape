/**
 * 主舞台（PixiJS）：铁路调度台隐喻
 *   左：课题组"车站"（配额条：保底线 / 已占 / 借入）
 *   中：每组一条"股道"，排队任务像列车一样停靠，队头在右侧信号机处，等得越久越"热"
 *   右：机房，每台服务器一排机柜；格子按占用它的课题组着色（领地图），MIG/MPS 切分格子，
 *       NVLink 域用托架线标出，多卡任务用连接带串起来，跨节点画弧线
 * 动画：到达驶入股道 → 开工沿曲线驶入卡位 → 被抢占闪红退回股道 → 完成化作粒子回到车站
 */
import { Application, Container, Graphics, Text, TextStyle } from 'pixi.js'

import type { ClusterStore, Effect, GpuView, JobView } from '../store'
import { groupColor, type Palette } from '../theme'

const W = 1600
const H_MAX = 800
const H_MIN = 560
const PAD_T = 40
const PAD_B = 12
const ST_X = 24
const LANE_X0 = 250
const LANE_HEAD = 752
const SLOT = 24
const ROOM_X = 900
const ROOM_R = 1588
const LABEL_W = 128

type Pt = { x: number; y: number }

interface Flight {
  from: Pt
  to: Pt
  color: number
  job: JobView
  t0: number
  dur: number
  red: boolean
  fade: boolean
}

interface Particle {
  x: number
  y: number
  vx: number
  vy: number
  life: number
  color: number
  tx: number
  ty: number
}

export interface HoverInfo {
  kind: 'job' | 'gpu'
  jobId?: number
  gpuId?: string
  x: number
  y: number
}

const FONT = '"Source Han Sans SC", "Source Han Sans CN", "Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", sans-serif'
const NUM_FONT = '"Barlow Condensed", ' + FONT

export class Stage {
  app = new Application()
  private root = new Container()
  private staticG = new Graphics()
  private dyn = new Graphics()
  private fxG = new Graphics()
  private texts = new Container()
  private laneTexts: Text[] = []
  private stationTexts: Text[] = []
  private ready = false
  private flights: Flight[] = []
  private particles: Particle[] = []
  private pulses = new Map<string, number>()
  private nodeFlash = new Map<string, number>()
  private tokenPos = new Map<number, Pt>()
  private hitTokens: { id: number; x: number; y: number; r: number }[] = []
  private cellRects = new Map<string, { x: number; y: number; w: number; h: number }>()
  private unsub: (() => void) | null = null
  private time = 0
  private H = H_MAX
  selected: number | null = null
  onHover: (h: HoverInfo | null) => void = () => {}
  onSelect: (jobId: number | null, gpuId?: string) => void = () => {}
  onFrame: (dtMs: number) => void = () => {}

  private el: HTMLElement
  private store: ClusterStore
  private pal: Palette
  private compact: boolean

  constructor(el: HTMLElement, store: ClusterStore, pal: Palette, compact = false) {
    this.el = el
    this.store = store
    this.pal = pal
    this.compact = compact
  }

  async init(): Promise<void> {
    await this.app.init({ resizeTo: this.el, antialias: true, backgroundAlpha: 0, resolution: window.devicePixelRatio || 1, autoDensity: true })
    this.el.appendChild(this.app.canvas)
    this.root.addChild(this.staticG, this.dyn, this.fxG, this.texts)
    this.app.stage.addChild(this.root)
    this.app.stage.eventMode = 'static'
    this.app.stage.hitArea = this.app.screen
    this.app.stage.on('pointermove', (e) => this.hover(e.global.x, e.global.y))
    this.app.stage.on('pointerleave', () => this.onHover(null))
    this.app.stage.on('pointertap', (e) => this.tap(e.global.x, e.global.y))
    this.bindStore(this.store)
    this.buildStatic()
    this.app.ticker.add((tk) => this.frame(tk.deltaMS))
    this.ready = true
  }

  destroy(): void {
    this.unsub?.()
    if (this.ready) this.app.destroy(true, { children: true })
  }

  bindStore(store: ClusterStore): void {
    this.unsub?.()
    this.store = store
    this.tokenPos.clear()
    this.flights = []
    this.unsub = store.onEffect((e) => this.effect(e))
    if (this.ready) this.buildStatic()
  }

  setPalette(p: Palette): void {
    this.pal = p
    if (this.ready) this.buildStatic()
  }

  // ------------------------------------------------------------ 几何
  private get nGroups() {
    return this.store.groups.length
  }
  private laneH() {
    return (this.H - PAD_T - PAD_B) / this.nGroups
  }
  private laneY(i: number) {
    return PAD_T + (i + 0.5) * this.laneH()
  }
  private groupIndex(gid: string) {
    return Math.max(0, this.store.groups.findIndex((g) => g.id === gid))
  }
  private nodes() {
    return this.store.cluster.nodes.filter((n) => n.gpus.every((g) => this.store.gpus.has(g.id)))
  }
  private rowGeom() {
    const nodes = this.nodes()
    const maxG = Math.max(...nodes.map((n) => n.gpus.length), 4)
    const rowH = Math.min(140, (this.H - PAD_T - PAD_B) / Math.max(nodes.length, 1))
    const gap = 6
    const cellW = (ROOM_R - ROOM_X - LABEL_W - (maxG - 1) * gap) / maxG
    const cellH = Math.max(28, rowH - 36)
    return { nodes, rowH, gap, cellW, cellH }
  }
  private stationPt(gid: string): Pt {
    return { x: ST_X + 18, y: this.laneY(this.groupIndex(gid)) }
  }
  private cellCenter(gid: string): Pt {
    const r = this.cellRects.get(gid)
    return r ? { x: r.x + r.w / 2, y: r.y + r.h / 2 } : { x: ROOM_X, y: this.H / 2 }
  }

  // ------------------------------------------------------------ 静态层：股道、机柜框、文字
  private buildStatic(): void {
    const p = this.pal
    const g = this.staticG
    g.clear()
    this.texts.removeChildren().forEach((c) => c.destroy())
    this.laneTexts = []
    this.stationTexts = []
    this.cellRects.clear()
    const small = new TextStyle({ fontFamily: FONT, fontSize: 12, fill: p.ink2 })
    const head = new TextStyle({ fontFamily: FONT, fontSize: 14, fill: p.ink2, fontWeight: '500' })
    const add = (t: Text) => {
      this.texts.addChild(t)
      return t
    }
    if (!this.compact) {
      add(new Text({ text: '课题组', style: head })).position.set(ST_X, 10)
      add(new Text({ text: '排队股道（右侧为队头）', style: head })).position.set(LANE_X0, 10)
      add(new Text({ text: '机房', style: head })).position.set(ROOM_X, 10)
    }
    // 股道
    this.store.groups.forEach((grp, i) => {
      const y = this.laneY(i)
      const c = groupColor(p, grp.id)
      g.moveTo(LANE_X0 - 10, y).lineTo(LANE_HEAD + 12, y).stroke({ width: 2, color: p.rail })
      for (let x = LANE_X0; x <= LANE_HEAD; x += SLOT) g.moveTo(x, y - 4).lineTo(x, y + 4).stroke({ width: 1, color: p.rail, alpha: 0.7 })
      // 信号机
      g.circle(LANE_HEAD + 22, y, 4).fill({ color: p.railLit })
      // 通往机房的咽喉曲线
      g.moveTo(LANE_HEAD + 26, y).bezierCurveTo(LANE_HEAD + 90, y, ROOM_X - 70, this.H / 2, ROOM_X - 14, this.H / 2).stroke({ width: 1.5, color: p.rail, alpha: 0.8 })
      // 车站标记
      g.circle(ST_X + 18, y, 9).stroke({ width: 3, color: c })
      const name = add(new Text({ text: grp.name, style: new TextStyle({ fontFamily: FONT, fontSize: this.compact ? 13 : 15, fill: p.ink, fontWeight: '600' }) }))
      name.position.set(ST_X + 34, y - 24)
      const st = add(new Text({ text: '', style: small }))
      st.position.set(ST_X + 34, y + 14)
      this.stationTexts.push(st)
      const lt = add(new Text({ text: '', style: new TextStyle({ fontFamily: NUM_FONT, fontSize: 15, fill: p.ink2 }) }))
      lt.position.set(LANE_X0 - 34, y - 26)
      this.laneTexts.push(lt)
    })
    // 机柜
    const { nodes, rowH, gap, cellW, cellH } = this.rowGeom()
    const models = this.store.cluster.models
    nodes.forEach((n, ri) => {
      const y0 = PAD_T + ri * rowH + 6
      g.roundRect(ROOM_X, y0 - 2, ROOM_R - ROOM_X, rowH - 8, 6).fill({ color: p.panel, alpha: 0.55 })
      add(new Text({ text: n.name, style: new TextStyle({ fontFamily: NUM_FONT, fontSize: 20, fill: p.ink, fontWeight: '600' }) })).position.set(ROOM_X + 10, y0 + 2)
      const m = models[n.model]
      const lines = [n.model, m ? `显存 ${m.mem}G，算力 ×${m.speed}` : '', `${m?.mig ? '可切 MIG，' : ''}${n.inter === 'ib' ? 'IB 互联' : '以太网'}`]
      lines.forEach((ln, k) => {
        if (ln && 28 + k * 17 < rowH - 22) add(new Text({ text: ln, style: small })).position.set(ROOM_X + 10, y0 + 28 + k * 17)
      })
      n.gpus.forEach((gg, ci) => {
        const x = ROOM_X + LABEL_W + ci * (cellW + gap)
        this.cellRects.set(gg.id, { x, y: y0 + 4, w: cellW, h: cellH })
      })
      // NVLink 域托架
      const doms = new Map<string, number[]>()
      n.gpus.forEach((gg, ci) => gg.domain && doms.set(gg.domain, [...(doms.get(gg.domain) ?? []), ci]))
      for (const idxs of doms.values()) {
        const xa = ROOM_X + LABEL_W + Math.min(...idxs) * (cellW + gap)
        const xb = ROOM_X + LABEL_W + Math.max(...idxs) * (cellW + gap) + cellW
        const yb = y0 + 4 + cellH + 10
        g.moveTo(xa, yb - 4).lineTo(xa, yb).lineTo(xb, yb).lineTo(xb, yb - 4).stroke({ width: 1.5, color: p.rail })
      }
      if (!doms.size) {
        const xa = ROOM_X + LABEL_W
        const xb = xa + n.gpus.length * (cellW + gap) - gap
        const yb = y0 + 4 + cellH + 10
        for (let x = xa; x < xb; x += 8) g.moveTo(x, yb).lineTo(Math.min(x + 3, xb), yb).stroke({ width: 1.5, color: p.rail })
      }
    })
  }

  // ------------------------------------------------------------ 事件 → 动画
  private effect(e: Effect): void {
    const s = this.store
    const j = 'job' in e ? s.jobs.get(e.job) : undefined
    const now = this.time
    const c = j ? groupColor(this.pal, j.group) : this.pal.ink
    switch (e.kind) {
      case 'arrive': {
        const st = this.stationPt(e.group)
        this.tokenPos.set(e.job, { x: st.x, y: st.y })
        this.pulses.set(e.group, now)
        break
      }
      case 'start': {
        const from = this.tokenPos.get(e.job) ?? { x: LANE_HEAD, y: this.laneY(this.groupIndex(e.group)) }
        for (const gid of e.gpus) this.flights.push({ from, to: this.cellCenter(gid), color: c, job: j!, t0: now, dur: 750, red: false, fade: true })
        this.tokenPos.delete(e.job)
        break
      }
      case 'preempt':
        for (const gid of e.gpus) this.nodeFlash.set('gpu:' + gid, now)
        break
      case 'requeue': {
        const to = { x: LANE_X0 + 30, y: this.laneY(this.groupIndex(e.group)) }
        for (const gid of e.gpus) this.flights.push({ from: this.cellCenter(gid), to, color: c, job: j!, t0: now, dur: 900, red: true, fade: false })
        this.tokenPos.set(e.job, to)
        break
      }
      case 'finish': {
        const st = this.stationPt(e.group)
        for (const gid of e.gpus) {
          const cc = this.cellCenter(gid)
          for (let k = 0; k < (this.compact ? 3 : 6); k++)
            this.particles.push({ x: cc.x, y: cc.y, vx: (Math.random() - 0.5) * 3, vy: (Math.random() - 0.5) * 3, life: 1, color: e.ok ? c : this.pal.critical, tx: st.x, ty: st.y })
        }
        break
      }
      case 'node':
        this.nodeFlash.set('node:' + e.node, now)
        break
    }
  }

  // ------------------------------------------------------------ 每帧
  private frame(dtMs: number): void {
    this.time += dtMs
    this.onFrame(dtMs)
    const sw = this.app.screen.width
    const sh = this.app.screen.height
    // 逻辑高度随容器宽高比变化（宽而矮的容器，如对决页，用更扁的布局，避免两侧大片留白）
    const targetH = Math.max(H_MIN, Math.min(H_MAX, (W * sh) / Math.max(1, sw)))
    if (Math.abs(targetH - this.H) > 16) {
      this.H = targetH
      this.buildStatic()
    }
    const scale = Math.min(sw / W, sh / this.H)
    this.root.scale.set(scale)
    this.root.position.set((sw - W * scale) / 2, (sh - this.H * scale) / 2)
    if (this.cellRects.size !== this.store.gpus.size) this.buildStatic()
    this.drawDynamic(dtMs)
  }

  private drawDynamic(dtMs: number): void {
    const p = this.pal
    const s = this.store
    const g = this.dyn
    const fx = this.fxG
    g.clear()
    fx.clear()
    const now = this.time
    const blink = 0.5 + 0.5 * Math.sin(now / 180)

    // ---- 车站配额条
    const status = s.groupStatus()
    status.forEach((gs, i) => {
      const y = this.laneY(i)
      const c = groupColor(p, gs.id)
      const x0 = ST_X + 34
      const bw = 170
      const scale = bw / Math.max(8, Math.max(...status.map((x) => Math.max(x.entitled, x.held))) * 1.1)
      g.rect(x0, y + 2, bw, 8).fill({ color: p.rail, alpha: 0.5 })
      const heldIn = Math.min(gs.held, gs.entitled)
      g.rect(x0, y + 2, heldIn * scale, 8).fill({ color: c })
      if (gs.held > gs.entitled) {
        const bx = x0 + gs.entitled * scale
        const bwid = (gs.held - gs.entitled) * scale
        g.rect(bx, y + 2, bwid, 8).fill({ color: c, alpha: 0.35 })
        g.rect(bx, y + 2, bwid, 8).stroke({ width: 1, color: c })
      }
      g.moveTo(x0 + gs.entitled * scale, y - 2).lineTo(x0 + gs.entitled * scale, y + 14).stroke({ width: 2, color: p.ink })
      const st = this.stationTexts[i]
      if (st) st.text = `占 ${gs.held.toFixed(1)} 卡，保底 ${gs.entitled.toFixed(1)}，满足 ${(gs.satNow * 100).toFixed(0)}%`
      const pt = this.pulses.get(gs.id)
      if (pt != null && now - pt < 600) {
        const k = (now - pt) / 600
        fx.circle(ST_X + 18, y, 9 + k * 7).stroke({ width: 2, color: c, alpha: 1 - k })
      }
    })

    // ---- 股道上的排队任务
    this.hitTokens = []
    const pend = s.pendingByGroup()
    const maxSlots = Math.floor((LANE_HEAD - LANE_X0) / SLOT)
    s.groups.forEach((grp, i) => {
      const list = pend.get(grp.id) ?? []
      const y = this.laneY(i)
      const lt = this.laneTexts[i]
      if (lt) lt.text = list.length > maxSlots ? `+${list.length - maxSlots}` : list.length ? String(list.length) : ''
      list.slice(0, maxSlots).forEach((j, k) => {
        const tx = LANE_HEAD - k * SLOT
        let pos = this.tokenPos.get(j.id)
        if (!pos) {
          pos = { x: tx, y }
          this.tokenPos.set(j.id, pos)
        }
        const a = 1 - Math.pow(0.001, dtMs / 1000)
        pos.x += (tx - pos.x) * a
        pos.y += (y - pos.y) * a
        this.drawToken(g, j, pos.x, pos.y, 1)
        this.hitTokens.push({ id: j.id, x: pos.x, y: pos.y, r: 10 })
      })
    })
    for (const id of this.tokenPos.keys()) {
      const j = s.jobs.get(id)
      if (!j || j.status !== 'pending') this.tokenPos.delete(id)
    }

    // ---- 机房
    const { nodes, cellH } = this.rowGeom()
    for (const n of nodes) {
      const nf = this.nodeFlash.get('node:' + n.name)
      for (const gg of n.gpus) {
        const gv = s.gpus.get(gg.id)
        const r = this.cellRects.get(gg.id)
        if (!gv || !r) continue
        this.drawCell(g, fx, gv, r, blink, now)
      }
      if (nf != null && now - nf < 1500) {
        const r0 = this.cellRects.get(n.gpus[0].id)!
        const r1 = this.cellRects.get(n.gpus[n.gpus.length - 1].id)!
        fx.rect(r0.x - 4, r0.y - 4, r1.x + r1.w - r0.x + 8, cellH + 8).stroke({ width: 3, color: p.critical, alpha: 1 - (now - nf) / 1500 })
      }
    }
    // 多卡连接带（同节点直线，跨节点弧线）
    for (const j of s.jobs.values()) {
      if (j.gpus.length < 2) continue
      const c = groupColor(p, j.group)
      const pts = j.gpus.map((id) => this.cellRects.get(id)).filter(Boolean) as { x: number; y: number; w: number; h: number }[]
      for (let k = 1; k < pts.length; k++) {
        const a = pts[k - 1]
        const b = pts[k]
        if (Math.abs(a.y - b.y) < 1) {
          g.moveTo(a.x + a.w / 2, a.y + a.h + 4).lineTo(b.x + b.w / 2, b.y + b.h + 4).stroke({ width: 3, color: c })
        } else {
          const ax = a.x + a.w / 2
          const bx = b.x + b.w / 2
          g.moveTo(ax, a.y + a.h / 2).bezierCurveTo(ax + 60, a.y + a.h / 2, bx + 60, b.y + b.h / 2, bx, b.y + b.h / 2).stroke({ width: 2, color: c, alpha: 0.8 })
        }
      }
    }

    // ---- 飞行中的任务
    this.flights = this.flights.filter((f) => now - f.t0 < f.dur)
    for (const f of this.flights) {
      const k = Math.min(1, (now - f.t0) / f.dur)
      const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2
      const cp1 = { x: f.from.x + 120, y: f.from.y }
      const cp2 = { x: f.to.x - 120, y: f.to.y }
      const x = bez(f.from.x, cp1.x, cp2.x, f.to.x, e)
      const y = bez(f.from.y, cp1.y, cp2.y, f.to.y, e)
      if (f.red) fx.circle(x, y, 11).fill({ color: p.critical, alpha: 0.35 })
      this.drawToken(fx, f.job, x, y, f.fade ? 1 - k * 0.6 : 1)
    }

    // ---- 完成粒子
    this.particles = this.particles.filter((q) => q.life > 0)
    for (const q of this.particles) {
      q.vx += (q.tx - q.x) * 0.0009 * dtMs
      q.vy += (q.ty - q.y) * 0.0009 * dtMs
      q.vx *= 0.9
      q.vy *= 0.9
      q.x += q.vx * dtMs * 0.06
      q.y += q.vy * dtMs * 0.06
      q.life -= dtMs / 1400
      fx.circle(q.x, q.y, 2.5).fill({ color: q.color, alpha: Math.max(0, q.life) })
    }
  }

  private drawCell(g: Graphics, fx: Graphics, gv: GpuView, r: { x: number; y: number; w: number; h: number }, blink: number, now: number): void {
    const p = this.pal
    const s = this.store
    g.roundRect(r.x, r.y, r.w, r.h, 4).fill({ color: p.bg }).stroke({ width: 1, color: p.rail })
    if (!gv.healthy) {
      g.roundRect(r.x, r.y, r.w, r.h, 4).fill({ color: p.critical, alpha: 0.18 })
      g.moveTo(r.x + 8, r.y + 8).lineTo(r.x + r.w - 8, r.y + r.h - 8).moveTo(r.x + r.w - 8, r.y + 8).lineTo(r.x + 8, r.y + r.h - 8).stroke({ width: 2, color: p.critical, alpha: 0.8 })
      return
    }
    const total = gv.allocs.reduce((a, b) => a + (b.mode === 'exclusive' ? 1 : b.share), 0)
    const norm = Math.max(1, total)
    let x = r.x + 2
    const iw = r.w - 4
    const ih = r.h - 10
    for (const a of gv.allocs) {
      const j = s.jobs.get(a.job)
      const frac = (a.mode === 'exclusive' ? 1 : a.share) / norm
      const w = iw * frac - (gv.allocs.length > 1 ? 2 : 0)
      const c = groupColor(p, a.group)
      const st = j?.status ?? 'running'
      const borrowed = j ? !j.guaranteed : false
      const alpha = st === 'starting' ? 0.45 : borrowed ? 0.5 : 0.92
      g.rect(x, r.y + 2, w, ih).fill({ color: c, alpha })
      if (borrowed) g.rect(x + 1, r.y + 3, w - 2, ih - 2).stroke({ width: 2, color: c })
      if (st === 'starting') {
        for (let k = -ih; k < w; k += 9) {
          const xa = x + Math.max(0, k)
          const ya = r.y + 2 + Math.max(0, -k)
          const len = Math.min(w - Math.max(0, k), ih - Math.max(0, -k))
          g.moveTo(xa, ya + len).lineTo(xa + len, ya).stroke({ width: 1.5, color: p.bg, alpha: 0.5 })
        }
      }
      if (st === 'ckpt') fx.rect(x, r.y + 2, w, 4).fill({ color: 0xffffff, alpha: 0.4 + 0.6 * blink })
      if (st === 'preempting') fx.rect(x, r.y + 2, w, ih).stroke({ width: 3, color: p.critical, alpha: 0.4 + 0.6 * blink })
      if (j && this.selected === j.id) fx.rect(x - 1, r.y + 1, w + 2, ih + 2).stroke({ width: 2.5, color: p.ink })
      if (a.mode !== 'exclusive' && w > 18) g.rect(x + w - 6, r.y + 4, 4, 4).fill({ color: p.bg, alpha: 0.8 })
      x += w + 2
    }
    // 显存条
    const model = this.store.cluster.models[gv.model]
    const used = gv.allocs.reduce((acc, a) => acc + (s.jobs.get(a.job)?.mem ?? 0), 0)
    if (model) {
      g.rect(r.x + 2, r.y + r.h - 6, r.w - 4, 3).fill({ color: p.rail, alpha: 0.6 })
      g.rect(r.x + 2, r.y + r.h - 6, (r.w - 4) * Math.min(1, used / model.mem), 3).fill({ color: p.ink2 })
    }
    if (gv.reservedFor != null) {
      const k = 8
      const c = p.warning
      fx.moveTo(r.x, r.y + k).lineTo(r.x, r.y).lineTo(r.x + k, r.y).stroke({ width: 2.5, color: c })
      fx.moveTo(r.x + r.w - k, r.y).lineTo(r.x + r.w, r.y).lineTo(r.x + r.w, r.y + k).stroke({ width: 2.5, color: c })
      fx.moveTo(r.x, r.y + r.h - k).lineTo(r.x, r.y + r.h).lineTo(r.x + k, r.y + r.h).stroke({ width: 2.5, color: c })
      fx.moveTo(r.x + r.w - k, r.y + r.h).lineTo(r.x + r.w, r.y + r.h).lineTo(r.x + r.w, r.y + r.h - k).stroke({ width: 2.5, color: c })
    }
    const pf = this.nodeFlash.get('gpu:' + gv.id)
    if (pf != null && now - pf < 900) fx.roundRect(r.x - 2, r.y - 2, r.w + 4, r.h + 4, 5).stroke({ width: 3, color: p.critical, alpha: 1 - (now - pf) / 900 })
  }

  private drawToken(g: Graphics, j: JobView, x: number, y: number, alpha: number): void {
    const p = this.pal
    const c = groupColor(p, j.group)
    const r = 4.5 + Math.log2(j.gpuCount + 1) * 1.6
    const wait = Math.max(0, this.store.t - j.queueSince)
    // 等待越久外圈越亮（老化 / 饿死的直观提示）
    if (j.status === 'pending' && wait > 1800) {
      const heat = Math.min(1, wait / (8 * 3600))
      g.circle(x, y, r + 4 + heat * 4).fill({ color: c, alpha: 0.12 + heat * 0.25 })
    }
    switch (j.type) {
      case 'debug':
        g.circle(x, y, r).fill({ color: c, alpha })
        break
      case 'inference':
        g.poly([x, y - r - 1, x + r + 1, y, x, y + r + 1, x - r - 1, y]).fill({ color: c, alpha })
        break
      case 'train_dist':
        g.regularPoly(x, y, r + 1.5, 6).fill({ color: c, alpha })
        break
      case 'ddl': {
        g.star(x, y, 5, r + 2.5, r * 0.55).fill({ color: c, alpha })
        if (j.deadline != null && j.status === 'pending') {
          const left = Math.max(0, Math.min(1, (j.deadline - this.store.t) / Math.max(1, j.deadline - j.submit)))
          g.moveTo(x, y - r - 6) // arc 会接着上一段路径画，先把画笔移到圆弧起点
          g.arc(x, y, r + 6, -Math.PI / 2, -Math.PI / 2 + left * Math.PI * 2).stroke({ width: 2, color: left < 0.25 ? p.critical : p.ink2, alpha })
        }
        break
      }
      default:
        g.roundRect(x - r, y - r, 2 * r, 2 * r, 2).fill({ color: c, alpha })
    }
    if (this.selected === j.id) g.circle(x, y, r + 7).stroke({ width: 2, color: p.ink })
  }

  // ------------------------------------------------------------ 交互
  private toLocal(gx: number, gy: number): Pt {
    const sc = this.root.scale.x
    return { x: (gx - this.root.position.x) / sc, y: (gy - this.root.position.y) / sc }
  }

  private pick(gx: number, gy: number): HoverInfo | null {
    const { x, y } = this.toLocal(gx, gy)
    for (const t of this.hitTokens) if ((t.x - x) ** 2 + (t.y - y) ** 2 <= t.r * t.r) return { kind: 'job', jobId: t.id, x: gx, y: gy }
    for (const [id, r] of this.cellRects)
      if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) {
        const gv = this.store.gpus.get(id)
        let jobId: number | undefined
        if (gv && gv.allocs.length) {
          const idx = Math.min(gv.allocs.length - 1, Math.floor(((x - r.x) / r.w) * gv.allocs.length))
          jobId = gv.allocs[idx].job
        }
        return { kind: 'gpu', gpuId: id, jobId, x: gx, y: gy }
      }
    return null
  }

  private hover(gx: number, gy: number): void {
    this.onHover(this.pick(gx, gy))
  }

  private tap(gx: number, gy: number): void {
    const h = this.pick(gx, gy)
    this.selected = h?.jobId ?? null
    this.onSelect(this.selected, h?.gpuId)
  }
}

function bez(a: number, b: number, c: number, d: number, t: number): number {
  const u = 1 - t
  return u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * d
}
