// 文字编码修复、CAD 控制码与 MTEXT 格式解析
// 这些函数既在 Worker 中使用（解码/解析），也在主线程使用（排版）。

// ---------- 代码页 ----------
// DXF $DWGCODEPAGE 名称 -> TextDecoder 编码名
const CODEPAGE_MAP = {
  ANSI_936: 'gbk', GB2312: 'gbk', CP936: 'gbk', ANSI_950: 'big5', BIG5: 'big5', CP950: 'big5',
  ANSI_932: 'shift_jis', DOS932: 'shift_jis', ANSI_949: 'euc-kr', ANSI_1361: 'euc-kr',
  ANSI_1250: 'windows-1250', ANSI_1251: 'windows-1251', ANSI_1252: 'windows-1252',
  ANSI_1253: 'windows-1253', ANSI_1254: 'windows-1254', ANSI_1255: 'windows-1255',
  ANSI_1256: 'windows-1256', ANSI_1257: 'windows-1257', ANSI_874: 'windows-874',
  ANSI_1258: 'windows-1258', UTF8: 'utf-8', 'UTF-8': 'utf-8',
};
// libredwg DwgCodePage 枚举 -> 编码
const LIBREDWG_CP = {
  0: 'utf-8', 22: 'shift_jis', 24: 'big5', 25: 'euc-kr', 28: 'windows-1250', 29: 'windows-1251',
  30: 'windows-1252', 31: 'gbk', 32: 'windows-1253', 33: 'windows-1254', 34: 'windows-1255',
  35: 'windows-1256', 36: 'windows-1257', 37: 'windows-874', 38: 'shift_jis', 39: 'gbk',
  40: 'euc-kr', 41: 'big5', 42: 'euc-kr', 44: 'windows-1258',
};
export const isCJKEncoding = (e) => ['gbk', 'big5', 'shift_jis', 'euc-kr', 'gb18030'].includes(e);
export function codepageNameToEncoding(name) {
  if (!name) return null;
  return CODEPAGE_MAP[String(name).trim().toUpperCase()] || null;
}
export function libredwgCodepageToEncoding(cp) { return LIBREDWG_CP[cp] || null; }

// 从 DXF 原始字节中读取头部变量（只扫描前 64KB）
export function sniffDxfHeader(bytes) {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.length, 65536)));
  const get = (name) => {
    const m = head.match(new RegExp('\\$' + name + '\\s*\\r?\\n\\s*\\d+\\s*\\r?\\n([^\\r\\n]*)'));
    return m ? m[1].trim() : null;
  };
  return { acadver: get('ACADVER'), codepage: get('DWGCODEPAGE') };
}
// AC1021 (R2007) 及以后的 DXF 一律 UTF-8
export const dxfVersionIsUnicode = (ver) => !!ver && /^AC\d{4}$/.test(ver) && parseInt(ver.slice(2), 10) >= 1021;

// 判断字节是否是合法 UTF-8 且包含多字节字符
export function utf8Status(bytes) {
  try {
    const s = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return /[^\x00-\x7f]/.test(s) ? 'utf8' : 'ascii';
  } catch { return 'invalid'; }
}

// ---------- 乱码修复 ----------
// libredwg 把非 Unicode 的字节串按 Latin-1 / CP1252 转成了字符，这里把它还原成字节再按正确编码解码。
const CP1252_REV = new Map();
{
  const dec = new TextDecoder('windows-1252');
  for (let b = 0x80; b < 0xa0; b++) {
    const ch = dec.decode(new Uint8Array([b]));
    if (ch.charCodeAt(0) > 0xff) CP1252_REV.set(ch.charCodeAt(0), b);
  }
}
// 把字符串切成“可还原为字节”的片段和“本来就是 Unicode”的片段
function segments(s) {
  const segs = [];
  let cur = [], curUni = '';
  let high = false;
  const flushBytes = () => { if (cur.length) { segs.push(new Uint8Array(cur)); cur = []; } };
  const flushUni = () => { if (curUni) { segs.push(curUni); curUni = ''; } };
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i);
    if (c > 0xff) {
      const b = CP1252_REV.get(c);
      if (b === undefined) { flushBytes(); curUni += s[i]; continue; }
      c = b;
    }
    flushUni();
    if (c >= 0x80) high = true;
    cur.push(c);
  }
  flushBytes(); flushUni();
  return high ? segs : null;
}
const decoders = {};
function getDecoder(enc) {
  if (!decoders[enc]) decoders[enc] = new TextDecoder(enc);
  return decoders[enc];
}
function decodeSegs(segs, enc) {
  let r = '';
  for (const g of segs) r += typeof g === 'string' ? g : getDecoder(enc).decode(g);
  return r;
}
export function repairString(s, enc) {
  if (!s || typeof s !== 'string') return s;
  const segs = segments(s);
  if (!segs) return s;
  const r = decodeSegs(segs, enc);
  return r.includes('�') ? s : r;
}
// 统计用：该字符串按 enc 修复后是否“看起来正确”（含 CJK 且无替换字符）
export function repairScore(s, enc) {
  const segs = segments(s);
  if (!segs) return 0;
  const r = decodeSegs(segs, enc);
  if (r.includes('�')) return -1;
  return /[぀-ヿ㐀-鿿가-힯！-～、-。]/.test(decodeSegs(segs.filter((g) => typeof g !== 'string'), enc)) ? 1 : 0;
}

// ---------- CAD 控制码 ----------
const MBCS = { 1: 'shift_jis', 2: 'big5', 3: 'euc-kr', 4: 'euc-kr', 5: 'gbk' };
export function decodeEscapes(s) {
  if (!s) return '';
  if (s.indexOf('\\') >= 0) {
    s = s.replace(/\\U\+([0-9A-Fa-f]{4,5})/g, (_, h) => String.fromCodePoint(parseInt(h, 16)));
    s = s.replace(/\\M\+([1-5])([0-9A-Fa-f]{4})/g, (m, n, h) => {
      const v = parseInt(h, 16);
      try { return getDecoder(MBCS[n]).decode(new Uint8Array([v >> 8, v & 0xff])); } catch { return m; }
    });
  }
  return s;
}
// TEXT 实体中的 %% 控制码
export function decodeTextCodes(s) {
  s = decodeEscapes(s);
  if (s.indexOf('%%') < 0) return s;
  return s.replace(/%%(\d{3}|[cCdDpPuUoOkK%])/g, (m, c) => {
    switch (c.toLowerCase()) {
      case 'c': return 'Ø';
      case 'd': return '°';
      case 'p': return '±';
      case '%': return '%';
      case 'u': case 'o': case 'k': return '';
      default: return String.fromCharCode(parseInt(c, 10));
    }
  });
}

// ---------- MTEXT 解析 ----------
// 返回段落数组；每段是 run 数组：{t, h(相对字高), ha(绝对字高或 undefined), w(宽度因子), c(颜色或null), f(字体名或null), u(下划线), st(堆叠 {a,b,type})}
export function parseMText(src) {
  src = decodeEscapes(src || '');
  const paras = [[]];
  const stack = [];
  let st = { h: 1, w: 1, c: null, f: null, u: false, o: false };
  let buf = '';
  const flush = () => {
    if (buf) { paras[paras.length - 1].push({ t: buf, h: st.h, ha: st.ha, w: st.w, c: st.c, f: st.f, u: st.u }); buf = ''; }
  };
  const readArg = (i) => { // 读到 ';' 为止
    const j = src.indexOf(';', i);
    if (j < 0) return [src.slice(i), src.length];
    return [src.slice(i, j), j + 1];
  };
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === '\\' && i + 1 < n) {
      const c = src[i + 1];
      i += 2;
      switch (c) {
        case 'P': flush(); paras.push([]); break;
        case 'X': flush(); paras.push([]); break;
        case 'N': flush(); paras.push([]); break;
        case '~': buf += ' '; break;
        case '\\': buf += '\\'; break;
        case '{': buf += '{'; break;
        case '}': buf += '}'; break;
        case 'L': flush(); st = { ...st, u: true }; break;
        case 'l': flush(); st = { ...st, u: false }; break;
        case 'O': case 'o': case 'K': case 'k': break;
        case 'f': case 'F': {
          const [a, j] = readArg(i); i = j; flush();
          const name = a.split('|')[0];
          st = { ...st, f: name || null };
          break;
        }
        case 'H': {
          const [a, j] = readArg(i); i = j; flush();
          const m = a.match(/^([\d.]+)(x?)/i);
          if (m) {
            const v = parseFloat(m[1]);
            if (v > 0) st = m[2] ? { ...st, h: st.h * v, ha: st.ha ? st.ha * v : undefined } : { ...st, h: 1, ha: v };
          }
          break;
        }
        case 'W': {
          const [a, j] = readArg(i); i = j; flush();
          const v = parseFloat(a);
          if (v > 0) st = { ...st, w: v };
          break;
        }
        case 'C': {
          const [a, j] = readArg(i); i = j; flush();
          const v = parseInt(a, 10);
          st = { ...st, c: (v === 256 || v === 0 || isNaN(v)) ? null : { aci: v } };
          break;
        }
        case 'c': {
          const [a, j] = readArg(i); i = j; flush();
          const v = parseInt(a, 10);
          if (!isNaN(v)) st = { ...st, c: { rgb: ((v & 0xff) << 16) | (v & 0xff00) | ((v >> 16) & 0xff) } };
          break;
        }
        case 'S': {
          const [a, j] = readArg(i); i = j; flush();
          const m = a.match(/^(.*?)([\^/#])(.*)$/s);
          const top = m ? m[1].replace(/\\(.)/g, '$1') : a;
          const bot = m ? m[3].replace(/\\(.)/g, '$1') : '';
          const type = m ? m[2] : '/';
          let t;
          if (type === '^') t = top.trim() && bot.trim() ? top + '/' + bot : (top.trim() ? top : bot);
          else t = top + '/' + bot;
          const single = type === '^' && !(top.trim() && bot.trim());
          paras[paras.length - 1].push({ t, h: st.h * (single ? 0.6 : 1), ha: st.ha ? st.ha * (single ? 0.6 : 1) : undefined, w: st.w, c: st.c, f: st.f, u: st.u, sup: single && !!top.trim() });
          break;
        }
        case 'A': case 'Q': case 'T': case 'p': case 'a': case 'q': case 't': {
          const [, j] = readArg(i); i = j; break;
        }
        default:
          // 未知控制码：原样保留字符
          buf += c;
      }
      continue;
    }
    if (ch === '{') { flush(); stack.push(st); i++; continue; }
    if (ch === '}') { flush(); st = stack.pop() || st; i++; continue; }
    if (ch === '^' && i + 1 < n) {
      const c = src[i + 1];
      if (c === 'I') { buf += '    '; i += 2; continue; }
      if (c === 'J') { flush(); paras.push([]); i += 2; continue; }
      if (c === 'M') { i += 2; continue; }
    }
    if (ch === '\n') { flush(); paras.push([]); i++; continue; }
    if (ch === '\r') { i++; continue; }
    if (ch === '%' && src[i + 1] === '%') {
      const m = src.slice(i).match(/^%%([cCdDpP%])/);
      if (m) { buf += decodeTextCodes(m[0]); i += 3; continue; }
    }
    buf += ch;
    i++;
  }
  flush();
  // 去掉末尾空段
  while (paras.length > 1 && paras[paras.length - 1].length === 0) paras.pop();
  return paras;
}

// ---------- 字体 ----------
const SANS = '"Microsoft YaHei","PingFang SC","Hiragino Sans GB","Noto Sans CJK SC","Noto Sans SC","Source Han Sans SC","WenQuanYi Micro Hei",Arial,sans-serif';
const SERIF = '"SimSun","Songti SC","STSong","Noto Serif CJK SC","Noto Serif SC","Source Han Serif SC","Times New Roman",serif';
const FANGSONG = '"FangSong","FangSong_GB2312","STFangsong",' + SERIF;
const KAI = '"KaiTi","KaiTi_GB2312","STKaiti","Kaiti SC",' + SERIF;
const HEI = '"SimHei","Heiti SC","STHeiti",' + SANS;
export function fontStackFor(name) {
  if (!name) return SANS;
  const n = String(name).toLowerCase();
  if (/仿宋|fangsong|fs_gb|fsgb/.test(n)) return FANGSONG;
  if (/楷|kai/.test(n)) return KAI;
  if (/宋|song|simsun|times|roman|serif|ming/.test(n)) return SERIF;
  if (/黑|hei|yahei/.test(n)) return HEI;
  return SANS;
}
export const DEFAULT_FONT = SANS;
