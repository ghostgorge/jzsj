// 代理图形（Proxy Graphics）解码：天正等第三方软件的自定义对象在 DWG 中保存的“显示图形”。
// 格式参考 ODA 规范与 ezdxf 的 proxygraphic 实现。输出与 libredwg DwgDatabase 相同结构的简单图元。

class Reader {
  constructor(u8, off = 0, end = u8.length) {
    this.u8 = u8; this.dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength); this.i = off; this.end = end;
  }
  long() { const v = this.dv.getUint32(this.i, true); this.i += 4; return v; }
  slong() { const v = this.dv.getInt32(this.i, true); this.i += 4; return v; }
  dbl() { const v = this.dv.getFloat64(this.i, true); this.i += 8; return v; }
  vtx() { return { x: this.dbl(), y: this.dbl(), z: this.dbl() }; }
  align() { this.i = (this.i + 3) & ~3; }
  str(enc) {
    let j = this.i;
    while (j < this.end && this.u8[j] !== 0) j++;
    let s = '';
    try { s = new TextDecoder(enc || 'utf-8').decode(this.u8.subarray(this.i, j)); } catch { s = ''; }
    this.i = j + 1; this.align();
    return s;
  }
  ustr() {
    let j = this.i;
    while (j + 1 < this.end && !(this.u8[j] === 0 && this.u8[j + 1] === 0)) j += 2;
    const s = new TextDecoder('utf-16le').decode(this.u8.subarray(this.i, j));
    this.i = j + 2; this.align();
    return s;
  }
}

// DWG 位流（LWPOLYLINE 代理图元使用）
class Bits {
  constructor(u8) { this.u8 = u8; this.bit = 0; }
  b() { const v = (this.u8[this.bit >> 3] >> (7 - (this.bit & 7))) & 1; this.bit++; return v; }
  bits(n) { let v = 0; for (let k = 0; k < n; k++) v = (v << 1) | this.b(); return v >>> 0; }
  byte() { return this.bits(8); }
  rs() { const a = this.byte(), b = this.byte(); return a | (b << 8); }
  rl() { const a = this.rs(), b = this.rs(); return (a | (b << 16)) >>> 0; }
  rd() { const t = new Uint8Array(8); for (let k = 0; k < 8; k++) t[k] = this.byte(); return new DataView(t.buffer).getFloat64(0, true); }
  bs() { const c = this.bits(2); return c === 0 ? (this.rs() << 16 >> 16) : c === 1 ? this.byte() : c === 2 ? 0 : 256; }
  bl() { const c = this.bits(2); return c === 0 ? (this.rl() | 0) : c === 1 ? this.byte() : 0; }
  bd() { const c = this.bits(2); return c === 0 ? this.rd() : c === 1 ? 1 : 0; }
  dd(def) {
    const c = this.bits(2);
    if (c === 0) return def;
    const t = new Uint8Array(8);
    new DataView(t.buffer).setFloat64(0, def, true);
    if (c === 1) { for (let k = 0; k < 4; k++) t[k] = this.byte(); }
    else if (c === 2) { t[4] = this.byte(); t[5] = this.byte(); for (let k = 0; k < 4; k++) t[k] = this.byte(); }
    else return this.rd();
    return new DataView(t.buffer).getFloat64(0, true);
  }
}

function arbitraryAxis(n) {
  let ax;
  if (Math.abs(n.x) < 1 / 64 && Math.abs(n.y) < 1 / 64) ax = { x: n.z, y: 0, z: -n.x };
  else ax = { x: -n.y, y: n.x, z: 0 };
  const l = Math.hypot(ax.x, ax.y, ax.z) || 1;
  ax = { x: ax.x / l, y: ax.y / l, z: ax.z / l };
  const ay = { x: n.y * ax.z - n.z * ax.y, y: n.z * ax.x - n.x * ax.z, z: n.x * ax.y - n.y * ax.x };
  return [ax, ay];
}

/**
 * @param {Uint8Array} u8 代理图形数据
 * @param {object} base 实体公共属性（layer、colorIndex…）
 * @param {string[]} layerNames 图层表（按存储顺序）
 * @param {string} enc 非 Unicode 文字的编码
 */
export function decodeProxyGraphics(u8, base, layerNames, enc) {
  const out = [];
  if (!u8 || u8.length < 16) return out;
  const r = new Reader(u8);
  r.i = 8; // 总大小 + 块数量
  let color = null, layer = null, fill = false, trueColor = null;
  const mats = [];
  const attrs = () => {
    const a = { ...base };
    if (layer != null) a.layer = layer;
    if (trueColor != null) { a.colorIndex = 1; a.color = trueColor; }
    else if (color != null) { a.colorIndex = color; delete a.color; }
    return a;
  };
  const xf = (p) => {
    if (!mats.length) return p;
    const m = mats[mats.length - 1];
    return { x: m[0] * p.x + m[1] * p.y + m[2] * p.z + m[3], y: m[4] * p.x + m[5] * p.y + m[6] * p.z + m[7], z: m[8] * p.x + m[9] * p.y + m[10] * p.z + m[11] };
  };
  const xv = (p) => {
    if (!mats.length) return p;
    const m = mats[mats.length - 1];
    return { x: m[0] * p.x + m[1] * p.y + m[2] * p.z, y: m[4] * p.x + m[5] * p.y + m[6] * p.z, z: m[8] * p.x + m[9] * p.y + m[10] * p.z };
  };
  const scaleOf = () => {
    if (!mats.length) return 1;
    const m = mats[mats.length - 1];
    return Math.sqrt(Math.abs(m[0] * m[5] - m[1] * m[4])) || 1;
  };
  const poly = (pts, closed) => {
    const P = pts.map(xf);
    if (closed && fill && P.length >= 3) {
      out.push({ ...attrs(), type: 'HATCH', solidFill: 1, patternName: 'SOLID', definitionLines: [], boundaryPaths: [{ isClosed: true, vertices: P.map((p) => ({ x: p.x, y: p.y, bulge: 0 })) }] });
    } else if (P.length >= 2) {
      out.push({ ...attrs(), type: 'LWPOLYLINE', flag: closed ? 1 : 0, vertices: P.map((p) => ({ x: p.x, y: p.y, bulge: 0 })) });
    }
  };
  let guard = 0;
  while (r.i + 8 <= u8.length && guard++ < 200000) {
    const start = r.i;
    const size = r.long(), type = r.long();
    if (size < 8 || start + size > u8.length) break;
    const end = start + size;
    const d = new Reader(u8, start + 8, end);
    try {
      switch (type) {
        case 2: { // CIRCLE
          const c = xf(d.vtx()); const rad = d.dbl() * scaleOf();
          out.push({ ...attrs(), type: 'CIRCLE', center: c, radius: rad });
          fill = false; break;
        }
        case 3: { // CIRCLE 3P
          const p = [d.vtx(), d.vtx(), d.vtx()].map(xf);
          const c = circ3(p); if (c) out.push({ ...attrs(), type: 'CIRCLE', center: c, radius: c.r });
          fill = false; break;
        }
        case 4: { // CIRCULAR ARC
          const c = xf(d.vtx()); const rad = d.dbl() * scaleOf(); const n = d.vtx(); const sv = xv(d.vtx()); const sweep = d.dbl();
          let a0 = Math.atan2(sv.y, sv.x);
          let sw = sweep;
          if (n.z < 0) sw = -sw;
          const a1 = a0 + sw;
          out.push({ ...attrs(), type: 'ARC', center: c, radius: rad, startAngle: sw >= 0 ? a0 : a1, endAngle: sw >= 0 ? a1 : a0 });
          fill = false; break;
        }
        case 5: { // ARC 3P
          const p = [d.vtx(), d.vtx(), d.vtx()].map(xf);
          const c = circ3(p);
          if (c) {
            let a0 = Math.atan2(p[0].y - c.y, p[0].x - c.x), am = Math.atan2(p[1].y - c.y, p[1].x - c.x), a1 = Math.atan2(p[2].y - c.y, p[2].x - c.x);
            const norm = (a) => (a % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
            const ccw = norm(am - a0) < norm(a1 - a0);
            out.push({ ...attrs(), type: 'ARC', center: c, radius: c.r, startAngle: ccw ? a0 : a1, endAngle: ccw ? a1 : a0 });
          }
          fill = false; break;
        }
        case 6: case 32: { // POLYLINE (/with normal)
          const n = d.long(); const pts = []; for (let k = 0; k < n && d.i + 24 <= end; k++) pts.push(d.vtx());
          poly(pts, false); fill = false; break;
        }
        case 7: { // POLYGON
          const n = d.long(); const pts = []; for (let k = 0; k < n && d.i + 24 <= end; k++) pts.push(d.vtx());
          poly(pts, true); fill = false; break;
        }
        case 9: { // SHELL：画出各面的边
          const nv = d.long(); const vs = []; for (let k = 0; k < nv; k++) vs.push(d.vtx());
          const ne = d.long(); let read = 0;
          while (read < ne && d.i + 4 <= end) {
            const cnt = Math.abs(d.slong()); read += 1 + cnt;
            const face = []; for (let k = 0; k < cnt; k++) face.push(vs[d.long()]);
            if (face.every(Boolean)) poly(face, true);
          }
          fill = false; break;
        }
        case 10: case 36: { // TEXT / UNICODE TEXT
          const p = xf(d.vtx()); d.vtx(); const dir = xv(d.vtx());
          const h = d.dbl() * scaleOf(), wf = d.dbl(), obl = d.dbl();
          const s = type === 36 ? d.ustr() : d.str(enc);
          out.push({ ...attrs(), type: 'TEXT', text: s, startPoint: p, endPoint: { x: 0, y: 0 }, textHeight: h, rotation: Math.atan2(dir.y, dir.x), xScale: wf || 1, obliqueAngle: obl, halign: 0, valign: 0 });
          fill = false; break;
        }
        case 11: case 38: { // TEXT2 / UNICODE TEXT2
          const p = xf(d.vtx()); d.vtx(); const dir = xv(d.vtx());
          const s = type === 38 ? d.ustr() : d.str(enc);
          d.slong(); d.slong();
          const h = d.dbl() * scaleOf(), wf = d.dbl(), obl = d.dbl();
          out.push({ ...attrs(), type: 'TEXT', text: s, startPoint: p, endPoint: { x: 0, y: 0 }, textHeight: h, rotation: Math.atan2(dir.y, dir.x), xScale: wf || 1, obliqueAngle: obl, halign: 0, valign: 0 });
          fill = false; break;
        }
        case 12: case 13: { // XLINE / RAY
          const a = xf(d.vtx()), b = xf(d.vtx());
          const dx = b.x - a.x, dy = b.y - a.y, l = Math.hypot(dx, dy) || 1;
          out.push({ ...attrs(), type: type === 12 ? 'XLINE' : 'RAY', firstPoint: a, unitDirection: { x: dx / l, y: dy / l, z: 0 } });
          break;
        }
        case 14: { const v = d.long(); color = v > 256 ? 256 : v; trueColor = null; break; }
        case 16: { const idx = d.long(); if (layerNames[idx] != null) layer = layerNames[idx]; break; }
        case 20: fill = !!d.long(); break;
        case 22: { // TRUE COLOR
          const raw = d.long();
          const method = raw >>> 24;
          if (method === 0xc2) { trueColor = raw & 0xffffff; color = null; }
          else if (method === 0xc3) { color = raw & 0xff; trueColor = null; }
          else if (method === 0xc0) { color = 256; trueColor = null; }
          else if (method === 0xc1) { color = 0; trueColor = null; }
          break;
        }
        case 29: case 30: { // PUSH MATRIX
          const m = []; for (let k = 0; k < 16; k++) m.push(d.dbl());
          if (mats.length) {
            const p = mats[mats.length - 1];
            const q = new Array(16).fill(0);
            for (let i2 = 0; i2 < 4; i2++) for (let j = 0; j < 4; j++) for (let k = 0; k < 4; k++) q[i2 * 4 + j] += p[i2 * 4 + k] * m[k * 4 + j];
            mats.push(q);
          } else mats.push(m);
          break;
        }
        case 31: mats.pop(); break;
        case 33: { // LWPOLYLINE（DWG 位流格式）
          const bs = new Bits(u8.subarray(start + 8, end));
          bs.rl();
          const flag = bs.bs();
          let cw = 0, elev = 0, ext = null;
          if (flag & 4) cw = bs.bd();
          if (flag & 8) elev = bs.bd();
          if (flag & 2) bs.bd();
          if (flag & 1) ext = { x: bs.bd(), y: bs.bd(), z: bs.bd() };
          const closed = !!(flag & 512);
          const np = bs.bl();
          if (np <= 0 || np > 1e6) break;
          let nb = 0, nid = 0, nw = 0;
          if (flag & 16) nb = bs.bl();
          if (flag & 1024) nid = bs.bl();
          if (flag & 32) nw = bs.bl();
          const vs = [{ x: bs.rd(), y: bs.rd() }];
          for (let k = 1; k < np; k++) { const pv = vs[k - 1]; vs.push({ x: bs.dd(pv.x), y: bs.dd(pv.y) }); }
          const bulges = []; for (let k = 0; k < nb; k++) bulges.push(bs.bd());
          for (let k = 0; k < nid; k++) bs.bl();
          let w = cw; for (let k = 0; k < nw; k++) { w = Math.max(w, bs.bd(), bs.bd()); }
          let P = vs.map((v) => ({ x: v.x, y: v.y, z: elev }));
          if (ext && ext.z < 0 && Math.abs(ext.x) < 1e-9 && Math.abs(ext.y) < 1e-9) P = P.map((p) => ({ ...p, x: -p.x }));
          else if (ext && !(Math.abs(ext.x) < 1e-9 && Math.abs(ext.y) < 1e-9)) { const [ax, ay] = arbitraryAxis(ext); P = P.map((p) => ({ x: p.x * ax.x + p.y * ay.x, y: p.x * ax.y + p.y * ay.y, z: 0 })); }
          P = P.map(xf);
          const sgn = ext && ext.z < 0 ? -1 : 1;
          out.push({ ...attrs(), type: 'LWPOLYLINE', flag: closed ? 1 : 0, constantWidth: w * scaleOf(), vertices: P.map((p, k) => ({ x: p.x, y: p.y, bulge: (bulges[k] || 0) * sgn })) });
          fill = false; break;
        }
        case 44: { // ELLIPTIC ARC
          const c = xf(d.vtx()); const n = d.vtx(); const ma = d.dbl() * scaleOf(), mi = d.dbl() * scaleOf(); const sp = d.dbl(), ep = d.dbl(), ang = d.dbl();
          let axv = { x: Math.cos(ang) * ma, y: Math.sin(ang) * ma, z: 0 };
          if (n.z < 0) axv.x = -axv.x;
          axv = xv(axv);
          out.push({ ...attrs(), type: 'ELLIPSE', center: c, majorAxisEndPoint: axv, axisRatio: ma ? mi / ma : 1, startAngle: sp, endAngle: ep });
          fill = false; break;
        }
        default: break;
      }
    } catch { /* 跳过损坏的块 */ }
    r.i = end;
  }
  return out;
}

function circ3(p) {
  const [a, b, c] = p;
  const d = 2 * (a.x * (b.y - c.y) + b.x * (c.y - a.y) + c.x * (a.y - b.y));
  if (Math.abs(d) < 1e-12) return null;
  const a2 = a.x * a.x + a.y * a.y, b2 = b.x * b.x + b.y * b.y, c2 = c.x * c.x + c.y * c.y;
  const x = (a2 * (b.y - c.y) + b2 * (c.y - a.y) + c2 * (a.y - b.y)) / d;
  const y = (a2 * (c.x - b.x) + b2 * (a.x - c.x) + c2 * (b.x - a.x)) / d;
  return { x, y, z: 0, r: Math.hypot(a.x - x, a.y - y) };
}

export function hexToBytes(hex) {
  const n = hex.length >> 1;
  const u8 = new Uint8Array(n);
  for (let i = 0; i < n; i++) u8[i] = parseInt(hex.substr(i * 2, 2), 16);
  return u8;
}
