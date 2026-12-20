// Browser copy of the server's format-preserving TOML writer, compiled from
// src/tomlmerge.rs to WebAssembly (wasm/ crate). The static site (GitHub
// Pages / Vercel) uses it to preview edits and generate files that are
// byte-identical to what `railway serve` would write.

let ex = null;
const enc = new TextEncoder();
const dec = new TextDecoder();

export async function loadEngine(url = 'wasm/railway.wasm') {
  try {
    const res = await fetch(url);
    if (!res.ok) return false;
    const { instance } = await WebAssembly.instantiate(await res.arrayBuffer(), {});
    ex = instance.exports;
    return true;
  } catch {
    return false;
  }
}

export const engineReady = () => !!ex;

function put(str) {
  const bytes = enc.encode(str);
  const ptr = ex.alloc(bytes.length);
  new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
  return [ptr, bytes.length];
}

/** Merge `data` into `oldText` (null = new file). Throws on invalid input. */
export function mergeToml(oldText, data, header = '') {
  if (!ex) throw new Error('编辑引擎未加载');
  const [op, ol] = put(oldText ?? '');
  const [jp, jl] = put(JSON.stringify(data));
  const [hp, hl] = put(header);
  const r = ex.merge(op, ol, oldText == null ? 0 : 1, jp, jl, hp, hl);
  ex.dealloc(op, ol);
  ex.dealloc(jp, jl);
  ex.dealloc(hp, hl);
  const len = new DataView(ex.memory.buffer).getUint32(r, true);
  const out = JSON.parse(dec.decode(new Uint8Array(ex.memory.buffer, r + 4, len)));
  ex.free_result(r);
  if (out.error) throw new Error(out.error);
  return out.text;
}

/** Same header as the server writes at the top of new files. */
export function headerFor(kind, id, data) {
  const n = data?.name;
  const name = (n && typeof n === 'object' ? n.zh : n) || id;
  return `${kind} ${id} · ${name}`;
}
