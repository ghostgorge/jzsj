// CAD 场景渲染器（Canvas 2D）：缩放 / 平移 / 图层显隐 / 布局 / 测量
import { ACI } from './aci.js';
import { fontStackFor, DEFAULT_FONT } from './text.js';
import { attachGestures } from '../gestures.js';

const FG = -1;
const EMF = 1.08;  // 字体 em 与 CAD 字高之比
const K = 100;     // 文字度量用的基准像素字号
const CJK_RE = /[⺀-鿿가-힯＀-￯]/;

const hex = (c) => '#' + (c & 0xffffff).toString(16).padStart(6, '0');
const luminance = (c) => (((c >> 16) & 255) * 0.299 + ((c >> 8) & 255) * 0.587 + (c & 255) * 0.114) / 255;

export class CadViewer {
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.opts = opts;
    this.scene = null;
    this.spaceIdx = 0;
    this.visible = new Uint8Array(0);
    this.dark = true;
    this.mono = false;
    this.lineweight = true;
    this.view = { s: 1, cx: 0, cy: 0 };
    this.measure = null; // {pts:[], active}
    this.hover = null;
    this.measureCtx = document.createElement('canvas').getContext('2d');
    this.snapshot = document.createElement('canvas');
    this.lastDrawMs = 0;
    this.interacting = false;
    this._raf = 0;
    this.onView = opts.onView || (() => {});
    this.onPointer = opts.onPointer || (() => {});
    this.onMeasure = opts.onMeasure || (() => {});
    this._resize = () => this.resize();
    this._ro = new ResizeObserver(this._resize);
    this._ro.observe(canvas.parentElement);
    this._detach = attachGestures(canvas, {
      pan: (dx, dy) => { this.view.cx -= dx / this.view.s; this.view.cy += dy / this.view.s; this.touch(); },
      zoom: (f, x, y) => this.zoomAt(f, x, y),
      dbl: () => this.fit(),
      tap: (x, y) => this.tapAt(x, y),
      move: (x, y) => this.pointerMove(x, y),
      leave: () => { this.hover = null; this.request(); },
      isMeasuring: () => !!this.measure,
    });
    this.resize();
  }

  destroy() { this._ro.disconnect(); this._detach(); cancelAnimationFrame(this._raf); this.scene = null; }

  load(scene) {
    this.scene = scene;
    this.visible = new Uint8Array(scene.layers.map((l) => (l.on && !l.frozen ? 1 : 0)));
    this.spaceIdx = 0;
    this._textCache = new Map();
    this.fit();
  }

  get space() { return this.scene?.spaces[this.spaceIdx]; }

  setSpace(i) {
    this.spaceIdx = i;
    this.measure = this.measure ? { pts: [] } : null;
    this.fit();
  }

  setLayerVisible(i, v) { this.visible[i] = v ? 1 : 0; this.request(); }
  setAllLayers(v) { this.visible.fill(v ? 1 : 0); this.request(); }
  setDark(d) { this.dark = d; this.request(); }
  setMono(m) { this.mono = m; this.request(); }

  resize() {
    const p = this.canvas.parentElement;
    const w = p.clientWidth, h = p.clientHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    this.W = w; this.H = h; this.dpr = dpr;
    this.canvas.width = Math.max(1, Math.round(w * dpr));
    this.canvas.height = Math.max(1, Math.round(h * dpr));
    this.canvas.style.width = w + 'px';
    this.canvas.style.height = h + 'px';
    if (this._fitted && this.space) this.fit(); else this.request(true);
  }

  fit() {
    const sp = this.space;
    if (!sp) return;
    const [x0, y0, x1, y1] = sp.fit;
    const w = Math.max(x1 - x0, 1e-9), h = Math.max(y1 - y0, 1e-9);
    this.view.s = Math.min((this.W - 40) / w, (this.H - 40) / h) || 1;
    this.view.cx = (x0 + x1) / 2;
    this.view.cy = (y0 + y1) / 2;
    this._fitted = true;
    this.request(true);
  }

  zoomAt(f, x, y) {
    const v = this.view;
    const wx = v.cx + (x - this.W / 2) / v.s, wy = v.cy - (y - this.H / 2) / v.s;
    v.s = Math.min(Math.max(v.s * f, 1e-9), 1e9);
    v.cx = wx - (x - this.W / 2) / v.s;
    v.cy = wy + (y - this.H / 2) / v.s;
    this.touch();
  }
  zoomBy(f) { this.zoomAt(f, this.W / 2, this.H / 2); this.request(true); }

  toWorld(x, y) { const v = this.view; return [v.cx + (x - this.W / 2) / v.s, v.cy - (y - this.H / 2) / v.s]; }
  toAbs(p) { const o = this.space.origin; return [p[0] + o[0], p[1] + o[1]]; }

  pointerMove(x, y) {
    if (!this.space) return;
    const w = this.toWorld(x, y);
    this.hover = w;
    this.onPointer(this.toAbs(w));
    if (this.measure) this.request();
  }
  tapAt(x, y) {
    if (!this.measure || !this.space) return;
    const p = this.snap(x, y) || this.toWorld(x, y);
    if (this.measure.pts.length >= 2) this.measure.pts = [];
    this.measure.pts.push(p);
    this.report();
    this.request();
  }
  setMeasure(on) { this.measure = on ? { pts: [] } : null; this.report(); this.request(); }
  report() {
    const m = this.measure;
    if (!m || m.pts.length < 2) { this.onMeasure(null); return; }
    const [a, b] = m.pts;
    const dx = b[0] - a[0], dy = b[1] - a[1];
    this.onMeasure({ d: Math.hypot(dx, dy), dx, dy, ang: (Math.atan2(dy, dx) * 180 / Math.PI + 360) % 360 });
  }
  // 端点捕捉（屏幕 10px 内的线段端点）
  snap(x, y) {
    const sp = this.space;
    const [wx, wy] = this.toWorld(x, y);
    const r = 10 / this.view.s;
    let best = null, bd = r * r;
    for (const b of sp.batches) {
      if (b.kind !== 'l' || !this.batchVisible(b)) continue;
      if (wx < b.bb[0] - r || wx > b.bb[2] + r || wy < b.bb[1] - r || wy > b.bb[3] + r) continue;
      const P = b.pts;
      let off = 0;
      for (const len of b.lens) {
        const i0 = off, i1 = off + (len - 1) * 2;
        for (const i of (len > 64 ? [i0, i1] : null) || rangeStep(i0, i1)) {
          const d = (P[i] - wx) ** 2 + (P[i + 1] - wy) ** 2;
          if (d < bd) { bd = d; best = [P[i], P[i + 1]]; }
        }
        off += len * 2;
      }
    }
    return best;
  }

  batchVisible(b) {
    const v = this.visible;
    for (const l of b.layers) if (!v[l]) return false;
    return true;
  }

  touch() {
    this._fitted = false;
    this.interacting = true;
    clearTimeout(this._idle);
    this._idle = setTimeout(() => { this.interacting = false; this.request(true); }, 160);
    this.request();
  }
  request(full) {
    if (full) this._full = true;
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => { this._raf = 0; this.draw(); });
  }

  colorOf(c) {
    if (this.mono) return this.dark ? '#ffffff' : '#000000';
    if (c === FG) return this.dark ? '#ffffff' : '#000000';
    if (!this.dark && (c & 0xffffff) === 0xffffff) return '#000000';
    if (this.dark && (c & 0xffffff) === 0x000000) return '#ffffff';
    if (!this.dark && luminance(c) > 0.5) { // 浅色背景下过亮的颜色加深
      const r = (c >> 16) & 255, g = (c >> 8) & 255, b = c & 255;
      return `rgb(${r * 0.6 | 0},${g * 0.6 | 0},${b * 0.6 | 0})`;
    }
    return hex(c);
  }
  get bg() { return this.dark ? '#1b1e23' : '#ffffff'; }

  // 主绘制
  draw() {
    const t0 = performance.now();
    const { ctx, dpr, W, H } = this;
    const sp = this.space;
    const useSnap = this.interacting && !this._full && this.lastDrawMs > 45 && this._snapView;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = this.bg;
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    if (!sp) return;
    if (useSnap) {
      // 交互过程中使用上一帧位图做快速预览
      const a = this._snapView, v = this.view;
      const k = v.s / a.s;
      const ox = (a.cx - v.cx) * v.s, oy = -(a.cy - v.cy) * v.s;
      ctx.setTransform(dpr * k, 0, 0, dpr * k, dpr * (W / 2 - (W / 2) * k + ox), dpr * (H / 2 - (H / 2) * k + oy));
      ctx.drawImage(this.snapshot, 0, 0, W, H);
      this.drawOverlay();
      return;
    }
    this._full = false;
    const v = this.view;
    const M = [v.s, 0, 0, -v.s, W / 2 - v.cx * v.s, H / 2 + v.cy * v.s];
    const isPaper = this.spaceIdx > 0;
    if (isPaper) this.drawPaperSheet(sp, M);
    this.drawSpace(sp, M, null);
    if (isPaper && sp.viewports) {
      const model = this.scene.spaces[0];
      for (const vp of sp.viewports) {
        const k = vp.scale;
        // 模型（相对坐标）-> 图纸（相对坐标）
        const mx = vp.cx - (vp.vx - model.origin[0]) * k;
        const my = vp.cy - (vp.vy - model.origin[1]) * k;
        const MV = mulM(M, [k, 0, 0, k, mx, my]);
        const c0 = applyM(M, vp.cx - vp.w / 2, vp.cy + vp.h / 2), c1 = applyM(M, vp.cx + vp.w / 2, vp.cy - vp.h / 2);
        this.drawSpace(model, MV, [c0[0], c0[1], c1[0] - c0[0], c1[1] - c0[1]]);
      }
    }
    // 保存快照
    const sn = this.snapshot;
    if (sn.width !== this.canvas.width || sn.height !== this.canvas.height) { sn.width = this.canvas.width; sn.height = this.canvas.height; }
    const sctx = sn.getContext('2d');
    sctx.setTransform(1, 0, 0, 1, 0, 0);
    sctx.drawImage(this.canvas, 0, 0);
    this._snapView = { ...this.view };
    this.lastDrawMs = performance.now() - t0;
    this.drawOverlay();
    this.onView(this.view);
  }

  drawPaperSheet(sp, M) {
    const { ctx, dpr } = this;
    const [x0, y0, x1, y1] = sp.bbox;
    const a = applyM(M, x0, y1), b = applyM(M, x1, y0);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = this.dark ? '#24282f' : '#fbfbfb';
    ctx.shadowColor = 'rgba(0,0,0,.35)'; ctx.shadowBlur = 12;
    ctx.fillRect(a[0], a[1], b[0] - a[0], b[1] - a[1]);
    ctx.shadowBlur = 0;
  }

  drawSpace(sp, M, clip) {
    const { ctx, dpr, W, H } = this;
    const s = Math.hypot(M[0], M[1]);
    // 视口在空间坐标中的范围
    const inv = invM(M);
    let vx0 = Infinity, vy0 = Infinity, vx1 = -Infinity, vy1 = -Infinity;
    const corners = clip ? [[clip[0], clip[1]], [clip[0] + clip[2], clip[1]], [clip[0], clip[1] + clip[3]], [clip[0] + clip[2], clip[1] + clip[3]]] : [[0, 0], [W, 0], [0, H], [W, H]];
    for (const [x, y] of corners) { const p = applyM(inv, x, y); vx0 = Math.min(vx0, p[0]); vx1 = Math.max(vx1, p[0]); vy0 = Math.min(vy0, p[1]); vy1 = Math.max(vy1, p[1]); }
    ctx.save();
    if (clip) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.beginPath(); ctx.rect(clip[0], clip[1], clip[2], clip[3]); ctx.clip();
    }
    ctx.setTransform(dpr * M[0], dpr * M[1], dpr * M[2], dpr * M[3], dpr * M[4], dpr * M[5]);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    const px = 1 / s;
    for (const b of sp.batches) {
      if (!this.batchVisible(b)) continue;
      const bb = b.bb;
      const pad = b.width ? b.width : 0;
      if (bb[2] + pad < vx0 || bb[0] - pad > vx1 || bb[3] + pad < vy0 || bb[1] - pad > vy1) continue;
      const path = b.path || (b.path = buildPath(b));
      if (b.kind === 'l') {
        ctx.strokeStyle = this.colorOf(b.color);
        ctx.lineWidth = b.width && this.lineweight ? Math.max(b.width, px) : px;
        if (b.dash) {
          const total = b.dash.reduce((a, c) => a + c, 0);
          if (total * s > 4 && total * s < 4000) ctx.setLineDash(b.dash.map((d, i) => i % 2 === 0 ? Math.max(d, px * 0.8) : d));
          else ctx.setLineDash([]);
        } else ctx.setLineDash([]);
        ctx.stroke(path);
      } else if (b.kind === 'f') {
        ctx.fillStyle = this.colorOf(b.color);
        ctx.globalAlpha = this.mono ? Math.min(b.alpha, 0.5) : b.alpha;
        ctx.fill(path, 'nonzero');
        ctx.globalAlpha = 1;
      } else if (b.kind === 'w') {
        ctx.fillStyle = this.dark ? (this.spaceIdx > 0 ? '#24282f' : this.bg) : this.bg;
        ctx.fill(path, 'nonzero');
      } else if (b.kind === 'p') {
        ctx.fillStyle = this.colorOf(b.color);
        const P = b.pts, r = 1.5 * px;
        for (let i = 0; i < P.length; i += 2) ctx.fillRect(P[i] - r, P[i + 1] - r, r * 2, r * 2);
      }
    }
    ctx.setLineDash([]);
    // 构造线 / 射线
    if (sp.infinites?.length) {
      const big = Math.max(vx1 - vx0, vy1 - vy0) * 4 + 1;
      ctx.lineWidth = px;
      for (const l of sp.infinites) {
        if (!l.layers.every((i) => this.visible[i])) continue;
        const cx = (vx0 + vx1) / 2, cy = (vy0 + vy1) / 2;
        const t = (cx - l.p[0]) * l.d[0] + (cy - l.p[1]) * l.d[1];
        const ta = l.both ? t - big : Math.max(0, t - big), tb = t + big;
        if (tb <= 0 && !l.both) continue;
        ctx.strokeStyle = this.colorOf(l.color);
        ctx.beginPath();
        ctx.moveTo(l.p[0] + l.d[0] * ta, l.p[1] + l.d[1] * ta);
        ctx.lineTo(l.p[0] + l.d[0] * tb, l.p[1] + l.d[1] * tb);
        ctx.stroke();
      }
    }
    // 文字
    this.drawTexts(sp, M, [vx0, vy0, vx1, vy1], s);
    ctx.restore();
  }

  // ---------- 文字 ----------
  layoutText(t) {
    if (t._lay) return t._lay;
    const mc = this.measureCtx;
    if (t.k === 't') {
      const font = fontStackFor(t.font);
      mc.font = `${K}px ${font}`;
      const w = mc.measureText(t.s).width / K * EMF;
      const cjk = CJK_RE.test(t.s);
      t._lay = { font, w, cjk };
      // 包围盒（局部单位）
      let x0 = [0, -0.5, -1][t.ha] ?? 0;
      x0 *= w;
      let sx = 1, sy = 1;
      if (t.fit > 0) sx = t.fit / Math.max(w, 1e-9);
      else if (t.fit < 0) { sx = sy = -t.fit / Math.max(w, 1e-9); }
      t._lay.sx = sx; t._lay.sy = sy;
      t._lay.box = [x0 * sx, -0.35 * sy, (x0 + w) * sx, 1.1 * sy];
      t._lay.dy = [0, 0.3, -0.5, -1][t.va] ?? 0; // 基线相对插入点的位置（局部 y 单位，乘以字高）
      return t._lay;
    }
    // MTEXT 排版
    const lines = [];
    const width = t.w > 0 ? t.w * 1.0001 : Infinity;
    for (const para of t.paras) {
      let line = { runs: [], w: 0, h: 0 };
      const pushLine = () => { lines.push(line); line = { runs: [], w: 0, h: 0 }; };
      if (!para.length) { line.h = 1; pushLine(); continue; }
      for (const r of para) {
        const rh = r.ha ? r.ha / t.h : r.h;
        const rw = r.w || 1;
        const font = fontStackFor(r.f || t.font);
        mc.font = `${K}px ${font}`;
        const unit = EMF * rh * rw / K;
        // 分词：中日韩字符逐字，西文按单词
        const tokens = width === Infinity ? [r.t] : r.t.match(/[⺀-鿿가-힯＀-￯]|[^\s⺀-鿿가-힯＀-￯]+\s*|\s+/g) || [];
        let buf = '', bw = 0;
        const flushRun = () => {
          if (!buf) return;
          line.runs.push({ t: buf, x: line.w, rh, rw, font, c: r.c, u: r.u, w: bw, sup: r.sup });
          line.w += bw; line.h = Math.max(line.h, rh);
          buf = ''; bw = 0;
        };
        for (const tok of tokens) {
          const tw = mc.measureText(tok).width * unit;
          if (line.w + bw + tw > width && (line.w + bw) > 0 && tok.trim()) {
            flushRun(); pushLine();
            buf = tok.replace(/^\s+/, ''); bw = mc.measureText(buf).width * unit;
            continue;
          }
          buf += tok; bw += tw;
        }
        flushRun();
      }
      if (!line.h) line.h = 1;
      pushLine();
    }
    // 垂直位置：首行大写字母顶部对齐插入点
    let y = -lines[0].h;
    let maxW = 0;
    for (let i = 0; i < lines.length; i++) {
      const L = lines[i];
      if (i > 0) y -= 5 / 3 * L.h * t.ls;
      L.y = y;
      maxW = Math.max(maxW, L.w);
    }
    const totalH = -y;
    const col = (t.att - 1) % 3, row = Math.floor((t.att - 1) / 3);
    const dy = [0, totalH / 2, totalH][row] || 0;
    const boxW = t.w > 0 ? t.w : maxW;
    for (const L of lines) {
      L.y += dy;
      L.x = col === 0 ? 0 : col === 1 ? -L.w / 2 : -L.w;
    }
    const bx0 = col === 0 ? 0 : col === 1 ? -boxW / 2 : -boxW;
    t._lay = { lines, box: [Math.min(bx0, ...lines.map((l) => l.x)), -totalH + dy - 0.4, Math.max(bx0 + boxW, ...lines.map((l) => l.x + l.w)), dy + 0.2] };
    return t._lay;
  }

  textBounds(t) {
    if (t._bb) return t._bb;
    const lay = this.layoutText(t);
    const [x0, y0, x1, y1] = lay.box;
    let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
    for (const [lx, ly] of [[x0, y0], [x1, y0], [x0, y1], [x1, y1]]) {
      const yy = ly + (lay.dy || 0);
      const X = t.p[0] + t.u[0] * lx + t.v[0] * yy, Y = t.p[1] + t.u[1] * lx + t.v[1] * yy;
      a = Math.min(a, X); c = Math.max(c, X); b = Math.min(b, Y); d = Math.max(d, Y);
    }
    t._bb = [a, b, c, d];
    return t._bb;
  }

  drawTexts(sp, M, vb, s) {
    const { ctx, dpr } = this;
    const D = [dpr * M[0], dpr * M[1], dpr * M[2], dpr * M[3], dpr * M[4], dpr * M[5]];
    let drawn = 0;
    const many = sp.texts.length > 20000 && this.interacting;
    for (const t of sp.texts) {
      if (!t.layers.every((i) => this.visible[i])) continue;
      const hpx = Math.hypot(t.v[0], t.v[1]) * s;
      if (hpx < (many ? 3 : 1.6)) continue;
      const bb = this.textBounds(t);
      if (bb[2] < vb[0] || bb[0] > vb[2] || bb[3] < vb[1] || bb[1] > vb[3]) continue;
      const color = this.colorOf(t.color);
      // 局部 -> 设备：D * [u v p]
      const L = mulM(D, [t.u[0], t.u[1], t.v[0], t.v[1], t.p[0], t.p[1]]);
      const lay = t._lay;
      if (hpx < 4) {
        // 太小：画一条示意线
        ctx.setTransform(L[0], L[1], L[2], L[3], L[4], L[5]);
        ctx.fillStyle = color;
        ctx.globalAlpha = 0.5;
        const [x0, y0, x1] = lay.box;
        ctx.fillRect(x0, (lay.dy || 0) + 0.15, x1 - x0, 0.55);
        ctx.globalAlpha = 1;
        continue;
      }
      if (t.k === 't') {
        const sc = EMF / K;
        ctx.setTransform(...mulM(L, [sc * lay.sx, 0, 0, -sc * lay.sy, 0, 0]));
        ctx.font = `${K}px ${lay.font}`;
        ctx.fillStyle = color;
        ctx.textBaseline = 'alphabetic';
        const xw = lay.w / EMF * K;
        const x = [0, -0.5, -1][t.ha] * xw || 0;
        const y = -(lay.dy) * K / EMF / lay.sy - (lay.cjk ? K * 0.1 : 0);
        ctx.fillText(t.s, x, y);
      } else {
        for (const line of lay.lines) {
          for (const r of line.runs) {
            const sc = EMF * r.rh / K;
            ctx.setTransform(...mulM(L, [sc * r.rw, 0, 0, -sc, line.x + r.x, line.y]));
            ctx.font = `${K}px ${r.font}`;
            ctx.fillStyle = r.c ? this.colorOf(r.c.aci != null ? (r.c.aci === 7 ? FG : ACI[r.c.aci] ?? FG) : r.c.rgb) : color;
            ctx.textBaseline = 'alphabetic';
            ctx.fillText(r.t, 0, (CJK_RE.test(r.t) ? -K * 0.1 : 0) - (r.sup ? K * 0.55 : 0));
            if (r.u) ctx.fillRect(0, K * 0.15, r.w / sc / r.rw, K * 0.06);
          }
        }
      }
      drawn++;
    }
    this.textsDrawn = drawn;
  }

  drawOverlay() {
    const { ctx, dpr } = this;
    if (!this.measure) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const v = this.view;
    const toS = (p) => [(p[0] - v.cx) * v.s + this.W / 2, this.H / 2 - (p[1] - v.cy) * v.s];
    const pts = [...this.measure.pts];
    if (pts.length === 1 && this.hover) pts.push(this.hover);
    ctx.strokeStyle = '#ffb020';
    ctx.fillStyle = '#ffb020';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 4]);
    if (pts.length === 2) {
      const a = toS(pts[0]), b = toS(pts[1]);
      ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke();
      const d = Math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]);
      ctx.setLineDash([]);
      const label = fmtLen(d);
      ctx.font = '600 13px ' + DEFAULT_FONT;
      const tw = ctx.measureText(label).width;
      const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
      ctx.fillStyle = 'rgba(20,22,26,.85)';
      ctx.fillRect(mx - tw / 2 - 6, my - 22, tw + 12, 20);
      ctx.fillStyle = '#ffb020';
      ctx.fillText(label, mx - tw / 2, my - 7);
    }
    ctx.setLineDash([]);
    for (const p of pts) {
      const q = toS(p);
      ctx.beginPath(); ctx.arc(q[0], q[1], 4, 0, Math.PI * 2); ctx.fill();
    }
  }

  exportPNG() {
    return new Promise((res) => this.canvas.toBlob(res, 'image/png'));
  }
}

function rangeStep(a, b) { const r = []; for (let i = a; i <= b; i += 2) r.push(i); return r; }
function fmtLen(d) {
  const a = Math.abs(d);
  return a >= 1000 ? d.toFixed(1) : a >= 1 ? d.toFixed(2) : d.toPrecision(4);
}

function buildPath(b) {
  const p = new Path2D();
  const P = b.pts;
  let off = 0;
  const closeRing = b.kind === 'f' || b.kind === 'w';
  for (const len of b.lens) {
    if (b.kind === 'p') { off += 2; continue; }
    p.moveTo(P[off], P[off + 1]);
    for (let i = 1; i < len; i++) p.lineTo(P[off + i * 2], P[off + i * 2 + 1]);
    if (len === 1) p.lineTo(P[off], P[off + 1]);
    if (closeRing) p.closePath();
    off += len * 2;
  }
  return p;
}

export function mulM(m, n) {
  return [
    m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}
function applyM(m, x, y) { return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]; }
function invM(m) {
  const det = m[0] * m[3] - m[1] * m[2];
  const a = m[3] / det, b = -m[1] / det, c = -m[2] / det, d = m[0] / det;
  return [a, b, c, d, -(a * m[4] + c * m[5]), -(b * m[4] + d * m[5])];
}
