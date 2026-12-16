// DWG / DXF 解析核心：libredwg(WASM) 读取 -> 修复文字编码 -> 生成场景
import { buildScene } from './scene.js';
import {
  sniffDxfHeader, dxfVersionIsUnicode, codepageNameToEncoding, libredwgCodepageToEncoding,
  utf8Status, repairString, repairScore,
} from './text.js';

function detectKind(bytes, name) {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 32));
  if (/^AC10\d\d/.test(head) || /^MC0\.0/.test(head)) return 'dwg';
  if (head.startsWith('AutoCAD Binary DXF')) return 'dxf-bin';
  if (/\.dwg$/i.test(name)) return 'dwg';
  return 'dxf';
}

// 遍历数据库中的所有字符串，按指定编码修复
function walkStrings(obj, fn, depth = 0) {
  if (!obj || depth > 40) return;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      const v = obj[i];
      if (typeof v === 'string') obj[i] = fn(v);
      else if (v && typeof v === 'object') walkStrings(v, fn, depth + 1);
    }
    return;
  }
  if (ArrayBuffer.isView(obj)) return;
  for (const k in obj) {
    const v = obj[k];
    if (typeof v === 'string') obj[k] = fn(v);
    else if (v && typeof v === 'object') walkStrings(v, fn, depth + 1);
  }
}
function collectStrings(db, limit = 4000) {
  const out = [];
  const add = (s) => { if (out.length < limit && /[\x80-\xffŒ-™]/.test(s)) out.push(s); return s; };
  walkStrings(db.tables?.LAYER?.entries, add);
  walkStrings(db.entities, add);
  walkStrings(db.tables?.BLOCK_RECORD?.entries, add);
  return out;
}
function chooseRepairEncoding(db, preferred) {
  const sample = collectStrings(db);
  if (!sample.length) return null;
  const cands = [...new Set([preferred, 'gbk', 'utf-8', 'big5', 'shift_jis', 'euc-kr'].filter(Boolean))];
  let best = null, bestScore = 0;
  for (const enc of cands) {
    let good = 0, bad = 0;
    for (const s of sample) { const r = repairScore(s, enc); if (r > 0) good++; else if (r < 0) bad++; }
    const score = good - bad * 2;
    if (good > 0 && score > bestScore) { bestScore = score; best = enc; }
  }
  return bestScore > 0 ? best : null;
}

export function parseCad(lib, Dwg_File_Type, buffer, name, encoding = 'auto', progress = () => {}) {
    const bytes = new Uint8Array(buffer);
    const kind = detectKind(bytes, name);
    progress({ stage: kind === 'dwg' ? '读取 DWG…' : '读取 DXF…', p: 0.2 });

    let fileEnc = null; // 文件声明/推测的编码
    let dxfInfo = null;
    if (kind === 'dxf') {
      dxfInfo = sniffDxfHeader(bytes);
      if (dxfVersionIsUnicode(dxfInfo.acadver)) fileEnc = 'utf-8';
      else {
        fileEnc = codepageNameToEncoding(dxfInfo.codepage);
        const u8 = utf8Status(bytes);
        if (u8 === 'utf8') fileEnc = 'utf-8';
        else if (!fileEnc || fileEnc === 'windows-1252') fileEnc = fileEnc || null; // 交给自动检测
      }
    }

    const type = kind === 'dwg' ? Dwg_File_Type.DWG : Dwg_File_Type.DXF;
    const dwg = lib.dwg_read_data(buffer, type);
    if (!dwg) throw new Error(kind === 'dwg' ? '无法读取该 DWG 文件（文件损坏或版本不受支持）' : '无法读取该 DXF 文件');
    let version = null, cp = null;
    try { version = lib.dwg_get_version_type(dwg); } catch { /* ignore */ }
    try { cp = lib.dwg_get_codepage(dwg); } catch { /* ignore */ }
    progress({ stage: '转换图元…', p: 0.4 });
    let db;
    try { db = lib.convert(dwg); } finally { try { lib.dwg_free(dwg); } catch { /* ignore */ } }

    // ---- 编码修复 ----
    let usedEnc = null;
    if (kind === 'dwg' && !fileEnc) fileEnc = libredwgCodepageToEncoding(cp);
    if (encoding !== 'auto') usedEnc = encoding;
    else if (fileEnc === 'utf-8' && kind === 'dxf' && dxfVersionIsUnicode(dxfInfo?.acadver)) usedEnc = null; // 已是 Unicode
    else usedEnc = chooseRepairEncoding(db, fileEnc && fileEnc !== 'windows-1252' ? fileEnc : null);
    if (usedEnc) {
      progress({ stage: '修复文字编码（' + usedEnc.toUpperCase() + '）…', p: 0.5 });
      const cache = new Map();
      walkStrings(db, (s) => {
        if (s.length > 4096) return repairString(s, usedEnc);
        let r = cache.get(s);
        if (r === undefined) { r = repairString(s, usedEnc); cache.set(s, r); }
        return r;
      });
    }

    progress({ stage: '生成图形…', p: 0.6 });
    const scene = buildScene(db, {
      encoding: usedEnc || (fileEnc && fileEnc !== 'utf-8' ? fileEnc : (version?.hdr >= 'AC1021' ? 'utf-8' : 'windows-1252')),
      onProgress: (f) => progress({ stage: '生成图形…', p: 0.6 + f * 0.35 }),
    });
    scene.info = {
      kind, version: version?.description || version?.hdr || dxfInfo?.acadver || '',
      encoding: usedEnc || fileEnc || (kind === 'dwg' ? 'unicode' : 'utf-8'),
      declared: dxfInfo?.codepage || (cp != null ? 'CP#' + cp : ''),
    };
    return scene;
}
