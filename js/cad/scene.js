// 把 libredwg 的 DwgDatabase 转成可直接绘制的“场景”：
//   - 线（折线）批次、填充批次、点批次：按 (图层集合, 颜色, 线型, 线宽) 分组，坐标为 Float32 相对坐标
//   - 文字（TEXT / ATTRIB / MTEXT）列表
// 在 Web Worker 中运行。
import { ACI } from './aci.js';
import { decodeTextCodes, parseMText } from './text.js';
import { decodeProxyGraphics, hexToBytes } from './proxy.js';

export const FG = -1; // ACI 7：前景色（深色背景为白，浅色背景为黑）
const TAU = Math.PI * 2;
const MAX_POINTS = 12_000_000; // 防止超大图纸耗尽内存
const MAX_DEPTH = 24;

// ---------- 2D 仿射矩阵 [a b c d e f]：x' = a*x + c*y + e, y' = b*x + d*y + f ----------
const I = [1, 0, 0, 1, 0, 0];
const mul = (m, n) => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];
const tr = (x, y) => [1, 0, 0, 1, x, y];
const rot = (a) => { const c = Math.cos(a), s = Math.sin(a); return [c, s, -s, c, 0, 0]; };
const scl = (x, y) => [x, 0, 0, y, 0, 0];
const ap = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const av = (m, x, y) => [m[0] * x + m[2] * y, m[1] * x + m[3] * y];
const isId = (m) => m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0;

// OCS（任意轴算法）-> WCS 的 XY 投影
function ocs(n, elevation = 0) {
  if (!n) return I;
  let nx = n.x || 0, ny = n.y || 0, nz = n.z ?? 1;
  const len = Math.hypot(nx, ny, nz);
  if (len < 1e-12) return I;
  nx /= len; ny /= len; nz /= len;
  if (Math.abs(nx) < 1e-9 && Math.abs(ny) < 1e-9 && nz > 0) return elevation ? I : I;
  let ax, ay, az;
  if (Math.abs(nx) < 1 / 64 && Math.abs(ny) < 1 / 64) { ax = nz; ay = 0; az = -nx; } // Wy × N
  else { ax = -ny; ay = nx; az = 0; } // Wz × N
  const al = Math.hypot(ax, ay, az); ax /= al; ay /= al; az /= al;
  const bx = ny * az - nz * ay, by = nz * ax - nx * az; // N × Ax
  return [ax, ay, bx, by, nx * elevation, ny * elevation];
}

function bulgeArc(out, x1, y1, x2, y2, b) {
  // 在 (x1,y1)->(x2,y2) 之间按凸度插入圆弧点（不含起点，含终点）
  const theta = 4 * Math.atan(b);
  const dx = x2 - x1, dy = y2 - y1;
  const chord = Math.hypot(dx, dy);
  if (chord < 1e-12 || Math.abs(theta) < 1e-9) { out.push(x2, y2); return; }
  const r = chord / (2 * Math.sin(Math.abs(theta) / 2));
  const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
  const h = r * Math.cos(theta / 2) * Math.sign(b); // 圆心到弦中点距离
  const nx = -dy / chord, ny = dx / chord;
  const cx = mx + nx * h * (1), cy = my + ny * h;
  // 修正：圆心在弦左侧（b>0 逆时针）
  const a0 = Math.atan2(y1 - cy, x1 - cx);
  const n = Math.max(2, Math.ceil(Math.abs(theta) / (Math.PI / 36)));
  for (let i = 1; i <= n; i++) {
    const a = a0 + theta * i / n;
    out.push(cx + r * Math.cos(a), cy + r * Math.sin(a));
  }
  out[out.length - 2] = x2; out[out.length - 1] = y2;
}

function arcPts(cx, cy, r, a0, a1, ccw = true) {
  // 返回圆弧离散点
  let sweep;
  if (ccw) { sweep = a1 - a0; while (sweep <= 0) sweep += TAU; if (sweep > TAU) sweep -= TAU; }
  else { sweep = a1 - a0; while (sweep >= 0) sweep -= TAU; if (sweep < -TAU) sweep += TAU; }
  const n = Math.max(4, Math.ceil(Math.abs(sweep) / (Math.PI / 48)));
  const out = new Array((n + 1) * 2);
  for (let i = 0; i <= n; i++) {
    const a = a0 + sweep * i / n;
    out[i * 2] = cx + r * Math.cos(a); out[i * 2 + 1] = cy + r * Math.sin(a);
  }
  return out;
}

function ellipsePts(cx, cy, mx, my, ratio, t0, t1, ccw = true) {
  let sweep;
  if (ccw) { sweep = t1 - t0; while (sweep <= 1e-12) sweep += TAU; if (sweep > TAU + 1e-9) sweep -= TAU; }
  else { sweep = t1 - t0; while (sweep >= -1e-12) sweep -= TAU; }
  const n = Math.max(8, Math.ceil(Math.abs(sweep) / (Math.PI / 48)));
  const vx = -my * ratio, vy = mx * ratio;
  const out = [];
  for (let i = 0; i <= n; i++) {
    const t = t0 + sweep * i / n, c = Math.cos(t), s = Math.sin(t);
    out.push(cx + mx * c + vx * s, cy + my * c + vy * s);
  }
  return out;
}

// NURBS 求值（de Boor）
function nurbs(ctrl, knots, degree, weights, segs) {
  const n = ctrl.length;
  if (n < 2) return ctrl.flatMap((p) => [p.x, p.y]);
  let p = Math.min(degree || 3, n - 1);
  let U = knots && knots.length === n + p + 1 ? knots : null;
  if (!U) { // 生成 clamped 均匀节点
    U = [];
    for (let i = 0; i <= p; i++) U.push(0);
    for (let i = 1; i < n - p; i++) U.push(i / (n - p));
    for (let i = 0; i <= p; i++) U.push(1);
  }
  const w = weights && weights.length === n ? weights : null;
  const u0 = U[p], u1 = U[n];
  const out = [];
  const N = Math.max(segs, n * 8);
  for (let s = 0; s <= N; s++) {
    let u = u0 + (u1 - u0) * s / N;
    if (s === N) u = u1 - 1e-10 * (u1 - u0);
    let k = p;
    while (k < n - 1 && u >= U[k + 1]) k++;
    const dx = [], dy = [], dw = [];
    for (let j = 0; j <= p; j++) {
      const P = ctrl[k - p + j];
      const wt = w ? w[k - p + j] : 1;
      dx[j] = P.x * wt; dy[j] = P.y * wt; dw[j] = wt;
    }
    for (let r = 1; r <= p; r++) {
      for (let j = p; j >= r; j--) {
        const i = k - p + j;
        const den = U[i + p - r + 1] - U[i];
        const a = den === 0 ? 0 : (u - U[i]) / den;
        dx[j] = (1 - a) * dx[j - 1] + a * dx[j];
        dy[j] = (1 - a) * dy[j - 1] + a * dy[j];
        dw[j] = (1 - a) * dw[j - 1] + a * dw[j];
      }
    }
    out.push(dx[p] / dw[p], dy[p] / dw[p]);
  }
  return out;
}
// 拟合点样条：Catmull-Rom 近似
function catmull(pts, closed) {
  const n = pts.length;
  if (n < 3) return pts.flatMap((p) => [p.x, p.y]);
  const out = [];
  const P = (i) => closed ? pts[(i + n) % n] : pts[Math.max(0, Math.min(n - 1, i))];
  const last = closed ? n : n - 1;
  for (let i = 0; i < last; i++) {
    const p0 = P(i - 1), p1 = P(i), p2 = P(i + 1), p3 = P(i + 2);
    for (let s = 0; s < 12; s++) {
      const t = s / 12, t2 = t * t, t3 = t2 * t;
      out.push(
        0.5 * (2 * p1.x + (-p0.x + p2.x) * t + (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 + (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3),
        0.5 * (2 * p1.y + (-p0.y + p2.y) * t + (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 + (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3),
      );
    }
  }
  const e = closed ? pts[0] : pts[n - 1];
  out.push(e.x, e.y);
  return out;
}

function signedArea(r) {
  let a = 0;
  for (let i = 0, n = r.length; i < n; i += 2) {
    const j = (i + 2) % n;
    a += r[i] * r[j + 1] - r[j] * r[i + 1];
  }
  return a / 2;
}
function pointInRing(x, y, r) {
  let inside = false;
  for (let i = 0, n = r.length, j = n - 2; i < n; j = i, i += 2) {
    const xi = r[i], yi = r[i + 1], xj = r[j], yj = r[j + 1];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
// 为了在同一批次中用 nonzero 规则正确填充，按嵌套深度统一方向（外环逆时针、洞顺时针）
function orientRings(rings) {
  if (rings.length === 1) {
    if (signedArea(rings[0]) < 0) return [reverseRing(rings[0])];
    return rings;
  }
  return rings.map((r, i) => {
    let depth = 0;
    const x = r[0], y = r[1];
    for (let j = 0; j < rings.length; j++) if (j !== i && pointInRing(x, y, rings[j])) depth++;
    const ccw = signedArea(r) > 0;
    return (depth % 2 === 0) === ccw ? r : reverseRing(r);
  });
}
function reverseRing(r) {
  const o = new Array(r.length);
  for (let i = 0, n = r.length; i < n; i += 2) { o[n - 2 - i] = r[i]; o[n - 1 - i] = r[i + 1]; }
  return o;
}

// ---------- 场景构建 ----------
export function buildScene(db, options = {}) {
  const warn = new Set();
  const stats = { entities: 0, unsupported: {}, proxies: {} };
  const header = db.header || {};
  const LTSCALE = header.LTSCALE > 0 ? header.LTSCALE : 1;

  // 图层
  const layers = [];
  const layerIdx = new Map();
  const addLayer = (name, l = {}) => {
    const ci = l.colorIndex ?? 7;
    const aci = Math.abs(ci) || 7;
    const color = aci === 7 ? FG : ACI[aci] ?? FG;
    const idx = layers.length;
    layers.push({
      name, color, aci,
      on: !(l.off || ci < 0),
      frozen: !!l.frozen,
      locked: !!l.locked,
      ltype: l.lineType || 'Continuous',
      count: 0,
    });
    layerIdx.set(name, idx);
    layerIdx.set(name.toUpperCase(), idx);
    return idx;
  };
  for (const l of db.tables?.LAYER?.entries || []) if (l && l.name != null && !layerIdx.has(l.name)) addLayer(l.name, l);
  if (!layerIdx.has('0')) addLayer('0', {});
  const L0 = layerIdx.get('0');
  const getLayer = (name) => {
    if (name == null || name === '') return L0;
    let i = layerIdx.get(name);
    if (i === undefined) i = layerIdx.get(String(name).toUpperCase());
    if (i === undefined) i = addLayer(String(name), {});
    return i;
  };

  // 线型
  const ltypes = new Map();
  for (const lt of db.tables?.LTYPE?.entries || []) {
    const pat = (lt.pattern || []).map((p) => typeof p === 'number' ? p : (p.elementLength ?? p.length ?? 0));
    if (pat.length >= 2 && pat.some((v) => v < 0)) ltypes.set(String(lt.name).toUpperCase(), pat);
  }

  // 块
  const blocks = new Map();
  const blocksByHandle = new Map();
  for (const b of db.tables?.BLOCK_RECORD?.entries || []) {
    if (!b) continue;
    blocks.set(b.name, b);
    blocks.set(String(b.name).toUpperCase(), b);
    if (b.handle) blocksByHandle.set(String(b.handle).toUpperCase(), b);
  }
  const getBlock = (name) => blocks.get(name) || blocks.get(String(name).toUpperCase());

  // 标注样式（箭头大小）
  const dimStyles = new Map();
  for (const d of db.tables?.DIMSTYLE?.entries || []) dimStyles.set(String(d.name).toUpperCase(), d);
  const dimAsz = (name) => {
    const d = dimStyles.get(String(name || 'STANDARD').toUpperCase());
    const sc = (d?.DIMSCALE > 0 ? d.DIMSCALE : header.DIMSCALE > 0 ? header.DIMSCALE : 1);
    return (d?.DIMASZ ?? header.DIMASZ ?? 2.5) * sc;
  };

  // 文字样式
  const styles = new Map();
  for (const s of db.tables?.STYLE?.entries || []) {
    styles.set(String(s.name).toUpperCase(), s);
  }
  const styleInfo = (name) => {
    const s = styles.get(String(name || 'STANDARD').toUpperCase());
    if (!s) return { font: null, wf: 1, obl: 0 };
    let font = s.font || '';
    if (/\.shx$/i.test(font) || !font) font = (s.bigFont && !/\.shx$/i.test(s.bigFont)) ? s.bigFont : (s.font || '');
    // TrueType 样式名通常就是字体族名（如 “宋体”、“仿宋_GB2312”）
    return { font: font || s.name, wf: s.widthFactor > 0 ? s.widthFactor : 1, obl: s.obliqueAngle || 0 };
  };

  // 输出容器
  const batches = new Map();
  const texts = [];
  let pointCount = 0;
  let overflow = false;

  const batch = (layersKey, color, kind, dash, width, alpha) => {
    const key = layersKey + '|' + color + '|' + kind + '|' + (dash ? dash.join(',') : '') + '|' + (width || 0) + '|' + (alpha || 1);
    let b = batches.get(key);
    if (!b) {
      b = { layers: layersKey.split(',').map(Number), color, kind, dash, width: width || 0, alpha: alpha || 1, pts: [], lens: [], items: kind === 'f' ? [] : null };
      batches.set(key, b);
    }
    return b;
  };
  const addPoly = (ctx, st, pts, closed, m = ctx.m) => {
    if (overflow || pts.length < 4) return;
    const b = batch(st.lk, st.color, 'l', st.dash, st.width);
    const n = pts.length / 2;
    const P = b.pts;
    const id = isId(m);
    for (let i = 0; i < pts.length; i += 2) {
      if (id) P.push(pts[i], pts[i + 1]);
      else { const q = ap(m, pts[i], pts[i + 1]); P.push(q[0], q[1]); }
    }
    let len = n;
    if (closed) { P.push(P[P.length - n * 2], P[P.length - n * 2 + 1]); len++; }
    b.lens.push(len);
    pointCount += len;
    if (pointCount > MAX_POINTS) { overflow = true; warn.add('图纸过大，已截断部分图元'); }
  };
  const addFill = (ctx, st, rings, m = ctx.m, alpha = 1, kind = 'f') => {
    if (overflow) return;
    rings = rings.filter((r) => r.length >= 6);
    if (!rings.length) return;
    const tr = isId(m) ? rings : rings.map((r) => { const o = new Array(r.length); for (let i = 0; i < r.length; i += 2) { const q = ap(m, r[i], r[i + 1]); o[i] = q[0]; o[i + 1] = q[1]; } return o; });
    const oriented = kind === 'w' ? tr : orientRings(tr);
    const b = batch(st.lk, kind === 'w' ? 0 : st.color, kind === 'w' ? 'w' : 'f', null, 0, alpha);
    for (const r of oriented) { for (const v of r) b.pts.push(v); b.lens.push(r.length / 2); pointCount += r.length / 2; }
  };
  const addPoint = (ctx, st, x, y) => {
    const b = batch(st.lk, st.color, 'p', null, 0);
    const q = ap(ctx.m, x, y);
    b.pts.push(q[0], q[1]); b.lens.push(1);
  };

  // 样式解析：图层集合 + 颜色 + 线型
  function style(e, ctx) {
    const li = getLayer(e.layer);
    let lset;
    if (li === L0 && ctx.depth > 0) lset = ctx.layers;
    else if (ctx.layers.length === 0) lset = [li];
    else if (ctx.layers.includes(li)) lset = ctx.layers;
    else lset = [...ctx.layers, li].sort((a, b) => a - b);
    if (lset.length === 0) lset = [L0];
    // 颜色
    let color;
    const ci = e.colorIndex;
    if (e.color != null && e.color > 0 && e.color !== 0xffffff && ci !== 0 && ci !== 256) color = e.color & 0xffffff; // 真彩色
    else if (ci === 0) color = ctx.bb;
    else if (ci == null || ci === 256 || ci < 0 || ci > 256) color = (li === L0 && ctx.depth > 0) ? ctx.bl : layers[li].color;
    else if (ci === 7) color = FG;
    else color = ACI[ci] ?? FG;
    // 线型
    let lt = e.lineType;
    if (!lt || /^bylayer$/i.test(lt)) lt = (li === L0 && ctx.depth > 0) ? ctx.blLt : layers[li].ltype;
    else if (/^byblock$/i.test(lt)) lt = ctx.bbLt;
    let dash = null;
    const pat = lt ? ltypes.get(String(lt).toUpperCase()) : null;
    if (pat) {
      const s = (e.lineTypeScale > 0 ? e.lineTypeScale : 1) * LTSCALE * ctx.ltScale;
      dash = pat.map((v) => Math.abs(v) < 1e-9 ? 0 : Math.abs(v) * s);
      // setLineDash 需要 [实, 虚, 实, 虚...]，CAD 中负值为空白
      const norm = [];
      for (const v of pat) {
        const len = Math.abs(v) * s;
        const isGap = v < 0;
        const wantGap = norm.length % 2 === 1;
        if (isGap !== wantGap) norm.push(0);
        norm.push(v === 0 ? Math.max(len, 1e-6) : len);
      }
      if (norm.length % 2 === 1) norm.push(0);
      dash = norm.map((v) => +v.toPrecision(6));
      if (!dash.some((v, i) => i % 2 === 1 && v > 0)) dash = null;
    }
    const lk = lset.join(',');
    for (const l of lset) layers[l].count++;
    return { lk, lset, color, dash, li, lt };
  }

  // ---------- 实体处理 ----------
  function entity(e, ctx) {
    if (!e || e.isVisible === false) return;
    stats.entities++;
    try {
      const fn = HANDLERS[e.type];
      if (fn) fn(e, ctx);
      else stats.unsupported[e.type] = (stats.unsupported[e.type] || 0) + 1;
    } catch (err) {
      warn.add('部分图元解析失败：' + e.type);
    }
  }

  const ocsM = (ctx, e, elev = 0) => {
    const o = ocs(e.extrusionDirection, elev);
    return o === I ? ctx.m : mul(ctx.m, o);
  };

  function insertBlock(e, ctx, blk, m, st, attribs) {
    if (ctx.depth >= MAX_DEPTH || ctx.stack.includes(blk)) return;
    const child = {
      m, depth: ctx.depth + 1, stack: [...ctx.stack, blk],
      layers: st.lset,
      bl: st.li === L0 && ctx.depth > 0 ? ctx.bl : layers[st.li].color,
      bb: st.color,
      blLt: st.li === L0 && ctx.depth > 0 ? ctx.blLt : layers[st.li].ltype,
      bbLt: st.lt,
      ltScale: ctx.ltScale,
    };
    for (const ce of blk.entities || []) {
      if (ce.type === 'ATTDEF' || ce.type === 'VIEWPORT') continue;
      if (ce.type === 'ATTRIB' && ownedAttribs.has(ce.handle)) continue;
      entity(ce, child);
    }
  }

  function textItem(ctx, st, o) {
    texts.push({ ...o, lk: st.lk, color: st.color });
  }

  function addText(e, ctx, st, t) {
    // t: DwgTextBase
    if (!t || !t.text) return;
    const s = decodeTextCodes(t.text);
    if (!s.trim()) return;
    const h = t.textHeight > 0 ? t.textHeight : 2.5;
    const si = styleInfo(t.styleName);
    const wf = t.xScale > 0 ? t.xScale : si.wf;
    const m = ocsM(ctx, t);
    let ha = t.halign || 0, va = t.valign || 0;
    const sp = t.startPoint || { x: 0, y: 0 }, epRaw = t.endPoint;
    const epValid = epRaw && (epRaw.x !== 0 || epRaw.y !== 0 || (sp.x === 0 && sp.y === 0));
    let p = (ha === 0 && va === 0) || !epValid ? sp : epRaw;
    let r = t.rotation || 0;
    let fit = 0;
    if ((ha === 3 || ha === 5) && epValid) {
      const dx = epRaw.x - sp.x, dy = epRaw.y - sp.y;
      r = Math.atan2(dy, dx);
      fit = Math.hypot(dx, dy) / (h * wf);
      p = sp; ha = 0; va = 0;
      if (t.halign === 3) fit = -fit; // 负数：同时缩放高度
    }
    const obl = t.obliqueAngle || si.obl || 0;
    const c = Math.cos(r), sn = Math.sin(r);
    let ux = c * h * wf, uy = sn * h * wf;
    let vx = -sn * h, vy = c * h;
    if (obl) { const k = Math.tan(obl); vx += c * h * k; vy += sn * h * k; }
    const gf = t.generationFlag || 0;
    if (gf & 2) { ux = -ux; uy = -uy; }
    if (gf & 4) { vx = -vx; vy = -vy; }
    const P = ap(m, p.x, p.y), U = av(m, ux, uy), V = av(m, vx, vy);
    textItem(ctx, st, { k: 't', p: P, u: U, v: V, s, ha: ha === 4 ? 1 : ha, va: ha === 4 ? 2 : va, fit, font: si.font });
  }

  function addMText(e, ctx, st, mt) {
    const text = mt.text;
    if (!text) return;
    const h = mt.textHeight > 0 ? mt.textHeight : 2.5;
    const si = styleInfo(mt.styleName);
    const paras = parseMText(text);
    if (!paras.some((p) => p.some((r) => r.t.trim()))) return;
    let dx = mt.direction?.x, dy = mt.direction?.y;
    if (!dx && !dy || (Math.hypot(dx, dy) < 1e-9)) { dx = Math.cos(mt.rotation || 0); dy = Math.sin(mt.rotation || 0); }
    else { const l = Math.hypot(dx, dy); dx /= l; dy /= l; }
    let m = ctx.m;
    const ez = mt.extrusionDirection?.z;
    let vxs = 1;
    if (ez != null && ez < 0) vxs = -1;
    const ip = mt.insertionPoint || { x: 0, y: 0 };
    const P = ap(m, ip.x, ip.y);
    const U = av(m, dx * h * si.wf, dy * h * si.wf);
    const V = av(m, -dy * h * vxs, dx * h * vxs);
    textItem(ctx, st, {
      k: 'm', p: P, u: U, v: V, paras, att: mt.attachmentPoint || 1,
      w: mt.rectWidth > 0 ? mt.rectWidth / (h * si.wf) : 0,
      ls: mt.lineSpacing > 0 ? mt.lineSpacing : 1, h, font: si.font,
    });
  }

  function arrow(ctx, st, x1, y1, x2, y2, size) {
    // 在 (x1,y1) 处画指向 (x1,y1)、来自 (x2,y2) 方向的实心箭头
    const d = Math.hypot(x2 - x1, y2 - y1);
    if (d < 1e-9 || !(size > 0)) return;
    size = Math.min(size, d * 0.5);
    const ux = (x2 - x1) / d, uy = (y2 - y1) / d;
    const bx = x1 + ux * size, by = y1 + uy * size;
    const w = size / 6;
    addFill(ctx, st, [[x1, y1, bx - uy * w, by + ux * w, bx + uy * w, by - ux * w]]);
  }

  // 填充边界 -> 环（OCS 坐标）
  function hatchRings(e) {
    const rings = [];
    for (const bp of e.boundaryPaths || []) {
      const pts = [];
      if (bp.vertices) {
        const vs = bp.vertices;
        if (!vs.length) continue;
        pts.push(vs[0].x, vs[0].y);
        const n = vs.length;
        const last = bp.isClosed || true ? n : n - 1;
        for (let i = 0; i < last; i++) {
          const a = vs[i], b = vs[(i + 1) % n];
          if (i === n - 1 && Math.abs(a.x - b.x) < 1e-12 && Math.abs(a.y - b.y) < 1e-12) break;
          if (a.bulge) bulgeArc(pts, a.x, a.y, b.x, b.y, a.bulge);
          else pts.push(b.x, b.y);
        }
      } else if (bp.edges) {
        for (const ed of bp.edges) {
          let seg = null;
          switch (ed.type) {
            case 1: seg = [ed.start.x, ed.start.y, ed.end.x, ed.end.y]; break;
            case 2: {
              const ccw = ed.isCCW !== false && ed.isCCW !== 0;
              seg = ccw ? arcPts(ed.center.x, ed.center.y, ed.radius, ed.startAngle, ed.endAngle, true)
                : arcPts(ed.center.x, ed.center.y, ed.radius, -ed.startAngle, -ed.endAngle, false);
              break;
            }
            case 3: {
              const ccw = ed.isCCW !== false && ed.isCCW !== 0;
              const mx = ed.end.x, my = ed.end.y;
              seg = ccw ? ellipsePts(ed.center.x, ed.center.y, mx, my, ed.lengthOfMinorAxis, ed.startAngle, ed.endAngle, true)
                : ellipsePts(ed.center.x, ed.center.y, mx, my, ed.lengthOfMinorAxis, -ed.startAngle, -ed.endAngle, false);
              break;
            }
            case 4: {
              const cps = ed.controlPoints || [];
              if (cps.length >= 2) seg = nurbs(cps, ed.knots, ed.degree, cps.some((c) => c.weight != null) ? cps.map((c) => c.weight ?? 1) : null, 32);
              else if (ed.fitDatum?.length) seg = catmull(ed.fitDatum, false);
              break;
            }
          }
          if (!seg || seg.length < 2) continue;
          // 与上一段首尾衔接
          if (pts.length >= 2) {
            const lx = pts[pts.length - 2], ly = pts[pts.length - 1];
            const sx = seg[0], sy = seg[1], ex = seg[seg.length - 2], ey = seg[seg.length - 1];
            const ds = Math.hypot(sx - lx, sy - ly), de = Math.hypot(ex - lx, ey - ly);
            if (de < ds * 0.5) { // 反向
              const r = []; for (let i = seg.length - 2; i >= 0; i -= 2) r.push(seg[i], seg[i + 1]); seg = r;
            }
            if (Math.hypot(seg[0] - lx, seg[1] - ly) < 1e-9) seg = seg.slice(2);
          }
          for (const v of seg) pts.push(v);
        }
      }
      if (pts.length >= 6) {
        // 去掉重复的闭合点
        const n = pts.length;
        if (Math.abs(pts[0] - pts[n - 2]) < 1e-9 && Math.abs(pts[1] - pts[n - 1]) < 1e-9) pts.length = n - 2;
        if (pts.length >= 6) rings.push(pts);
      }
    }
    return rings;
  }

  function hatchPattern(ctx, st, e, rings, m) {
    const lines = e.definitionLines || [];
    if (!lines.length) return false;
    let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
    for (const r of rings) for (let i = 0; i < r.length; i += 2) {
      if (r[i] < minx) minx = r[i]; if (r[i] > maxx) maxx = r[i];
      if (r[i + 1] < miny) miny = r[i + 1]; if (r[i + 1] > maxy) maxy = r[i + 1];
    }
    const corners = [[minx, miny], [maxx, miny], [maxx, maxy], [minx, maxy]];
    // 预计算总线数，过密则退化为浅色填充
    let total = 0;
    const plans = [];
    for (const dl of lines) {
      const a = dl.angle || 0;
      const ux = Math.cos(a), uy = Math.sin(a), nx = -uy, ny = ux;
      const ox = dl.offset?.x || 0, oy = dl.offset?.y || 0;
      const d = ox * nx + oy * ny;
      if (Math.abs(d) < 1e-9) continue;
      const bx = dl.base?.x || 0, by = dl.base?.y || 0;
      let tmin = Infinity, tmax = -Infinity;
      for (const [cx, cy] of corners) { const t = ((cx - bx) * nx + (cy - by) * ny) / d; if (t < tmin) tmin = t; if (t > tmax) tmax = t; }
      const k0 = Math.floor(tmin), k1 = Math.ceil(tmax);
      total += k1 - k0 + 1;
      plans.push({ ux, uy, ox, oy, bx, by, k0, k1, dash: dl.dashLengths || [] });
    }
    if (!plans.length) return false;
    if (total > 6000) return 'dense';
    const segs = [];
    let segBudget = 300000;
    for (const pl of plans) {
      const dashes = pl.dash;
      const L = dashes.reduce((s, v) => s + Math.abs(v), 0);
      for (let k = pl.k0; k <= pl.k1; k++) {
        const px = pl.bx + k * pl.ox, py = pl.by + k * pl.oy;
        const ts = [];
        for (const r of rings) {
          for (let i = 0, n = r.length; i < n; i += 2) {
            const ax = r[i], ay = r[i + 1], cx = r[(i + 2) % n], cy = r[(i + 3) % n];
            const ex = cx - ax, ey = cy - ay;
            const den = pl.ux * ey - pl.uy * ex;
            if (Math.abs(den) < 1e-14) continue;
            const wx = ax - px, wy = ay - py;
            const t = (wx * ey - wy * ex) / den;
            const s = (wx * pl.uy - wy * pl.ux) / den;
            if (s >= 0 && s < 1) ts.push(t);
          }
        }
        if (ts.length < 2) continue;
        ts.sort((a, b) => a - b);
        for (let i = 0; i + 1 < ts.length; i += 2) {
          const t0 = ts[i], t1 = ts[i + 1];
          if (t1 - t0 < 1e-12) continue;
          if (!dashes.length || L < 1e-12 || (t1 - t0) / L > 2000 || segBudget <= 0) {
            segs.push(px + pl.ux * t0, py + pl.uy * t0, px + pl.ux * t1, py + pl.uy * t1);
            segBudget--;
            continue;
          }
          let t = Math.floor(t0 / L) * L;
          while (t < t1 && segBudget > 0) {
            for (const dv of dashes) {
              const len = Math.abs(dv);
              const a = t, b = t + len;
              if (dv >= 0) {
                const s0 = Math.max(a, t0), s1 = Math.min(dv === 0 ? a + L * 0.002 : b, t1);
                if (s1 > s0 || (dv === 0 && a >= t0 && a <= t1)) {
                  const e1 = dv === 0 ? a + L * 0.002 : s1;
                  segs.push(px + pl.ux * s0, py + pl.uy * s0, px + pl.ux * e1, py + pl.uy * e1);
                  segBudget--;
                }
              }
              t = b;
              if (t >= t1) break;
            }
          }
        }
      }
    }
    for (let i = 0; i < segs.length; i += 4) addPoly(ctx, { ...st, dash: null }, [segs[i], segs[i + 1], segs[i + 2], segs[i + 3]], false, m);
    return true;
  }

  const HANDLERS = {
    LINE(e, ctx) {
      const st = style(e, ctx);
      const a = e.startPoint, b = e.endPoint;
      addPoly(ctx, st, [a.x, a.y, b.x, b.y], false);
    },
    XLINE(e, ctx) { infinite(e, ctx, true); },
    RAY(e, ctx) { infinite(e, ctx, false); },
    CIRCLE(e, ctx) {
      const st = style(e, ctx);
      const m = ocsM(ctx, e);
      const pts = arcPts(e.center.x, e.center.y, e.radius, 0, TAU, true);
      addPoly(ctx, st, pts, false, m);
    },
    ARC(e, ctx) {
      const st = style(e, ctx);
      const m = ocsM(ctx, e);
      addPoly(ctx, st, arcPts(e.center.x, e.center.y, e.radius, e.startAngle, e.endAngle, true), false, m);
    },
    ELLIPSE(e, ctx) {
      const st = style(e, ctx);
      const c = e.center, ma = e.majorAxisEndPoint;
      let pts = ellipsePts(c.x, c.y, ma.x, ma.y, e.axisRatio, e.startAngle ?? 0, e.endAngle ?? TAU, true);
      if ((e.extrusionDirection?.z ?? 1) < 0) {
        // 法向为 -Z 时参数方向相反：在 XY 平面上相当于沿长轴镜像
        pts = ellipseMirror(c, ma, e.axisRatio, e.startAngle ?? 0, e.endAngle ?? TAU);
      }
      addPoly(ctx, st, pts, false);
    },
    LWPOLYLINE(e, ctx) {
      const st = style(e, ctx);
      const vs = e.vertices || [];
      if (!vs.length) return;
      const m = ocsM(ctx, e, e.elevation || 0);
      const closed = (e.flag & 1) === 1;
      const pts = [vs[0].x, vs[0].y];
      const n = vs.length;
      const segN = closed ? n : n - 1;
      for (let i = 0; i < segN; i++) {
        const a = vs[i], b = vs[(i + 1) % n];
        if (a.bulge) bulgeArc(pts, a.x, a.y, b.x, b.y, a.bulge); else pts.push(b.x, b.y);
      }
      if (pts.length === 2) pts.push(pts[0], pts[1]);
      let w = e.constantWidth || 0;
      if (!w && vs.some((v) => v.startWidth > 0 || v.endWidth > 0)) {
        w = Math.max(...vs.map((v) => Math.max(v.startWidth || 0, v.endWidth || 0)));
      }
      if (w > 0) {
        const s = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
        addPoly(ctx, { ...st, width: +(w * s).toPrecision(6) }, pts, false, m);
      } else addPoly(ctx, st, pts, false, m);
    },
    POLYLINE2D(e, ctx) { polyline(e, ctx, true); },
    POLYLINE3D(e, ctx) { polyline(e, ctx, false); },
    POLYLINE_PFACE(e, ctx) { polyface(e, ctx); },
    POLYLINE_MESH(e, ctx) { polyline(e, ctx, false); },
    SPLINE(e, ctx) {
      const st = style(e, ctx);
      const closed = (e.flag & 1) === 1;
      let pts;
      if (e.controlPoints?.length >= 2) pts = nurbs(e.controlPoints, e.knots, e.degree, e.weights, 64);
      else if (e.fitPoints?.length >= 2) pts = catmull(e.fitPoints, closed);
      else return;
      addPoly(ctx, st, pts, false);
    },
    POINT(e, ctx) { const st = style(e, ctx); addPoint(ctx, st, e.position.x, e.position.y); },
    SOLID(e, ctx) { solid(e, ctx); },
    TRACE(e, ctx) { solid(e, ctx); },
    '3DFACE'(e, ctx) {
      const st = style(e, ctx);
      const c = [e.corner1, e.corner2, e.corner3, e.corner4 || e.corner3];
      const f = e.flag || 0;
      for (let i = 0; i < 4; i++) {
        if (f & (1 << i)) continue;
        const a = c[i], b = c[(i + 1) % 4];
        if (a && b && (a.x !== b.x || a.y !== b.y)) addPoly(ctx, st, [a.x, a.y, b.x, b.y], false);
      }
    },
    TEXT(e, ctx) { const st = style(e, ctx); addText(e, ctx, st, e); },
    ATTDEF(e, ctx) {
      if (ctx.depth > 0) return;
      const st = style(e, ctx);
      addText(e, ctx, st, { ...e.text, text: e.tag || e.text?.text });
    },
    MTEXT(e, ctx) { const st = style(e, ctx); addMText(e, ctx, st, e); },
    INSERT(e, ctx) {
      const st = style(e, ctx);
      const blk = getBlock(e.name);
      if (blk) {
        const bp = blk.basePoint || { x: 0, y: 0 };
        const o = ocs(e.extrusionDirection);
        const sx = e.xScale || 1, sy = e.yScale || 1;
        const cols = Math.max(1, e.columnCount || 1), rows = Math.max(1, e.rowCount || 1);
        const ip = e.insertionPoint;
        for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
          let m = mul(ctx.m, o);
          m = mul(m, tr(ip.x, ip.y));
          m = mul(m, rot(e.rotation || 0));
          if (rows > 1 || cols > 1) m = mul(m, tr(c * (e.columnSpacing || 0), r * (e.rowSpacing || 0)));
          m = mul(m, scl(sx, sy));
          m = mul(m, tr(-bp.x, -bp.y));
          insertBlock(e, ctx, blk, m, st);
          if (overflow) return;
        }
      }
      for (const a of e.attribs || []) {
        if ((a.flags & 1) === 1) continue;
        entity(a, ctx);
      }
    },
    ATTRIB(e, ctx) {
      if ((e.flags & 1) === 1) return;
      const st = style(e, ctx);
      if (e.mtext && e.mtext.text) addMText(e, ctx, st, e.mtext);
      else addText(e, ctx, st, e.text);
    },
    DIMENSION(e, ctx) {
      const st = style(e, ctx);
      const blk = e.name ? getBlock(e.name) : null;
      if (blk && (blk.entities || []).length) {
        const ip = e.insertionPoint || { x: 0, y: 0 };
        let m = ctx.m;
        if (ip.x || ip.y) m = mul(m, tr(ip.x, ip.y));
        insertBlock(e, ctx, blk, m, st);
      } else if (e.textPoint && (e.measurement != null || e.text)) {
        // 没有标注块时：只显示测量值文字
        const val = e.text && e.text !== '<>' ? e.text.replace('<>', fmtNum(e.measurement)) : fmtNum(e.measurement);
        const h = dimAsz(e.styleName);
        addText(e, ctx, st, { text: val, startPoint: e.textPoint, endPoint: e.textPoint, textHeight: h, rotation: e.textRotation || 0, halign: 1, valign: 2 });
      }
    },
    LEADER(e, ctx) {
      const st = style(e, ctx);
      const vs = e.vertices || [];
      if (vs.length < 2) return;
      addPoly(ctx, st, vs.flatMap((v) => [v.x, v.y]), false);
      if (e.isArrowheadEnabled !== false) arrow(ctx, st, vs[0].x, vs[0].y, vs[1].x, vs[1].y, dimAsz(e.styleName));
    },
    MULTILEADER(e, ctx) {
      const st = style(e, ctx);
      const size = e.arrowheadSize > 0 ? e.arrowheadSize : 0;
      for (const sec of e.leaderSections || []) {
        const lp = sec.lastLeaderLinePoint;
        for (const ln of sec.leaderLines || []) {
          const vs = [...(ln.vertices || [])];
          if (lp) vs.push(lp);
          if (vs.length >= 2) {
            addPoly(ctx, st, vs.flatMap((v) => [v.x, v.y]), false);
            if (size) arrow(ctx, st, vs[0].x, vs[0].y, vs[1].x, vs[1].y, size);
          }
        }
        if (lp && sec.doglegVector && e.doglegEnabled !== false) {
          const dl = sec.doglegLength ?? e.doglegLength ?? 0;
          if (dl > 0) addPoly(ctx, st, [lp.x, lp.y, lp.x + sec.doglegVector.x * dl, lp.y + sec.doglegVector.y * dl], false);
        }
      }
      if (e.hasMText !== false && e.textContent && e.textAnchor) {
        const d = e.textDirection || { x: 1, y: 0 };
        addMText(e, ctx, st, {
          text: e.textContent, textHeight: e.textHeight || 2.5, insertionPoint: e.textAnchor,
          direction: d, attachmentPoint: e.textAttachmentPoint || 1, rectWidth: e.textWidth || 0,
          lineSpacing: e.textLineSpacingFactor || 1,
        });
      }
      if (e.hasBlock && e.blockContent?.blockContentId) {
        const blk = blocksByHandle.get(String(e.blockContent.blockContentId).toUpperCase());
        const tm = e.blockContent.transformationMatrix;
        if (blk && tm && tm.length >= 16) insertBlock(e, ctx, blk, mul(ctx.m, [tm[0], tm[4], tm[1], tm[5], tm[3], tm[7]]), st);
      }
    },
    HATCH(e, ctx) {
      const st = style(e, ctx);
      const m = ocsM(ctx, e);
      const rings = hatchRings(e);
      if (!rings.length) return;
      if (e.solidFill === 1 || e.gradientFlag === 1) {
        let color = st.color;
        if (e.gradientFlag === 1 && e.gradientColors?.length) {
          const g = e.gradientColors[0];
          if (g.rgb != null) color = g.rgb & 0xffffff;
        }
        addFill(ctx, { ...st, color }, rings, m, e.gradientFlag === 1 ? 0.6 : 1);
        return;
      }
      const r = hatchPattern(ctx, st, e, rings, m);
      if (r === 'dense') addFill(ctx, st, rings, m, 0.35);
      else if (!r) addFill(ctx, st, rings, m, 0.35);
    },
    MPOLYGON(e, ctx) { HANDLERS.HATCH(e, ctx); },
    WIPEOUT(e, ctx) {
      const st = style(e, ctx);
      const bp = e.clippingBoundaryPath || [];
      if (bp.length < 2) return;
      let path = bp;
      if (bp.length === 2) path = [bp[0], { x: bp[1].x, y: bp[0].y }, bp[1], { x: bp[0].x, y: bp[1].y }];
      addFill(ctx, st, [wipeoutRing(e, path)], ctx.m, 1, 'w');
    },
    IMAGE(e, ctx) {
      const st = style(e, ctx);
      const u = e.uPixel, v = e.vPixel, p = e.position, sz = e.imageSize || { x: 1, y: 1 };
      if (!u || !v || !p) return;
      const W = sz.x, H = sz.y;
      const pts = [p.x, p.y, p.x + u.x * W, p.y + u.y * W, p.x + u.x * W + v.x * H, p.y + u.y * W + v.y * H, p.x + v.x * H, p.y + v.y * H];
      addPoly(ctx, st, pts, true);
      warn.add('图纸包含外部光栅图片（仅显示边框）');
    },
    MLINE(e, ctx) {
      const st = style(e, ctx);
      const vs = e.vertices || [];
      if (vs.length < 2) return;
      const nl = vs[0].lines?.length || e.numberOfLines || 0;
      for (let li = 0; li < nl; li++) {
        const pts = [];
        for (const v of vs) {
          const off = v.lines?.[li]?.segmentParams?.[0] ?? 0;
          pts.push(v.vertex.x + v.miterDirection.x * off, v.vertex.y + v.miterDirection.y * off);
        }
        addPoly(ctx, st, pts, (e.flags & 2) === 2);
      }
    },
    ACAD_TABLE(e, ctx) {
      const st = style(e, ctx);
      const blk = e.blockRecordHandle ? blocksByHandle.get(String(e.blockRecordHandle).toUpperCase()) : null;
      if (blk) insertBlock(e, ctx, blk, ctx.m, st);
      else if (e.name) { const b = getBlock(e.name); if (b) insertBlock(e, ctx, b, ctx.m, st); }
    },
    TOLERANCE(e, ctx) {
      const st = style(e, ctx);
      const t = (e.text || '').replace(/\{\\Fgdt;[^}]*\}/g, '').replace(/%%v/gi, ' | ').replace(/\^J|\n/g, ' ');
      addText(e, ctx, st, { text: t, startPoint: e.insertionPoint, textHeight: dimAsz(e.styleName), rotation: Math.atan2(e.xAxisDirection?.y || 0, e.xAxisDirection?.x || 1) });
    },
    ARC_DIMENSION(e, ctx) { HANDLERS.DIMENSION(e, ctx); },
    LARGE_RADIAL_DIMENSION(e, ctx) { HANDLERS.DIMENSION(e, ctx); },
    PROXY_GRAPHICS(e, ctx) { proxy(e, ctx, e.graphicsBytes); },
    ACAD_PROXY_ENTITY(e, ctx) { if (e.graphicsData) proxy(e, ctx, hexToBytes(e.graphicsData)); },
    VIEWPORT() { /* 由布局处理 */ },
    '3DSOLID'() { stats.unsupported['3D 实体'] = (stats.unsupported['3D 实体'] || 0) + 1; },
    REGION() { stats.unsupported['面域'] = (stats.unsupported['面域'] || 0) + 1; },
    BODY() {},
    OLE2FRAME() {},
    OLEFRAME() {},
  };

  const layerNames = (db.tables?.LAYER?.entries || []).map((l) => l.name);
  function proxy(e, ctx, bytes) {
    const name = e.dxfName || e.originalDxfName || '自定义对象';
    stats.proxies[name] = (stats.proxies[name] || 0) + 1;
    const base = { layer: e.layer, colorIndex: e.colorIndex, color: e.color, lineType: e.lineType, lineTypeScale: e.lineTypeScale };
    const subs = decodeProxyGraphics(bytes, base, layerNames, options.encoding || 'windows-1252');
    for (const s of subs) entity(s, ctx);
  }

  function wipeoutRing(e, path) {
    const u = e.uPixel, v = e.vPixel, p = e.position;
    const H = e.imageSize?.y || 1;
    const ox = p.x + u.x * 0.5 - v.x * 0.5, oy = p.y + u.y * 0.5 - v.y * 0.5;
    // WIPEOUT 的边界点是以图像中心为原点的 -0.5..0.5 归一化坐标（y 向下）
    const centered = path.every((q) => Math.abs(q.x) <= 0.5001 && Math.abs(q.y) <= 0.5001) && path.some((q) => q.x < 0 || q.y < 0);
    const r = [];
    for (const q of path) {
      const x = centered ? q.x + 0.5 : q.x, y = centered ? q.y + 0.5 : q.y;
      const px = centered ? p.x + u.x * x + v.x * (1 - y) : ox + u.x * x + v.x * (H - y);
      const py = centered ? p.y + u.y * x + v.y * (1 - y) : oy + u.y * x + v.y * (H - y);
      r.push(px, py);
    }
    return r;
  }

  function ellipseMirror(c, ma, ratio, t0, t1) {
    // extrusion -Z：等价于 XY 平面中镜像次轴方向
    let sweep = t1 - t0; while (sweep <= 1e-12) sweep += TAU;
    const n = Math.max(8, Math.ceil(sweep / (Math.PI / 48)));
    const vx = ma.y * ratio, vy = -ma.x * ratio;
    const out = [];
    for (let i = 0; i <= n; i++) {
      const t = t0 + sweep * i / n;
      out.push(c.x + ma.x * Math.cos(t) + vx * Math.sin(t), c.y + ma.y * Math.cos(t) + vy * Math.sin(t));
    }
    return out;
  }

  const infinites = [];
  function infinite(e, ctx, both) {
    const st = style(e, ctx);
    const p = ap(ctx.m, e.firstPoint.x, e.firstPoint.y);
    const d = av(ctx.m, e.unitDirection.x, e.unitDirection.y);
    infinites.push({ p, d, both, st });
  }

  function solid(e, ctx) {
    const st = style(e, ctx);
    const m = ocsM(ctx, e);
    const c1 = e.corner1, c2 = e.corner2, c3 = e.corner3, c4 = e.corner4 || e.corner3;
    if (!c1 || !c2 || !c3) return;
    const ring = (c4.x === c3.x && c4.y === c3.y) ? [c1.x, c1.y, c2.x, c2.y, c3.x, c3.y] : [c1.x, c1.y, c2.x, c2.y, c4.x, c4.y, c3.x, c3.y];
    addFill(ctx, st, [ring], m);
  }

  function polyline(e, ctx, is2d) {
    const st = style(e, ctx);
    let vs = (e.vertices || []).filter((v) => !(v.flag & 16)); // 跳过样条控制点
    const fitVs = (e.vertices || []).filter((v) => v.flag & 8);
    if ((e.flag & 4) && fitVs.length >= 2) vs = fitVs;
    if (!vs.length) return;
    if (e.flag & 64) { polyface(e, ctx); return; }
    const m = is2d ? ocsM(ctx, e) : ctx.m;
    const closed = (e.flag & 1) === 1;
    const n = vs.length;
    const pts = [vs[0].x, vs[0].y];
    const segN = closed ? n : n - 1;
    for (let i = 0; i < segN; i++) {
      const a = vs[i], b = vs[(i + 1) % n];
      if (is2d && a.bulge) bulgeArc(pts, a.x, a.y, b.x, b.y, a.bulge); else pts.push(b.x, b.y);
    }
    let w = Math.max(e.startWidth || 0, e.endWidth || 0);
    if (is2d && !w) for (const v of vs) w = Math.max(w, v.startWidth || 0, v.endWidth || 0);
    if (w > 0) {
      const s = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
      addPoly(ctx, { ...st, width: +(w * s).toPrecision(6) }, pts, false, m);
    } else addPoly(ctx, st, pts, false, m);
  }

  function polyface(e, ctx) {
    const st = style(e, ctx);
    const all = e.vertices || [];
    const verts = all.filter((v) => (v.flag & 64) && !(v.flag & 128) || (v.flag & 192) === 192);
    const faces = all.filter((v) => (v.flag & 128) && !(v.flag & 64));
    if (!faces.length) {
      // 退化：直接连线
      if (all.length >= 2) addPoly(ctx, st, all.flatMap((v) => [v.x, v.y]), false);
      return;
    }
    for (const f of faces) {
      const idx = [f.polyfaceIndex0, f.polyfaceIndex1, f.polyfaceIndex2, f.polyfaceIndex3].filter((i) => i);
      for (let i = 0; i < idx.length; i++) {
        const a = idx[i], b = idx[(i + 1) % idx.length];
        if (a < 0) continue; // 不可见边
        const va = verts[Math.abs(a) - 1], vb = verts[Math.abs(b) - 1];
        if (va && vb) addPoly(ctx, st, [va.x, va.y, vb.x, vb.y], false);
      }
    }
  }

  // ---------- 构建模型空间 & 布局 ----------
  const rootCtx = (m = I) => ({ m, depth: 0, stack: [], layers: [], bl: layers[L0].color, bb: FG, blLt: 'Continuous', bbLt: 'Continuous', ltScale: 1 });

  function finalize(extraBounds) {
    const out = [];
    let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
    const sx = [], sy = [];
    for (const b of batches.values()) {
      const P = b.pts;
      for (let i = 0; i < P.length; i += 2) {
        const x = P[i], y = P[i + 1];
        if (!isFinite(x) || !isFinite(y)) continue;
        if (x < minx) minx = x; if (x > maxx) maxx = x;
        if (y < miny) miny = y; if (y > maxy) maxy = y;
        if ((i & 31) === 0) { sx.push(x); sy.push(y); }
      }
    }
    for (const t of texts) {
      const [x, y] = t.p;
      if (!isFinite(x) || !isFinite(y)) continue;
      // 文字的大致范围（局部单位 -> 世界坐标）
      let corners;
      if (t.k === 't') {
        const n = Math.max(1, [...t.s].reduce((a, c) => a + (c.charCodeAt(0) > 0x2e80 ? 1 : 0.6), 0));
        const w = t.fit ? Math.abs(t.fit) : n;
        const x0 = -w * ([0, 0.5, 1][t.ha] || 0);
        corners = [[x0, 0], [x0 + w, 1]];
      } else {
        const lens = t.paras.map((p) => p.reduce((a, r) => a + [...r.t].reduce((b, c) => b + (c.charCodeAt(0) > 0x2e80 ? 1 : 0.6), 0) * (r.h || 1), 0));
        const w = t.w > 0 ? t.w : Math.max(1, ...lens);
        const hgt = t.paras.length * 1.67 * (t.ls || 1);
        const col = (t.att - 1) % 3, row = Math.floor((t.att - 1) / 3);
        const x0 = -w * [0, 0.5, 1][col], y1 = [0, hgt / 2, hgt][row];
        corners = [[x0, y1], [x0 + w, y1 - hgt]];
      }
      for (const [lx, ly] of [[corners[0][0], corners[0][1]], [corners[1][0], corners[0][1]], [corners[0][0], corners[1][1]], [corners[1][0], corners[1][1]]]) {
        const X = x + t.u[0] * lx + t.v[0] * ly, Y = y + t.u[1] * lx + t.v[1] * ly;
        if (!isFinite(X) || !isFinite(Y)) continue;
        if (X < minx) minx = X; if (X > maxx) maxx = X;
        if (Y < miny) miny = Y; if (Y > maxy) maxy = Y;
        sx.push(X); sy.push(Y);
      }
    }
    if (extraBounds) for (const [x, y] of extraBounds) {
      if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y;
    }
    if (!isFinite(minx)) { minx = miny = 0; maxx = maxy = 100; }
    // 稳健范围（去掉离群点），用于“全图”缩放
    let fit = [minx, miny, maxx, maxy];
    if (sx.length > 50) {
      sx.sort((a, b) => a - b); sy.sort((a, b) => a - b);
      const q = (arr, f) => arr[Math.min(arr.length - 1, Math.max(0, Math.floor(arr.length * f)))];
      const tx0 = q(sx, 0.005), tx1 = q(sx, 0.995), ty0 = q(sy, 0.005), ty1 = q(sy, 0.995);
      const w = Math.max(tx1 - tx0, 1e-9), h = Math.max(ty1 - ty0, 1e-9);
      if ((maxx - minx) > w * 20 || (maxy - miny) > h * 20) {
        fit = [Math.max(minx, tx0 - w * 0.15), Math.max(miny, ty0 - h * 0.15), Math.min(maxx, tx1 + w * 0.15), Math.min(maxy, ty1 + h * 0.15)];
      }
    }
    const ox = (fit[0] + fit[2]) / 2, oy = (fit[1] + fit[3]) / 2; // 原点平移，保证 Float32 精度
    // 网格分块，用于视口裁剪
    const G = 16;
    const gx0 = minx, gy0 = miny, gw = Math.max((maxx - minx) / G, 1e-9), gh = Math.max((maxy - miny) / G, 1e-9);
    const transfer = [];
    for (const b of batches.values()) {
      const cells = new Map();
      let off = 0;
      for (const len of b.lens) {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (let i = off; i < off + len * 2; i += 2) {
          const x = b.pts[i], y = b.pts[i + 1];
          if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        }
        // 大跨度图元放到专门的“全局”格子
        const cx = Math.floor(((x0 + x1) / 2 - gx0) / gw), cy = Math.floor(((y0 + y1) / 2 - gy0) / gh);
        const big = (x1 - x0) > gw * 2 || (y1 - y0) > gh * 2;
        const key = big ? -1 : Math.max(0, Math.min(G - 1, cx)) + Math.max(0, Math.min(G - 1, cy)) * G;
        let c = cells.get(key);
        if (!c) { c = { pts: [], lens: [], bb: [Infinity, Infinity, -Infinity, -Infinity] }; cells.set(key, c); }
        for (let i = off; i < off + len * 2; i += 2) c.pts.push(b.pts[i] - ox, b.pts[i + 1] - oy);
        c.lens.push(len);
        if (x0 < c.bb[0]) c.bb[0] = x0; if (y0 < c.bb[1]) c.bb[1] = y0; if (x1 > c.bb[2]) c.bb[2] = x1; if (y1 > c.bb[3]) c.bb[3] = y1;
        off += len * 2;
      }
      for (const c of cells.values()) {
        const pts = new Float32Array(c.pts), lens = new Uint32Array(c.lens);
        transfer.push(pts.buffer, lens.buffer);
        out.push({ layers: b.layers, color: b.color, kind: b.kind, dash: b.dash, width: b.width, alpha: b.alpha, pts, lens, bb: [c.bb[0] - ox, c.bb[1] - oy, c.bb[2] - ox, c.bb[3] - oy] });
      }
    }
    // 绘制顺序：填充/遮罩 -> 线 -> 点（与 CAD 常见显示接近）
    const order = { w: 0, f: 1, l: 2, p: 3 };
    out.sort((a, b) => order[a.kind] - order[b.kind]);
    const txt = texts.map((t) => ({ ...t, p: [t.p[0] - ox, t.p[1] - oy], layers: t.lk.split(',').map(Number) }));
    for (const t of txt) delete t.lk;
    const inf = infinites.map((i) => ({ p: [i.p[0] - ox, i.p[1] - oy], d: i.d, both: i.both, layers: i.st.lset, color: i.st.color, dash: i.st.dash }));
    return {
      origin: [ox, oy], bbox: [minx - ox, miny - oy, maxx - ox, maxy - oy], fit: [fit[0] - ox, fit[1] - oy, fit[2] - ox, fit[3] - oy],
      batches: out, texts: txt, infinites: inf, transfer,
    };
  }

  function resetOutput() { batches.clear(); texts.length = 0; infinites.length = 0; pointCount = 0; overflow = false; }

  // 模型空间
  const msBlock = [...blocks.values()].find((b) => /^\*model_space$/i.test(b.name));
  // db.entities 可能同时包含图纸空间的图元，按所属块过滤
  const paperHandles = new Set([...blocks.values()].filter((b) => /^\*paper_space/i.test(b.name)).map((b) => String(b.handle).toUpperCase()));
  const modelEntities = (db.entities && db.entities.length ? db.entities : msBlock?.entities || [])
    .filter((e) => !paperHandles.has(String(e.ownerBlockRecordSoftId || '').toUpperCase()));
  // INSERT 自带的属性会在 INSERT 中绘制，避免顶层重复
  const ownedAttribs = new Set();
  const collectAttribs = (list) => { for (const e of list || []) if (e.type === 'INSERT') for (const a of e.attribs || []) if (a.handle) ownedAttribs.add(a.handle); };
  collectAttribs(modelEntities);
  for (const b of blocks.values()) collectAttribs(b.entities);
  const ctx0 = rootCtx();
  let k = 0;
  for (const e of modelEntities) {
    if (e.type === 'VIEWPORT') continue;
    if (e.type === 'ATTRIB' && ownedAttribs.has(e.handle)) continue;
    entity(e, ctx0);
    if (overflow) break;
    if (options.onProgress && (++k % 2000 === 0)) options.onProgress(k / modelEntities.length);
  }
  const model = finalize();
  model.name = '模型';
  model.layerCounts = layers.map((l) => l.count);
  for (const l of layers) l.count = 0;

  // 布局（图纸空间）
  const spaces = [model];
  const layoutObjs = db.objects?.LAYOUT || [];
  const paperBlocks = [...new Set([...blocks.values()])].filter((b) => /^\*paper_space/i.test(b.name) && (b.entities || []).length);
  for (const pb of paperBlocks) {
    const lo = layoutObjs.find((l) => pb.layout && String(l.handle).toUpperCase() === String(pb.layout).toUpperCase())
      || layoutObjs.find((l) => String(l.paperSpaceTableId || '').toUpperCase() === String(pb.handle).toUpperCase());
    resetOutput();
    const ctx = rootCtx();
    const vps = [];
    for (const e of pb.entities) {
      if (e.type === 'VIEWPORT') { vps.push(e); continue; }
      if (e.type === 'ATTRIB' && ownedAttribs.has(e.handle)) continue;
      entity(e, ctx);
    }
    const viewports = [];
    const bounds = [];
    for (const vp of vps) {
      const flags = vp.statusBitFlags || 0;
      if (vp.viewportId === 1 || vp.status === 1 && vps.length > 1 && vp === vps[0] && !(vp.viewHeight > 0)) continue;
      if ((flags & 131072) || vp.status === 0 && vp.viewportId !== undefined && vp.viewportId < 0) continue;
      if (!(vp.width > 0 && vp.height > 0 && vp.viewHeight > 0)) continue;
      const c = vp.viewportCenter;
      const tgt = vp.targetPoint || { x: 0, y: 0 };
      viewports.push({
        cx: c.x, cy: c.y, w: vp.width, h: vp.height,
        vx: (vp.displayCenter?.x || 0) + tgt.x, vy: (vp.displayCenter?.y || 0) + tgt.y,
        scale: vp.height / vp.viewHeight, twist: vp.twistAngle || 0,
        frozen: (vp.frozenLayerIds || []).map(String),
      });
      bounds.push([c.x - vp.width / 2, c.y - vp.height / 2], [c.x + vp.width / 2, c.y + vp.height / 2]);
    }
    // 第一个视口（id=1）代表整张图纸，若图纸为空则以其范围为准
    const sp = finalize(bounds);
    sp.viewports = viewports.map((v) => ({ ...v, cx: v.cx - sp.origin[0], cy: v.cy - sp.origin[1] }));
    sp.name = lo?.layoutName || pb.name.replace(/^\*/, '');
    sp.tab = lo?.tabOrder ?? 99;
    sp.layerCounts = layers.map((l) => l.count);
    for (const l of layers) l.count = 0;
    if (sp.batches.length || sp.texts.length || sp.viewports.length) spaces.push(sp);
  }
  spaces.sort((a, b) => (a === model ? -1 : b === model ? 1 : a.tab - b.tab));

  const transfer = [];
  for (const s of spaces) { transfer.push(...s.transfer); delete s.transfer; }
  for (const l of layers) l.count = model.layerCounts[layers.indexOf(l)];

  return {
    layers, spaces, transfer,
    warnings: [...warn],
    stats,
    units: header.INSUNITS,
  };
}

function fmtNum(v) {
  if (v == null || !isFinite(v)) return '';
  const r = Math.round(v * 100) / 100;
  return String(r);
}
