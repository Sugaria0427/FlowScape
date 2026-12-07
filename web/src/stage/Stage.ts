/**
 * 主舞台（PixiJS）：铁路信号楼隐喻
 *   左：课题组"车站"（轨道式配额计：已占 / 借入斜纹 / 保底刻度）
 *   中：每组一条双轨"股道"，排队任务像列车一样停靠，队头在右侧信号机处；
 *       信号机：暗 = 空队，白 = 有排队，红 = 队头已等超过 2 小时（饥饿告警）
 *   咽喉：各股道汇入一条干线，再分叉到机房各节点行
 *   右：机房，每台服务器一排卡槽；按占用它的课题组着色，MIG/MPS 切分，NVLink 域用托架标出
 * 动画：开工时任务沿真实轨道驶入卡位，身后亮起一段渐隐的"进路白光带"；被抢占闪红退回股道；
 *       完成化作粒子回到车站。选中任务时，它的整条进路常亮。
 */
import { Application, Container, Graphics, Text, TextStyle } from 'pixi.js'

import type { ClusterStore, Effect, GpuView, JobView } from '../store'
import { groupColor, type Palette } from '../theme'

const W = 1600
const H_MAX = 800
const H_MIN = 540
const PAD_B = 10
const ST_X = 22
const GAUGE_X = 58
const GAUGE_W = 172
const LANE_X0 = 262
const LANE_HEAD = 700
const SIGNAL_X = LANE_HEAD + 26
const SLOT = 24
const TRUNK_X = 816
const TRUNK_W = 26
const ROOM_X = 930
const ROOM_R = 1588
const LABEL_W = 104
const STARVE_S = 2 * 3600

type Pt = { x: number; y: number }
type Rect = { x: number; y: number; w: number; h: number }

interface Flight {
  pts: Pt[]
  cum: number[]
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
  kind: 'job' | 'gpu' | 'node' | 'group'
  jobId?: number
  gpuId?: string
  node?: string
  group?: string
  x: number
  y: number
}

const FONT = '"Source Han Sans SC", "Source Han Sans CN", "思源黑体 CN", "Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", sans-serif'
const NUM_FONT = '"Barlow Condensed", ' + FONT
const reduceMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

export class Stage {
  app = new Application()
  private root = new Container()
  private staticG = new Graphics()
  private routeG = new Graphics()
  private dyn = new Graphics()
  private fxG = new Graphics()
  private texts = new Container()
  private countTexts: Text[] = []
  private numTexts: Text[] = []
  private satTexts: Text[] = []
  private ready = false
  private flights: Flight[] = []
  private particles: Particle[] = []
  private pulses = new Map<string, number>()
  private nodeFlash = new Map<string, number>()
  private tokenPos = new Map<number, Pt>()
  private hitTokens: { id: number; x: number; y: number; r: number }[] = []
  private cellRects = new Map<string, Rect>()
  private nodeRows = new Map<string, { idx: number; y: number; label: Rect }>()
  private stationRects: { id: string; r: Rect }[] = []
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
    // 先等窄体数字字体就绪，否则 Pixi 会用回退字体把文字栅格化
    try {
      await Promise.race([
        Promise.all([document.fonts.load('600 20px "Barlow Condensed"'), document.fonts.load('700 20px "Barlow Condensed"')]),
        new Promise((r) => setTimeout(r, 1500)),
      ])
    } catch {
      /* 字体加载失败时用回退字体，不影响功能 */
    }
    this.el.appendChild(this.app.canvas)
    this.root.addChild(this.staticG, this.routeG, this.dyn, this.fxG, this.texts)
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
  private get padT() {
    return this.compact ? 14 : 36
  }
  private get nGroups() {
    return this.store.groups.length
  }
  private laneH() {
    return (this.H - this.padT - PAD_B) / this.nGroups
  }
  private laneY(i: number) {
    return this.padT + (i + 0.5) * this.laneH()
  }
  private get midY() {
    return this.padT + (this.H - this.padT - PAD_B) / 2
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
    const rowH = Math.min(132, (this.H - this.padT - PAD_B) / Math.max(nodes.length, 1))
    const gap = 6
    const cellW = (ROOM_R - ROOM_X - LABEL_W - (maxG - 1) * gap) / maxG
    const cellH = Math.max(24, rowH - 30)
    const top = this.padT + (this.H - this.padT - PAD_B - rowH * nodes.length) / 2
    return { nodes, rowH, gap, cellW, cellH, top }
  }
  private stationPt(gid: string): Pt {
    return { x: ST_X + 14, y: this.laneY(this.groupIndex(gid)) }
  }
  private cellCenter(gid: string): Pt {
    const r = this.cellRects.get(gid)
    return r ? { x: r.x + r.w / 2, y: r.y + r.h / 2 } : { x: ROOM_X, y: this.midY }
  }

  // ------------------------------------------------------------ 轨道路径（飞行动画与进路白光带共用）
  private laneCurve(i: number): Pt[] {
    const y = this.laneY(i)
    return bezPts({ x: SIGNAL_X, y }, { x: SIGNAL_X + 60, y }, { x: TRUNK_X - 50, y: this.midY }, { x: TRUNK_X, y: this.midY }, 22)
  }
  private branchCurve(node: string): Pt[] {
    const row = this.nodeRows.get(node)
    const ry = row?.y ?? this.midY
    const x0 = TRUNK_X + TRUNK_W
    return bezPts({ x: x0, y: this.midY }, { x: x0 + 40, y: this.midY }, { x: ROOM_X - 44, y: ry }, { x: ROOM_X - 6, y: ry }, 18)
  }
  /** 从股道上的位置经信号机、咽喉、干线、分叉驶到某张卡 */
  private routeTo(from: Pt, lane: number, gpu: string): Pt[] {
    const node = this.store.gpus.get(gpu)?.node ?? ''
    const c = this.cellCenter(gpu)
    const ry = this.nodeRows.get(node)?.y ?? c.y
    return [from, ...this.laneCurve(lane), ...this.branchCurve(node), { x: ROOM_X + LABEL_W - 8, y: ry }, c]
  }

  // ------------------------------------------------------------ 静态层：股道、咽喉、机柜、文字
  private buildStatic(): void {
    const p = this.pal
    const g = this.staticG
    g.clear()
    this.texts.removeChildren().forEach((c) => c.destroy())
    this.countTexts = []
    this.numTexts = []
    this.satTexts = []
    this.cellRects.clear()
    this.nodeRows.clear()
    this.stationRects = []
    const cm = this.compact
    const small = new TextStyle({ fontFamily: FONT, fontSize: 12, fill: p.ink2 })
    const region = new TextStyle({ fontFamily: FONT, fontSize: 12, fill: p.muted })
    const add = (t: Text) => {
      this.texts.addChild(t)
      return t
    }
    if (!cm) {
      add(new Text({ text: '课题组', style: region })).position.set(ST_X, 10)
      add(new Text({ text: '排队股道', style: region })).position.set(LANE_X0, 10)
      const head = add(new Text({ text: '队头', style: region }))
      head.anchor.set(0.5, 0)
      head.position.set(SIGNAL_X, 10)
      add(new Text({ text: '机房', style: region })).position.set(ROOM_X, 10)
    }

    // 机房几何先算出来（咽喉分叉要用节点行的位置）
    const { nodes, rowH, gap, cellW, cellH, top } = this.rowGeom()
    nodes.forEach((n, ri) => {
      const y0 = top + ri * rowH
      this.nodeRows.set(n.name, { idx: ri, y: y0 + 4 + cellH / 2, label: { x: ROOM_X, y: y0, w: LABEL_W, h: rowH - 8 } })
      n.gpus.forEach((gg, ci) => this.cellRects.set(gg.id, { x: ROOM_X + LABEL_W + ci * (cellW + gap), y: y0 + 4, w: cellW, h: cellH }))
    })

    // 股道：双轨 + 枕木 + 信号机柱
    this.store.groups.forEach((grp, i) => {
      const y = this.laneY(i)
      const c = groupColor(p, grp.id)
      for (let x = LANE_X0; x <= LANE_HEAD; x += SLOT) g.rect(x - 1, y - 7, 2, 14).fill({ color: p.rail2 })
      g.moveTo(LANE_X0 - 8, y - 3.5).lineTo(SIGNAL_X, y - 3.5).stroke({ width: 1, color: p.rail })
      g.moveTo(LANE_X0 - 8, y + 3.5).lineTo(SIGNAL_X, y + 3.5).stroke({ width: 1, color: p.rail })
      // 信号机：柱 + 灯座（灯本身每帧画）
      g.moveTo(SIGNAL_X, y - 7).lineTo(SIGNAL_X, y - 19).stroke({ width: 2, color: p.rail })
      g.circle(SIGNAL_X, y - 23, 6.5).fill({ color: p.panel2 }).stroke({ width: 1, color: p.rail })
      // 咽喉：股道汇入干线
      const pts = this.laneCurve(i)
      polyline(g, pts).stroke({ width: 1.5, color: p.rail })
      // 车站：组色环 + 组名
      g.circle(ST_X + 14, y, cm ? 7 : 9).stroke({ width: 3, color: c })
      const name = add(new Text({ text: grp.name, style: new TextStyle({ fontFamily: FONT, fontSize: cm ? 13 : 15, fill: p.ink, fontWeight: '700' }) }))
      name.position.set(GAUGE_X, y - (cm ? 20 : 24))
      const num = add(new Text({ text: '', style: new TextStyle({ fontFamily: NUM_FONT, fontSize: cm ? 14 : 16, fill: p.ink2, fontWeight: '600' }) }))
      num.anchor.set(1, 0)
      num.position.set(GAUGE_X + GAUGE_W, y - (cm ? 19 : 22))
      this.numTexts.push(num)
      const sat = add(new Text({ text: '', style: new TextStyle({ fontFamily: FONT, fontSize: 12, fill: p.ink2 }) }))
      sat.position.set(GAUGE_X, y + 8)
      this.satTexts.push(sat)
      const cnt = add(new Text({ text: '', style: new TextStyle({ fontFamily: NUM_FONT, fontSize: cm ? 14 : 16, fill: p.ink, fontWeight: '600' }) }))
      cnt.position.set(SIGNAL_X + 11, y - 32)
      this.countTexts.push(cnt)
      this.stationRects.push({ id: grp.id, r: { x: ST_X, y: y - 26, w: GAUGE_X + GAUGE_W - ST_X, h: 44 } })
    })
    // 干线
    g.moveTo(TRUNK_X, this.midY).lineTo(TRUNK_X + TRUNK_W, this.midY).stroke({ width: 3, color: p.rail })

    // 机柜
    const models = this.store.cluster.models
    nodes.forEach((n, ri) => {
      const y0 = top + ri * rowH
      polyline(g, this.branchCurve(n.name)).stroke({ width: 1.5, color: p.rail })
      g.roundRect(ROOM_X, y0, ROOM_R - ROOM_X, rowH - 8, 6).fill({ color: p.bg2 })
      g.rect(ROOM_X, y0, 3, rowH - 8).fill({ color: p.rail })
      add(new Text({ text: n.name, style: new TextStyle({ fontFamily: NUM_FONT, fontSize: cm ? 17 : 21, fill: p.ink, fontWeight: '700' }) })).position.set(ROOM_X + 14, y0 + 4)
      const m = models[n.model]
      if (rowH > 50) add(new Text({ text: m ? `${n.model}` : n.model, style: small })).position.set(ROOM_X + 14, y0 + (cm ? 24 : 30))
      // NVLink 域托架（实线）；没有 NVLink 的节点用虚线表示走 PCIe
      const doms = new Map<string, number[]>()
      n.gpus.forEach((gg, ci) => gg.domain && doms.set(gg.domain, [...(doms.get(gg.domain) ?? []), ci]))
      const yb = y0 + 4 + cellH + 9
      const xa0 = ROOM_X + LABEL_W
      for (const idxs of doms.values()) {
        const xa = xa0 + Math.min(...idxs) * (cellW + gap)
        const xb = xa0 + Math.max(...idxs) * (cellW + gap) + cellW
        g.moveTo(xa, yb - 3).lineTo(xa, yb).lineTo(xb, yb).lineTo(xb, yb - 3).stroke({ width: 1.5, color: p.rail })
      }
      if (!doms.size) {
        const xb = xa0 + n.gpus.length * (cellW + gap) - gap
        for (let x = xa0; x < xb; x += 8) g.moveTo(x, yb).lineTo(Math.min(x + 3, xb), yb).stroke({ width: 1.5, color: p.rail })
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
        const lane = this.groupIndex(e.group)
        const from = this.tokenPos.get(e.job) ?? { x: LANE_HEAD, y: this.laneY(lane) }
        const dur = this.compact ? 700 : 950
        e.gpus.forEach((gid, k) => this.flights.push(mkFlight(this.routeTo(from, lane, gid), c, j!, now + k * 40, dur, false, true)))
        this.tokenPos.delete(e.job)
        break
      }
      case 'preempt':
        for (const gid of e.gpus) this.nodeFlash.set('gpu:' + gid, now)
        break
      case 'requeue': {
        const lane = this.groupIndex(e.group)
        const to = { x: LANE_X0 + 30, y: this.laneY(lane) }
        for (const gid of e.gpus) this.flights.push(mkFlight(this.routeTo(to, lane, gid).reverse(), c, j!, now, 1000, true, false))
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
    const rg = this.routeG
    g.clear()
    fx.clear()
    rg.clear()
    const now = this.time
    const blink = 0.5 + 0.5 * Math.sin(now / 180)
    const sel = this.selected != null ? s.jobs.get(this.selected) : undefined

    // ---- 选中任务的进路（常亮白光带）
    if (sel) this.drawSelectedRoute(rg, sel)

    // ---- 车站：轨道式配额计
    const status = s.groupStatus()
    const maxQ = Math.max(8, ...status.map((x) => Math.max(x.entitled, x.held))) * 1.08
    const k = GAUGE_W / maxQ
    status.forEach((gs, i) => {
      const y = this.laneY(i)
      const c = groupColor(p, gs.id)
      const gy = y + (this.compact ? -2 : 0)
      g.roundRect(GAUGE_X, gy, GAUGE_W, 6, 3).fill({ color: p.rail2 })
      const heldIn = Math.min(gs.held, gs.entitled)
      if (heldIn > 0) g.roundRect(GAUGE_X, gy, Math.max(3, heldIn * k), 6, 3).fill({ color: c })
      if (gs.held > gs.entitled + 1e-6) {
        const bx = GAUGE_X + gs.entitled * k
        const bw = (gs.held - gs.entitled) * k
        g.rect(bx, gy, bw, 6).fill({ color: c, alpha: 0.25 })
        for (let x = bx; x < bx + bw; x += 4) g.moveTo(x, gy + 6).lineTo(Math.min(x + 6, bx + bw), gy).stroke({ width: 1.2, color: c })
      }
      const ex = GAUGE_X + gs.entitled * k
      g.rect(ex - 1, gy - 4, 2, 14).fill({ color: p.ink })
      const nt = this.numTexts[i]
      if (nt) nt.text = `${fmt1(gs.held)} / ${fmt1(gs.entitled)}`
      const st = this.satTexts[i]
      if (st) {
        const low = gs.satNow < 0.995
        st.text = low ? `保底只拿到 ${(gs.satNow * 100).toFixed(0)}%` : gs.held > gs.entitled + 1e-6 ? `借入 ${fmt1(gs.held - gs.entitled)} 卡` : ''
        st.style.fill = low && gs.satNow < 0.5 ? p.critical : p.ink2
      }
      const pt = this.pulses.get(gs.id)
      if (pt != null && now - pt < 600) {
        const kk = (now - pt) / 600
        fx.circle(ST_X + 14, y, 9 + kk * 8).stroke({ width: 2, color: c, alpha: 1 - kk })
      }
      if (sel?.group === gs.id) g.circle(ST_X + 14, y, 14).stroke({ width: 2, color: p.route })
    })

    // ---- 股道上的排队任务 + 信号机
    this.hitTokens = []
    const pend = s.pendingByGroup()
    const maxSlots = Math.floor((LANE_HEAD - LANE_X0) / SLOT)
    s.groups.forEach((grp, i) => {
      const list = pend.get(grp.id) ?? []
      const y = this.laneY(i)
      const ct = this.countTexts[i]
      if (ct) ct.text = list.length ? String(list.length) : ''
      const headWait = list.length ? s.t - list[0].queueSince : 0
      const lamp = !list.length ? p.rail : headWait > STARVE_S ? p.critical : p.route
      g.circle(SIGNAL_X, y - 23, 4).fill({ color: lamp, alpha: list.length && headWait > STARVE_S ? 0.55 + 0.45 * blink : 1 })
      if (list.length > maxSlots) {
        const more = list.length - maxSlots
        g.moveTo(LANE_X0 - 6, y).lineTo(LANE_X0 + 2, y - 5).lineTo(LANE_X0 + 2, y + 5).closePath().fill({ color: p.ink2 })
        if (ct) ct.text = `${list.length}（${more} 个在站外）`
      }
      list.slice(0, maxSlots).forEach((j, kk) => {
        const tx = LANE_HEAD - kk * SLOT
        let pos = this.tokenPos.get(j.id)
        if (!pos) {
          pos = { x: tx, y }
          this.tokenPos.set(j.id, pos)
        }
        const a = 1 - Math.pow(0.001, dtMs / 1000)
        pos.x += (tx - pos.x) * a
        pos.y += (y - pos.y) * a
        this.drawToken(g, j, pos.x, pos.y, 1)
        this.hitTokens.push({ id: j.id, x: pos.x, y: pos.y, r: 11 })
      })
    })
    for (const id of this.tokenPos.keys()) {
      const j = s.jobs.get(id)
      if (!j || j.status !== 'pending') this.tokenPos.delete(id)
    }

    // ---- 机房
    const { nodes, cellH, rowH, top } = this.rowGeom()
    nodes.forEach((n, ri) => {
      const down = n.gpus.every((gg) => s.gpus.get(gg.id)?.healthy === false)
      for (const gg of n.gpus) {
        const gv = s.gpus.get(gg.id)
        const r = this.cellRects.get(gg.id)
        if (gv && r) this.drawCell(g, fx, gv, r, blink, now)
      }
      if (down) {
        const y0 = top + ri * rowH
        g.roundRect(ROOM_X, y0, ROOM_R - ROOM_X, rowH - 8, 6).fill({ color: p.bg, alpha: 0.55 })
        g.rect(ROOM_X, y0, 3, rowH - 8).fill({ color: p.critical })
      }
      const nf = this.nodeFlash.get('node:' + n.name)
      if (nf != null && now - nf < 1500) {
        const r0 = this.cellRects.get(n.gpus[0].id)!
        const r1 = this.cellRects.get(n.gpus[n.gpus.length - 1].id)!
        fx.roundRect(r0.x - 4, r0.y - 4, r1.x + r1.w - r0.x + 8, cellH + 8, 5).stroke({ width: 3, color: p.critical, alpha: 1 - (now - nf) / 1500 })
      }
    })
    // 多卡连接带（同节点直线，跨节点弧线）
    for (const j of s.activeJobs()) {
      if (j.gpus.length < 2) continue
      const c = groupColor(p, j.group)
      const pts = j.gpus.map((id) => this.cellRects.get(id)).filter(Boolean) as Rect[]
      for (let kk = 1; kk < pts.length; kk++) {
        const a = pts[kk - 1]
        const b = pts[kk]
        if (Math.abs(a.y - b.y) < 1) {
          g.moveTo(a.x + a.w / 2, a.y + a.h + 4).lineTo(b.x + b.w / 2, b.y + b.h + 4).stroke({ width: 3, color: c })
        } else {
          const ax = a.x + a.w
          const bx = b.x + b.w
          g.moveTo(ax, a.y + a.h / 2).bezierCurveTo(ax + 50, a.y + a.h / 2, bx + 50, b.y + b.h / 2, bx, b.y + b.h / 2).stroke({ width: 2, color: c, alpha: 0.85 })
        }
      }
    }

    // ---- 飞行中的任务：沿真实轨道行驶，身后亮起渐隐的进路白光带
    // 白光带只给最近开工的两个任务画：倍速高时同时有几十趟，全画出来就乱了
    const calm = reduceMotion() || this.compact
    this.flights = this.flights.filter((f) => now - f.t0 < f.dur + 500)
    const lit = new Set(this.flights.filter((f) => !f.red).slice(-2))
    for (const f of this.flights) {
      const raw = (now - f.t0) / f.dur
      if (raw < 0) continue
      const kk = Math.min(1, raw)
      const e = kk < 0.5 ? 2 * kk * kk : 1 - Math.pow(-2 * kk + 2, 2) / 2
      const pos = along(f, e)
      if (!calm && lit.has(f)) {
        const fade = raw <= 1 ? 0.85 : 0.85 * (1 - (now - f.t0 - f.dur) / 500)
        if (fade > 0) partial(rg, f, raw <= 1 ? e : 1).stroke({ width: 3, color: p.route, alpha: fade, cap: 'round', join: 'round' })
      }
      if (raw > 1) continue
      if (f.red) fx.circle(pos.x, pos.y, 12).fill({ color: p.critical, alpha: 0.35 })
      this.drawToken(fx, f.job, pos.x, pos.y, f.fade ? 1 - kk * 0.5 : 1)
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

  /** 选中任务：排队中的从它在股道的位置亮到干线；在卡上的从车站一路亮到它占的每张卡 */
  private drawSelectedRoute(rg: Graphics, j: JobView): void {
    const p = this.pal
    const lane = this.groupIndex(j.group)
    const y = this.laneY(lane)
    const style = { width: 3, color: p.route, alpha: 0.9, cap: 'round' as const, join: 'round' as const }
    if (j.status === 'pending') {
      const pos = this.tokenPos.get(j.id) ?? { x: LANE_HEAD, y }
      polyline(rg, [pos, ...this.laneCurve(lane)]).stroke(style)
      return
    }
    if (!j.gpus.length) return
    const start = { x: LANE_X0, y }
    polyline(rg, [start, ...this.laneCurve(lane)]).stroke(style)
    rg.moveTo(TRUNK_X, this.midY).lineTo(TRUNK_X + TRUNK_W, this.midY).stroke(style)
    const seen = new Set<string>()
    for (const gid of j.gpus) {
      const node = this.store.gpus.get(gid)?.node
      if (!node || seen.has(node)) continue
      seen.add(node)
      polyline(rg, this.branchCurve(node)).stroke(style)
    }
  }

  private drawCell(g: Graphics, fx: Graphics, gv: GpuView, r: Rect, blink: number, now: number): void {
    const p = this.pal
    const s = this.store
    if (!gv.healthy) {
      g.roundRect(r.x, r.y, r.w, r.h, 3).fill({ color: p.critical, alpha: 0.12 }).stroke({ width: 1, color: p.critical, alpha: 0.6 })
      g.moveTo(r.x + 8, r.y + r.h - 8).lineTo(r.x + r.w - 8, r.y + 8).stroke({ width: 2, color: p.critical, alpha: 0.8 })
      return
    }
    const ih = r.h - 7
    g.roundRect(r.x, r.y, r.w, ih, 3).fill({ color: p.bg }).stroke({ width: 1, color: p.rail })
    const total = gv.allocs.reduce((a, b) => a + (b.mode === 'exclusive' ? 1 : b.share), 0)
    const norm = Math.max(1, total)
    let x = r.x
    const n = gv.allocs.length
    for (const a of gv.allocs) {
      const j = s.jobs.get(a.job)
      const frac = (a.mode === 'exclusive' ? 1 : a.share) / norm
      const w = r.w * frac - (n > 1 ? 2 : 0)
      const c = groupColor(p, a.group)
      const st = j?.status ?? 'running'
      const borrowed = j ? !j.guaranteed : false
      if (borrowed) {
        g.roundRect(x, r.y, w, ih, 3).fill({ color: c, alpha: 0.42 })
        g.roundRect(x + 1, r.y + 1, w - 2, ih - 2, 2.5).stroke({ width: 2, color: c })
      } else {
        g.roundRect(x, r.y, w, ih, 3).fill({ color: c, alpha: st === 'starting' ? 0.5 : 1 })
      }
      if (st === 'starting') {
        for (let kk = -ih; kk < w; kk += 8) {
          const xa = x + Math.max(0, kk)
          const ya = r.y + Math.max(0, -kk)
          const len = Math.min(w - Math.max(0, kk), ih - Math.max(0, -kk))
          if (len > 0) g.moveTo(xa, ya + len).lineTo(xa + len, ya).stroke({ width: 1.5, color: p.bg, alpha: 0.55 })
        }
      }
      if (st === 'ckpt') fx.roundRect(x + 2, r.y + 2, w - 4, 4, 2).fill({ color: p.route, alpha: 0.35 + 0.65 * blink })
      if (st === 'preempting') fx.roundRect(x, r.y, w, ih, 3).stroke({ width: 3, color: p.critical, alpha: 0.4 + 0.6 * blink })
      if (j && this.selected === j.id) fx.roundRect(x - 2, r.y - 2, w + 4, ih + 4, 4).stroke({ width: 2.5, color: p.route })
      if (a.mode !== 'exclusive' && w > 18) g.circle(x + w - 6, r.y + 6, 2).fill({ color: p.bg, alpha: 0.85 })
      x += w + 2
    }
    // 显存条
    const model = this.store.cluster.models[gv.model]
    const used = gv.allocs.reduce((acc, a) => acc + (s.jobs.get(a.job)?.mem ?? 0), 0)
    if (model) {
      g.roundRect(r.x, r.y + r.h - 4, r.w, 3, 1.5).fill({ color: p.rail2 })
      if (used > 0) g.roundRect(r.x, r.y + r.h - 4, r.w * Math.min(1, used / model.mem), 3, 1.5).fill({ color: p.ink2 })
    }
    if (gv.reservedFor != null) {
      const kk = 8
      const c = p.warning
      const b = r.y + ih
      fx.moveTo(r.x, r.y + kk).lineTo(r.x, r.y).lineTo(r.x + kk, r.y).stroke({ width: 2.5, color: c })
      fx.moveTo(r.x + r.w - kk, r.y).lineTo(r.x + r.w, r.y).lineTo(r.x + r.w, r.y + kk).stroke({ width: 2.5, color: c })
      fx.moveTo(r.x, b - kk).lineTo(r.x, b).lineTo(r.x + kk, b).stroke({ width: 2.5, color: c })
      fx.moveTo(r.x + r.w - kk, b).lineTo(r.x + r.w, b).lineTo(r.x + r.w, b - kk).stroke({ width: 2.5, color: c })
    }
    const pf = this.nodeFlash.get('gpu:' + gv.id)
    if (pf != null && now - pf < 900) fx.roundRect(r.x - 3, r.y - 3, r.w + 6, ih + 6, 5).stroke({ width: 3, color: p.critical, alpha: 1 - (now - pf) / 900 })
  }

  private drawToken(g: Graphics, j: JobView, x: number, y: number, alpha: number): void {
    const p = this.pal
    const c = groupColor(p, j.group)
    const r = 4.5 + Math.log2(j.gpuCount + 1) * 1.6
    const wait = Math.max(0, this.store.t - j.queueSince)
    // 等待越久外晕越"热"（老化 / 饿死的直观提示）
    if (j.status === 'pending' && wait > 1800) {
      const heat = Math.min(1, wait / (8 * 3600))
      g.circle(x, y, r + 4 + heat * 5).fill({ color: c, alpha: 0.1 + heat * 0.28 })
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
    if (this.selected === j.id) g.circle(x, y, r + 7).stroke({ width: 2.5, color: p.route })
  }

  // ------------------------------------------------------------ 交互
  private toLocal(gx: number, gy: number): Pt {
    const sc = this.root.scale.x
    return { x: (gx - this.root.position.x) / sc, y: (gy - this.root.position.y) / sc }
  }

  private pick(gx: number, gy: number): HoverInfo | null {
    const { x, y } = this.toLocal(gx, gy)
    for (const t of this.hitTokens) if ((t.x - x) ** 2 + (t.y - y) ** 2 <= t.r * t.r) return { kind: 'job', jobId: t.id, x: gx, y: gy }
    const inR = (r: Rect) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h
    for (const [id, r] of this.cellRects)
      if (inR(r)) {
        const gv = this.store.gpus.get(id)
        let jobId: number | undefined
        if (gv && gv.allocs.length) {
          const idx = Math.min(gv.allocs.length - 1, Math.floor(((x - r.x) / r.w) * gv.allocs.length))
          jobId = gv.allocs[idx].job
        }
        return { kind: 'gpu', gpuId: id, jobId, x: gx, y: gy }
      }
    for (const [name, row] of this.nodeRows) if (inR(row.label)) return { kind: 'node', node: name, x: gx, y: gy }
    for (const st of this.stationRects) if (inR(st.r)) return { kind: 'group', group: st.id, x: gx, y: gy }
    return null
  }

  private hover(gx: number, gy: number): void {
    const h = this.pick(gx, gy)
    this.el.style.cursor = h?.jobId != null ? 'pointer' : ''
    this.onHover(h)
  }

  private tap(gx: number, gy: number): void {
    const h = this.pick(gx, gy)
    this.selected = h?.jobId ?? null
    this.onSelect(this.selected, h?.gpuId)
  }
}

// ------------------------------------------------------------ 路径工具
function bezPts(a: Pt, b: Pt, c: Pt, d: Pt, n: number): Pt[] {
  const out: Pt[] = []
  for (let i = 0; i <= n; i++) {
    const t = i / n
    const u = 1 - t
    out.push({
      x: u * u * u * a.x + 3 * u * u * t * b.x + 3 * u * t * t * c.x + t * t * t * d.x,
      y: u * u * u * a.y + 3 * u * u * t * b.y + 3 * u * t * t * c.y + t * t * t * d.y,
    })
  }
  return out
}

function polyline(g: Graphics, pts: Pt[]): Graphics {
  g.moveTo(pts[0].x, pts[0].y)
  for (let i = 1; i < pts.length; i++) g.lineTo(pts[i].x, pts[i].y)
  return g
}

function mkFlight(pts: Pt[], color: number, job: JobView, t0: number, dur: number, red: boolean, fade: boolean): Flight {
  const cum = [0]
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y))
  return { pts, cum, color, job, t0, dur, red, fade }
}

/** 按弧长取路径上 e∈[0,1] 处的点 */
function along(f: Flight, e: number): Pt {
  const L = f.cum[f.cum.length - 1] * e
  let i = 1
  while (i < f.cum.length - 1 && f.cum[i] < L) i++
  const seg = Math.max(1e-9, f.cum[i] - f.cum[i - 1])
  const k = Math.max(0, Math.min(1, (L - f.cum[i - 1]) / seg))
  const a = f.pts[i - 1]
  const b = f.pts[i]
  return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k }
}

/** 画出路径从起点到 e 处的部分 */
function partial(g: Graphics, f: Flight, e: number): Graphics {
  const L = f.cum[f.cum.length - 1] * e
  g.moveTo(f.pts[0].x, f.pts[0].y)
  for (let i = 1; i < f.pts.length; i++) {
    if (f.cum[i] >= L) {
      const p = along(f, e)
      g.lineTo(p.x, p.y)
      break
    }
    g.lineTo(f.pts[i].x, f.pts[i].y)
  }
  return g
}

const fmt1 = (v: number) => (Math.abs(v - Math.round(v)) < 0.05 ? String(Math.round(v)) : v.toFixed(1))
