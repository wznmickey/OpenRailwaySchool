// Backend adapter. With the Rust server we get the full read/write API; when
// the page is hosted statically (`railway export-static`: GitHub Pages,
// Vercel, …) we use the pre-built bundle.json and cached OSM layers, and the
// WebAssembly copy of the TOML writer for previews and downloads.

import { loadEngine, engineReady, mergeToml, headerFor } from './engine.js';
import { makeZip } from './zip.js';

async function json(res) {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `${res.status} ${res.statusText}`);
  return body;
}

export class Api {
  constructor(info) {
    this.info = info;
    this.static = !!info.static;
  }

  static async connect() {
    try {
      const res = await fetch('api/info');
      if (res.ok) return new Api(await res.json());
    } catch {
      /* fall through to static */
    }
    await loadEngine();
    return new Api({ static: true, read_only: true });
  }

  get canWrite() {
    return !this.static && !this.info.read_only;
  }

  /** Can generate file contents (server, or the WebAssembly engine)? */
  get canPreview() {
    return !this.static || engineReady();
  }

  /** New file text for an entity, without writing: { path, old, new }. */
  async preview(kind, id, data, path) {
    if (!this.static) return this.put(kind, id, data, true);
    let old = null;
    try {
      old = await this.raw(path);
    } catch {
      /* new file */
    }
    const neu = mergeToml(old, data, old == null ? headerFor(kind, id, data) : '');
    return { path, old, new: neu, changed: old !== neu, created: old == null };
  }

  async bundle() {
    return json(await fetch(this.static ? 'bundle.json' : 'api/bundle', { cache: 'no-store' }));
  }

  async check() {
    if (this.static) return null;
    return json(await fetch('api/check', { cache: 'no-store' }));
  }

  async raw(path) {
    const res = await fetch(this.static ? `data/${path}` : `api/raw/${path}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`${res.status}`);
    return res.text();
  }

  /** Format-preserving write. dryRun returns {old, new} without touching disk. */
  async put(kind, id, data, dryRun = false) {
    if (this.static) throw new Error('静态部署为只读');
    return json(
      await fetch(`api/entity/${kind}/${id}${dryRun ? '?dry_run=true' : ''}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(data),
      }),
    );
  }

  async del(kind, id) {
    return json(await fetch(`api/entity/${kind}/${id}`, { method: 'DELETE' }));
  }

  async exportZip(paths = [], overrides = {}) {
    if (this.static) return makeZip(Object.entries(overrides));
    const res = await fetch('api/export', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ paths, overrides }),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
    return res.blob();
  }

  async osm(region, layer, refresh = false) {
    const url = this.static
      ? `osm/${region}-${layer}.json`
      : `api/osm/${region}/${layer}${refresh ? '?refresh=true' : ''}`;
    return json(await fetch(url));
  }
}
