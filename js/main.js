// 筑图 · 建筑图纸在线预览 —— 应用入口
import { CadViewer } from './cad/viewer.js';
import { ACI } from './cad/aci.js';

const $ = (s) => document.querySelector(s);
const app = $('#app');
const host = $('#canvasHost');
const els = {
  fileInput: $('#fileInput'), empty: $('#empty'), drop: $('#drop'), loading: $('#loading'),
  loadingText: $('#loadingText'), loadingBar: $('#loadingBar'), toast: $('#toast'),
  panel: $('#panel'), layerList: $('#layerList'), layerEmpty: $('#layerEmpty'), layerCount: $('#layerCount'),
  layerSearch: $('#layerSearch'), info: $('#infoList'), warn: $('#warnList'), encBox: $('#encBox'), encSel: $('#encSel'),
  spaceTabs: $('#spaceTabs'), pageNav: $('#pageNav'), pgInput: $('#pgInput'), pgTotal: $('#pgTotal'),
  measureBox: $('#measureBox'), stCoord: $('#stCoord'), stZoom: $('#stZoom'), stInfo: $('#stInfo'),
  fileChip: $('#fileChip'), fileName: $('#fileName'), fileBadge: $('#fileBadge'),
};

const state = {
  file: null,      // {name, buffer, kind}
  viewer: null,
  kind: null,      // 'cad' | 'pdf'
  scene: null,
  dark: true,
  mono: false,
  measuring: false,
  layers: [],      // 面板中的图层 [{key, name, color, visible, count, tags}]
};

// ---------------- 工具 ----------------
let toastTimer;
function toast(msg, ok = false, ms = 4200) {
  els.toast.textContent = msg;
  els.toast.className = 'toast' + (ok ? ' ok' : '');
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { els.toast.hidden = true; }, ms);
}
function setLoading(on, text, p) {
  els.loading.hidden = !on;
  if (text) els.loadingText.textContent = text;
  if (p != null) els.loadingBar.style.width = Math.round(p * 100) + '%';
}
const fmtSize = (n) => n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : (n / 1024).toFixed(0) + ' KB';
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const UNITS = { 0: '无单位', 1: '英寸', 2: '英尺', 4: '毫米', 5: '厘米', 6: '米', 7: '千米', 14: '分米' };

function detectKind(bytes, name) {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 1024));
  if (head.includes('%PDF-')) return 'pdf';
  if (/^AC10\d\d/.test(head)) return 'dwg';
  if (/^\s*0\s*\r?\n\s*(SECTION|EOF)/.test(head) || head.startsWith('AutoCAD Binary DXF') || /\.dxf$/i.test(name)) return 'dxf';
  if (/\.dwg$/i.test(name)) return 'dwg';
  if (/\.pdf$/i.test(name)) return 'pdf';
  return null;
}

// ---------------- 打开文件 ----------------
async function openFile(file) {
  if (!file) return;
  const buffer = await file.arrayBuffer();
  await openBuffer(file.name, buffer);
}

async function openBuffer(name, buffer) {
  const bytes = new Uint8Array(buffer);
  const kind = detectKind(bytes, name);
  if (!kind) { toast('无法识别的文件格式：仅支持 PDF、DWG、DXF'); return; }
  state.file = { name, buffer, kind, size: buffer.byteLength };
  els.encSel.value = 'auto';
  els.fileChip.hidden = false;
  els.fileName.textContent = name;
  els.fileName.title = name;
  els.fileBadge.textContent = kind.toUpperCase();
  els.fileBadge.className = 'badge ' + kind;
  document.title = name + ' · 筑图';
  if (kind === 'pdf') await openPdfFile(buffer);
  else await openCad(buffer, name, 'auto');
}

// ---------------- CAD ----------------
let worker = null, jobId = 0;
function getWorker() {
  if (!worker) worker = new Worker(new URL('./cad/worker.js', import.meta.url), { type: 'module' });
  return worker;
}
function parseInWorker(buffer, name, encoding) {
  const id = ++jobId;
  const w = getWorker();
  return new Promise((resolve, reject) => {
    const onMsg = (ev) => {
      const d = ev.data;
      if (d.id !== id) return;
      if (d.type === 'progress') setLoading(true, d.stage, d.p);
      else if (d.type === 'done') { w.removeEventListener('message', onMsg); resolve(d.scene); }
      else if (d.type === 'error') { w.removeEventListener('message', onMsg); reject(new Error(d.message)); }
    };
    const onErr = (e) => {
      w.removeEventListener('message', onMsg);
      worker?.terminate(); worker = null;
      reject(new Error('解析引擎崩溃：' + (e.message || '文件可能已损坏或过大')));
    };
    w.addEventListener('message', onMsg);
    w.addEventListener('error', onErr, { once: true });
    w.postMessage({ id, buffer: buffer.slice(0), name, encoding });
  });
}

async function openCad(buffer, name, encoding) {
  setLoading(true, '正在读取图纸…', 0.02);
  let scene;
  try {
    scene = await parseInWorker(buffer, name, encoding);
  } catch (e) {
    setLoading(false);
    console.error(e);
    toast('解析失败：' + e.message + '。如果是较新版本的 DWG，可尝试在 CAD 中另存为 DXF 或较低版本 DWG 后再打开。', false, 9000);
    return;
  }
  setLoading(true, '正在绘制…', 0.98);
  ensureViewer('cad');
  state.scene = scene;
  state.viewer.setDark(state.dark);
  state.viewer.setMono(state.mono);
  state.viewer.load(scene);
  buildCadLayers(scene);
  buildSpaceTabs(scene);
  buildCadInfo(scene);
  showWorkspace();
  setLoading(false);
  ensureCjkFont(scene);
  const n = scene.spaces[0].batches.length + scene.spaces[0].texts.length;
  if (!n && scene.spaces.length > 1) state.viewer.setSpace(1), markSpace(1);
}

function ensureViewer(kind) {
  if (state.viewer && state.kind === kind) return;
  state.viewer?.destroy();
  host.innerHTML = '';
  const canvas = document.createElement('canvas');
  host.appendChild(canvas);
  const onPointer = (p) => {
    els.stCoord.textContent = `X ${fmtCoord(p[0])}   Y ${fmtCoord(p[1])}`;
  };
  const onView = (v) => { els.stZoom.textContent = '缩放 ' + fmtZoom(v.s); };
  if (kind === 'cad') {
    state.viewer = new CadViewer(canvas, { onPointer, onView, onMeasure: showMeasure });
  } else {
    state.viewer = new state.PdfViewer(canvas, { onPointer: (p) => { els.stCoord.textContent = `X ${p[0].toFixed(1)} pt   Y ${p[1].toFixed(1)} pt`; }, onView });
  }
  state.kind = kind;
  setMeasuring(false);
  updateToolStates();
}
const fmtCoord = (v) => Math.abs(v) >= 1e5 ? v.toFixed(1) : v.toFixed(3);
const fmtZoom = (s) => s >= 1 ? s.toFixed(s >= 100 ? 0 : 2) + '×' : '1:' + (1 / s).toFixed(1 / s >= 100 ? 0 : 2);

function buildCadLayers(scene) {
  const counts = scene.spaces.reduce((acc, sp) => {
    (sp.layerCounts || []).forEach((c, i) => { acc[i] = (acc[i] || 0) + c; });
    return acc;
  }, []);
  state.layers = scene.layers.map((l, i) => ({
    key: i, name: l.name, color: l.color === -1 ? 0xffffff : l.color, visible: !!state.viewer.visible[i],
    count: counts[i] || 0, tags: [l.frozen && '冻结', !l.on && '关闭', l.locked && '锁定'].filter(Boolean),
  }));
  // 没有图元的空图层放后面
  state.layers.sort((a, b) => (b.count > 0) - (a.count > 0) || collator.compare(a.name, b.name));
  renderLayerList();
}
const collator = new Intl.Collator('zh-CN', { numeric: true });

function renderLayerList() {
  const q = els.layerSearch.value.trim().toLowerCase();
  const list = state.layers.filter((l) => !q || l.header || l.name.toLowerCase().includes(q));
  els.layerCount.textContent = state.layers.filter((l) => !l.header).length || '';
  els.layerEmpty.hidden = list.length > 0;
  if (!list.length) els.layerEmpty.textContent = state.kind === 'pdf' ? '此 PDF 未包含图层（可选内容组 OCG）。在 CAD 中导出 PDF 时勾选“包含图层信息”即可保留图层。' : '没有匹配的图层';
  const eyeOn = '<svg viewBox="0 0 24 24"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
  const eyeOff = '<svg viewBox="0 0 24 24"><path d="M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4M6.6 6.6C3.8 8.4 2 12 2 12s3.6 7 10 7a10 10 0 0 0 4.4-1"/></svg>';
  els.layerList.innerHTML = list.map((l) => l.header
    ? `<li class="layer header" style="padding-left:${10 + (l.depth || 0) * 14}px">▾ ${esc(l.name)}</li>`
    : `<li class="layer${l.visible ? '' : ' off'}" data-key="${esc(l.key)}" style="padding-left:${10 + (l.depth || 0) * 14}px" title="${esc(l.name)}">
      <span class="eye">${l.visible ? eyeOn : eyeOff}</span>
      ${l.color != null ? `<span class="sw" style="background:#${(l.color & 0xffffff).toString(16).padStart(6, '0')}"></span>` : ''}
      <span class="nm">${esc(l.name)}</span>
      ${l.tags?.map((t) => `<span class="tag">${t}</span>`).join('') || ''}
      ${l.count != null ? `<span class="ct">${l.count}</span>` : ''}
      <button class="solo" data-solo="${esc(l.key)}" title="只显示此图层">仅此</button>
    </li>`).join('');
}

function toggleLayer(key, v) {
  const l = state.layers.find((x) => String(x.key) === String(key));
  if (!l) return;
  l.visible = v ?? !l.visible;
  if (state.kind === 'cad') state.viewer.setLayerVisible(l.key, l.visible);
  else state.viewer.setLayerVisible(l.key, l.visible);
  renderLayerList();
}
function setAll(fn) {
  for (const l of state.layers) if (!l.header) l.visible = fn(l);
  if (state.kind === 'cad') {
    for (const l of state.layers) state.viewer.visible[l.key] = l.visible ? 1 : 0;
    state.viewer.request(true);
  } else {
    for (const l of state.layers) if (!l.header) state.viewer.ocConfig?.setVisibility(l.key, l.visible);
    state.viewer.render(true);
  }
  renderLayerList();
}

function buildSpaceTabs(scene) {
  const sp = scene.spaces;
  els.spaceTabs.hidden = sp.length < 2;
  els.spaceTabs.innerHTML = sp.map((s, i) => `<button data-space="${i}" class="${i === 0 ? 'active' : ''}">${esc(s.name)}</button>`).join('');
}
function markSpace(i) {
  els.spaceTabs.querySelectorAll('button').forEach((b) => b.classList.toggle('active', +b.dataset.space === i));
}

function buildCadInfo(scene) {
  const f = state.file, info = scene.info || {};
  const sp = scene.spaces[0];
  const encName = { gbk: 'GBK（简体中文）', 'utf-8': 'UTF-8', big5: 'Big5（繁体中文）', shift_jis: 'Shift-JIS', 'euc-kr': 'EUC-KR', 'windows-1252': 'Windows-1252', unicode: 'Unicode' }[info.encoding] || info.encoding || '—';
  const rows = [
    ['文件', f.name], ['大小', fmtSize(f.size)], ['格式', (info.kind === 'dwg' ? 'DWG' : 'DXF') + (info.version ? ' · ' + info.version : '')],
    ['文字编码', encName + (info.declared ? `（文件声明 ${info.declared}）` : '')],
    ['单位', UNITS[scene.units] || '—'],
    ['图层', scene.layers.length + ' 个'],
    ['布局', scene.spaces.map((s) => s.name).join('、')],
    ['图元', `${scene.stats.entities.toLocaleString()} 个（含块内展开）`],
    ['文字', sp.texts.length.toLocaleString() + ' 处'],
    ['范围', `${(sp.bbox[2] - sp.bbox[0]).toFixed(0)} × ${(sp.bbox[3] - sp.bbox[1]).toFixed(0)}`],
  ];
  els.info.innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('');
  els.encBox.hidden = false;
  const warns = [...(scene.warnings || [])];
  const un = Object.entries(scene.stats.unsupported || {});
  if (un.length) warns.push('以下图元类型暂不显示：' + un.map(([k, v]) => `${k}×${v}`).join('，'));
  const px = Object.entries(scene.stats.proxies || {});
  if (px.length) {
    const total = px.reduce((a, [, v]) => a + v, 0);
    const names = px.sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${k}×${v}`).join('，');
    warns.push(`检测到 ${total} 个第三方自定义对象（${names}），已按文件中保存的代理图形显示。若显示不完整，可在天正等软件中“图形导出 / 另存为 T3 格式”后再打开。`);
  }
  els.warn.innerHTML = warns.map((w) => `<li>${esc(w)}</li>`).join('');
  els.stInfo.textContent = `${(info.kind || '').toUpperCase()} · ${scene.layers.length} 个图层 · ${encName}`;
}

// ---------------- PDF ----------------
async function openPdfFile(buffer) {
  setLoading(true, '正在加载 PDF 引擎…', 0.05);
  try {
    if (!state.PdfViewer) {
      const mod = await import('./pdf/viewer.js');
      state.PdfViewer = mod.PdfViewer; state.openPdf = mod.openPdf;
    }
    setLoading(true, '正在解析 PDF…', 0.2);
    const doc = await state.openPdf(new Uint8Array(buffer.slice(0)), (p) => setLoading(true, '正在解析 PDF…', 0.2 + p * 0.6));
    ensureViewer('pdf');
    state.scene = null;
    state.viewer.setDark(state.dark);
    await state.viewer.load(doc);
    const layers = state.viewer.getLayers();
    state.layers = layers.map((l) => ({ key: l.id, name: l.name, visible: l.visible, header: l.header, depth: l.depth }));
    renderLayerList();
    els.spaceTabs.hidden = true;
    els.pageNav.hidden = doc.numPages < 2;
    els.pgTotal.textContent = doc.numPages;
    els.pgInput.value = 1;
    els.pgInput.max = doc.numPages;
    const meta = await doc.getMetadata().catch(() => null);
    const p1 = state.viewer.page.getViewport({ scale: 1 });
    const mm = (pt) => (pt / 72 * 25.4).toFixed(0);
    const rows = [
      ['文件', state.file.name], ['大小', fmtSize(state.file.size)], ['格式', 'PDF ' + (meta?.info?.PDFFormatVersion || '')],
      ['页数', doc.numPages], ['页面尺寸', `${mm(p1.width)} × ${mm(p1.height)} mm`],
      ['图层', layers.filter((l) => !l.header).length + ' 个'],
      ['标题', meta?.info?.Title || '—'], ['创建程序', meta?.info?.Creator || meta?.info?.Producer || '—'],
    ];
    els.info.innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('');
    els.encBox.hidden = true;
    els.warn.innerHTML = '';
    els.stInfo.textContent = `PDF · ${doc.numPages} 页 · ${layers.filter((l) => !l.header).length} 个图层`;
    showWorkspace();
    if (layers.length && window.innerWidth > 760) els.panel.hidden = false;
  } catch (e) {
    console.error(e);
    toast(e?.name === 'PasswordException' ? '该 PDF 已加密，暂不支持查看' : 'PDF 解析失败：' + (e.message || e));
  } finally { setLoading(false); }
}

// ---------------- 通用 UI ----------------
function showWorkspace() {
  els.empty.hidden = true;
  if (window.innerWidth > 760) els.panel.hidden = false;
  els.measureBox.hidden = true;
  updateToolStates();
  // 面板显隐会改变画布尺寸
  requestAnimationFrame(() => state.viewer?.resize?.());
}
function updateToolStates() {
  const has = !!state.viewer;
  document.querySelectorAll('[data-need]').forEach((b) => {
    const need = b.dataset.need;
    b.disabled = !has || (need === 'cad' && state.kind !== 'cad');
  });
  $('#btnBg').classList.toggle('on', !state.dark);
  $('#btnMono').classList.toggle('on', state.mono);
  $('#btnMeasure').classList.toggle('on', state.measuring);
  $('#btnLayers').classList.toggle('on', !els.panel.hidden);
  els.pageNav.hidden = state.kind !== 'pdf' || !(state.viewer?.doc?.numPages > 1);
  if (state.kind !== 'cad') els.spaceTabs.hidden = true;
}
function setMeasuring(on) {
  state.measuring = on;
  state.viewer?.setMeasure?.(on);
  $('#stage').classList.toggle('measuring', on);
  els.measureBox.hidden = !on;
  if (on) els.measureBox.innerHTML = '点击第一个点…<br><span style="opacity:.7">靠近线段端点会自动捕捉</span>';
  updateToolStates();
}
function showMeasure(m) {
  if (!state.measuring) return;
  if (!m) { els.measureBox.innerHTML = '点击第一个点…<br><span style="opacity:.7">靠近线段端点会自动捕捉</span>'; return; }
  els.measureBox.innerHTML = `距离 <b>${m.d.toFixed(2)}</b><br>ΔX ${m.dx.toFixed(2)} &nbsp; ΔY ${m.dy.toFixed(2)}<br>角度 ${m.ang.toFixed(2)}°`;
}

// 如果设备缺少中文字体（显示成方框），按需加载网络中文字体
let cjkChecked = false;
async function ensureCjkFont(scene) {
  if (cjkChecked) return;
  cjkChecked = true;
  const c = document.createElement('canvas'); c.width = 40; c.height = 40;
  const g = c.getContext('2d', { willReadFrequently: true });
  const img = (ch) => { g.clearRect(0, 0, 40, 40); g.font = '32px sans-serif'; g.fillText(ch, 2, 32); return g.getImageData(0, 0, 40, 40).data.join(','); };
  if (img('建') !== img('筑')) return; // 能区分 → 已有中文字体
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = 'https://cdn.jsdelivr.net/npm/@fontsource/noto-sans-sc@5/400.css';
  document.head.appendChild(link);
  const chars = new Set();
  for (const sp of scene?.spaces || []) for (const t of sp.texts) for (const ch of (t.s || t.paras?.flat().map((r) => r.t).join('') || '')) chars.add(ch);
  try {
    await new Promise((r) => { link.onload = r; link.onerror = r; setTimeout(r, 4000); });
    await document.fonts.load('16px "Noto Sans SC"', [...chars].join('') || '中文');
    if (state.viewer?._textCache !== undefined) {
      for (const sp of state.scene?.spaces || []) for (const t of sp.texts) { delete t._lay; delete t._bb; }
    }
    state.viewer?.request?.(true);
  } catch { /* ignore */ }
}

// ---------------- 事件绑定 ----------------
$('#btnOpen').onclick = () => els.fileInput.click();
$('#btnOpen2').onclick = () => els.fileInput.click();
els.fileInput.onchange = () => { const f = els.fileInput.files[0]; els.fileInput.value = ''; openFile(f); };

['dragenter', 'dragover'].forEach((t) => window.addEventListener(t, (e) => { e.preventDefault(); els.drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((t) => window.addEventListener(t, (e) => { e.preventDefault(); if (t === 'drop' || e.target === document.documentElement) els.drop.classList.remove('over'); }));
window.addEventListener('drop', (e) => { const f = e.dataTransfer?.files?.[0]; if (f) openFile(f); });

document.querySelectorAll('[data-sample]').forEach((b) => b.onclick = async () => {
  const url = b.dataset.sample;
  setLoading(true, '正在下载示例…', 0.02);
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error(r.status);
    const buf = await r.arrayBuffer();
    await openBuffer(decodeURIComponent(url.split('/').pop()), buf);
  } catch (e) { setLoading(false); toast('示例加载失败：' + e.message); }
});

$('#btnFit').onclick = () => state.viewer?.fit();
$('#btnZoomIn').onclick = () => state.viewer?.zoomBy(1.5);
$('#btnZoomOut').onclick = () => state.viewer?.zoomBy(1 / 1.5);
$('#btnLayers').onclick = () => { els.panel.hidden = !els.panel.hidden; updateToolStates(); state.viewer?.resize?.(); };
$('#btnClosePanel').onclick = () => { els.panel.hidden = true; updateToolStates(); state.viewer?.resize?.(); };
$('#btnMeasure').onclick = () => setMeasuring(!state.measuring);
$('#btnBg').onclick = () => {
  state.dark = !state.dark;
  app.classList.toggle('light', !state.dark);
  state.viewer?.setDark(state.dark);
  updateToolStates();
};
$('#btnMono').onclick = () => { state.mono = !state.mono; state.viewer?.setMono?.(state.mono); updateToolStates(); };
$('#btnExport').onclick = async () => {
  const blob = await state.viewer?.exportPNG();
  if (!blob) return;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = (state.file?.name || 'drawing').replace(/\.[^.]+$/, '') + '.png';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
};
$('#btnFull').onclick = () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else (app.requestFullscreen || app.webkitRequestFullscreen)?.call(app);
};

document.querySelectorAll('.tab').forEach((t) => t.onclick = () => {
  document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === t));
  document.querySelectorAll('.tab-body').forEach((b) => { b.hidden = b.dataset.body !== t.dataset.tab; });
});

els.layerList.addEventListener('click', (e) => {
  const solo = e.target.closest('[data-solo]');
  if (solo) {
    e.stopPropagation();
    const key = solo.dataset.solo;
    setAll((l) => String(l.key) === key);
    return;
  }
  const li = e.target.closest('.layer[data-key]');
  if (li) toggleLayer(li.dataset.key);
});
els.layerSearch.addEventListener('input', renderLayerList);
$('#layAll').onclick = () => setAll(() => true);
$('#layNone').onclick = () => setAll(() => false);
$('#layInvert').onclick = () => setAll((l) => !l.visible);

els.spaceTabs.addEventListener('click', (e) => {
  const b = e.target.closest('[data-space]');
  if (!b || state.kind !== 'cad') return;
  const i = +b.dataset.space;
  state.viewer.setSpace(i);
  markSpace(i);
});

els.encSel.onchange = () => {
  if (state.file && state.kind === 'cad') openCad(state.file.buffer, state.file.name, els.encSel.value);
};

const gotoPage = async (n) => {
  if (state.kind !== 'pdf') return;
  await state.viewer.gotoPage(n);
  els.pgInput.value = state.viewer.pageNum;
};
$('#pgPrev').onclick = () => gotoPage(state.viewer.pageNum - 1);
$('#pgNext').onclick = () => gotoPage(state.viewer.pageNum + 1);
els.pgInput.onchange = () => gotoPage(+els.pgInput.value || 1);

window.addEventListener('keydown', (e) => {
  if (e.target.matches('input, select, textarea')) return;
  if (e.key === 'Escape' && state.measuring) setMeasuring(false);
  if (!state.viewer) return;
  if (e.key === '+' || e.key === '=') state.viewer.zoomBy(1.25);
  if (e.key === '-') state.viewer.zoomBy(0.8);
  if (e.key === 'f' || e.key === 'F') state.viewer.fit();
  if (state.kind === 'pdf' && (e.key === 'PageDown' || e.key === 'ArrowRight')) gotoPage(state.viewer.pageNum + 1);
  if (state.kind === 'pdf' && (e.key === 'PageUp' || e.key === 'ArrowLeft')) gotoPage(state.viewer.pageNum - 1);
});

updateToolStates();

// 支持 ?src=URL 直接打开（例如 ?src=samples/plan-r2000.dwg）
const src = new URLSearchParams(location.search).get('src');
if (src) {
  setLoading(true, '正在下载图纸…', 0.02);
  fetch(src).then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); })
    .then((buf) => openBuffer(decodeURIComponent(src.split('/').pop().split('?')[0]), buf))
    .catch((e) => { setLoading(false); toast('无法加载 ' + src + '：' + e.message); });
}

export { ACI };
