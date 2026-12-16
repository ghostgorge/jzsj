// DWG / DXF 解析 Worker
import { LibreDwg, Dwg_File_Type } from '../../vendor/libredwg/dist/libredwg-web.js';
import { parseCad } from './parse.js';

let libPromise = null;
function getLib() {
  if (!libPromise) {
    const wasmDir = new URL('../../vendor/libredwg/wasm', import.meta.url).href;
    libPromise = LibreDwg.create(wasmDir);
  }
  return libPromise;
}

self.onmessage = async (ev) => {
  const { id, buffer, name, encoding = 'auto' } = ev.data;
  const post = (type, payload, transfer) => self.postMessage({ id, type, ...payload }, transfer || []);
  try {
    post('progress', { stage: '加载解析引擎…', p: 0.05 });
    const lib = await getLib();
    const scene = parseCad(lib, Dwg_File_Type, buffer, name, encoding, (x) => post('progress', x));
    const transfer = scene.transfer;
    delete scene.transfer;
    post('done', { scene }, transfer);
  } catch (err) {
    post('error', { message: (err && err.message) || String(err) });
  }
};
