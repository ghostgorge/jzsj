// PDF 查看器：pdf.js 矢量渲染 + 可选内容组（OCG 图层）开关 + 无级缩放
import * as pdfjsLib from '../../vendor/pdfjs/build/pdf.min.mjs';
import { attachGestures } from '../gestures.js';

const base = new URL('../../vendor/pdfjs/', import.meta.url).href;
pdfjsLib.GlobalWorkerOptions.workerSrc = base + 'build/pdf.worker.min.mjs';

export async function openPdf(data, onProgress) {
  const task = pdfjsLib.getDocument({
    data,
    cMapUrl: base + 'cmaps/',
    cMapPacked: true,
    standardFontDataUrl: base + 'standard_fonts/',
    wasmUrl: base + 'wasm/',
    iccUrl: base + 'iccs/',
    useSystemFonts: true,
    isEvalSupported: false,
    enableXfa: false,
    fontExtraProperties: true,
  });
  if (onProgress) task.onProgress = (p) => p.total && onProgress(p.loaded / p.total);
  return task.promise;
}

export class PdfViewer {
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.opts = opts;
    this.doc = null;
    this.pageNum = 1;
    this.page = null;
    this.ocConfig = null;
    this.view = { s: 1, cx: 0, cy: 0 };
    this.dark = true;
    this.buf = document.createElement('canvas');
    this.snap = document.createElement('canvas');
    this.snapView = null;
    this.task = null;
    this.onView = opts.onView || (() => {});
    this.onPointer = opts.onPointer || (() => {});
    this._ro = new ResizeObserver(() => this.resize());
    this._ro.observe(canvas.parentElement);
    this._detach = attachGestures(canvas, {
      pan: (dx, dy) => { this.view.cx -= dx / this.view.s; this.view.cy -= dy / this.view.s; this.touch(); },
      zoom: (f, x, y) => this.zoomAt(f, x, y),
      dbl: () => this.fit(),
      move: (x, y) => {
        const v = this.view;
        this.onPointer([v.cx + (x - this.W / 2) / v.s, v.cy + (y - this.H / 2) / v.s]);
      },
    });
    this.resize();
  }
  destroy() {
    this._ro.disconnect(); this._detach();
    this.task?.cancel();
    this.doc?.destroy();
  }

  async load(doc) {
    this.doc = doc;
    try { this.ocConfig = await doc.getOptionalContentConfig({ intent: 'display' }); } catch { this.ocConfig = null; }
    await this.gotoPage(1);
  }

  // 图层列表（扁平化，带层级）
  getLayers() {
    const cfg = this.ocConfig;
    if (!cfg) return [];
    const out = [];
    const seen = new Set();
    const walk = (order, depth, groupName) => {
      for (const item of order || []) {
        if (typeof item === 'string') {
          const g = cfg.getGroup(item);
          if (!g || seen.has(item)) continue;
          seen.add(item);
          out.push({ id: item, name: g.name || '(未命名图层)', visible: g.visible, depth });
        } else if (item && typeof item === 'object') {
          if (item.name) out.push({ id: null, name: item.name, depth, header: true });
          walk(item.order, depth + (item.name ? 1 : 0), item.name);
        }
      }
    };
    walk(cfg.getOrder?.(), 0);
    // 不在 Order 中的组
    for (const [id, g] of cfg) {
      if (!seen.has(id)) out.push({ id, name: g.name || '(未命名图层)', visible: g.visible, depth: 0 });
    }
    return out;
  }
  setLayerVisible(id, v) {
    if (!this.ocConfig || !id) return;
    this.ocConfig.setVisibility(id, v);
    this.render(true);
  }
  setAllLayers(v) {
    if (!this.ocConfig) return;
    for (const [id] of this.ocConfig) this.ocConfig.setVisibility(id, v);
    this.render(true);
  }

  async gotoPage(n) {
    if (!this.doc) return;
    n = Math.max(1, Math.min(this.doc.numPages, n));
    this.pageNum = n;
    this.page = await this.doc.getPage(n);
    const vp = this.page.getViewport({ scale: 1 });
    this.pw = vp.width; this.ph = vp.height;
    this.snapView = null;
    this.fit();
  }

  resize() {
    const p = this.canvas.parentElement;
    this.W = p.clientWidth; this.H = p.clientHeight;
    this.dpr = Math.min(window.devicePixelRatio || 1, 3);
    this.canvas.width = Math.max(1, Math.round(this.W * this.dpr));
    this.canvas.height = Math.max(1, Math.round(this.H * this.dpr));
    this.canvas.style.width = this.W + 'px';
    this.canvas.style.height = this.H + 'px';
    this.render(true);
  }
  fit() {
    if (!this.page) return;
    this.view.s = Math.min((this.W - 32) / this.pw, (this.H - 32) / this.ph);
    this.view.cx = this.pw / 2; this.view.cy = this.ph / 2;
    this.render(true);
  }
  zoomAt(f, x, y) {
    const v = this.view;
    const wx = v.cx + (x - this.W / 2) / v.s, wy = v.cy + (y - this.H / 2) / v.s;
    const maxS = 512;
    v.s = Math.min(Math.max(v.s * f, 0.02), maxS);
    v.cx = wx - (x - this.W / 2) / v.s;
    v.cy = wy - (y - this.H / 2) / v.s;
    this.touch();
  }
  zoomBy(f) { this.zoomAt(f, this.W / 2, this.H / 2); }
  setDark(d) { this.dark = d; this.paint(); }
  touch() {
    this.paint();
    clearTimeout(this._t);
    this._t = setTimeout(() => this.render(), 140);
  }

  // 用最近一次渲染结果做即时预览
  paint() {
    const { ctx, dpr, W, H } = this;
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = this.dark ? '#2a2e35' : '#e9ebee';
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    if (!this.page) return;
    const v = this.view;
    const x0 = W / 2 - v.cx * v.s, y0 = H / 2 - v.cy * v.s;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.shadowColor = 'rgba(0,0,0,.35)'; ctx.shadowBlur = 14;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(x0, y0, this.pw * v.s, this.ph * v.s);
    ctx.shadowBlur = 0;
    const a = this.snapView;
    if (a && a.page === this.pageNum) {
      const k = v.s / a.s;
      ctx.save();
      ctx.beginPath(); ctx.rect(x0, y0, this.pw * v.s, this.ph * v.s); ctx.clip();
      // 快照屏幕坐标 -> 当前视图屏幕坐标
      const sx = (W / 2 - a.cx * a.s); const sy = (H / 2 - a.cy * a.s);
      const tx = x0 - sx * k, ty = y0 - sy * k;
      ctx.setTransform(dpr * k, 0, 0, dpr * k, dpr * tx, dpr * ty);
      ctx.drawImage(this.snap, 0, 0, W, H);
      ctx.restore();
    }
    this.onView(v);
  }

  async render(force) {
    if (!this.page) { this.paint(); return; }
    const { dpr, W, H } = this;
    const v = { ...this.view };
    this.task?.cancel();
    const buf = this.buf;
    if (buf.width !== this.canvas.width || buf.height !== this.canvas.height) { buf.width = this.canvas.width; buf.height = this.canvas.height; }
    const bctx = buf.getContext('2d');
    bctx.setTransform(1, 0, 0, 1, 0, 0);
    bctx.fillStyle = '#ffffff';
    bctx.fillRect(0, 0, buf.width, buf.height);
    const viewport = this.page.getViewport({ scale: v.s * dpr });
    const tx = (W / 2 - v.cx * v.s) * dpr, ty = (H / 2 - v.cy * v.s) * dpr;
    const params = {
      canvasContext: bctx,
      canvas: buf,
      viewport,
      transform: [1, 0, 0, 1, tx, ty],
      background: '#ffffff',
    };
    if (this.ocConfig) params.optionalContentConfigPromise = Promise.resolve(this.ocConfig);
    if (force) this.paint();
    const task = this.page.render(params);
    this.task = task;
    try {
      await task.promise;
    } catch (e) {
      if (e?.name === 'RenderingCancelledException') return;
      console.warn(e);
      return;
    }
    if (this.task !== task) return;
    // 合成：灰色背景 + 页面阴影 + 渲染结果（限制在页面范围内）
    const sn = this.snap;
    if (sn.width !== buf.width || sn.height !== buf.height) { sn.width = buf.width; sn.height = buf.height; }
    sn.getContext('2d').drawImage(buf, 0, 0);
    this.snapView = { ...v, page: this.pageNum };
    if (this.view.s === v.s && this.view.cx === v.cx && this.view.cy === v.cy) this.paint();
  }

  exportPNG() { return new Promise((res) => this.canvas.toBlob(res, 'image/png')); }
}
