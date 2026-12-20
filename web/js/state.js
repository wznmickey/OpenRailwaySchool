// Application state shared by all modules, plus derived indexes.

import { clone } from './util.js';

export const S = {
  api: null,
  project: {},
  kinds: {}, // name → dir
  layers: [], // [{ id, path, writable, default, name }]
  origins: {}, // kind → id → layer id
  /** Working copies: kind → id → entity (plain JSON, same key order as the file). */
  ents: {},
  /** Last saved JSON text per `kind:id` (undefined for new entities). */
  base: {},
  deleted: new Set(),
  /** Files saved during this session (for "download changed files"). */
  touched: new Set(),
  diagnostics: [],
  mode: 'view',
  sel: null, // { kind, id } | { kind: 'real', layer, item } | { kind: 'changes' } | { kind: 'diagnostics' }
  hiddenLines: new Set(),
  statusFilter: new Set(),
  orgFilter: new Set(),
  showTransfers: true,
  smooth: true, // draw lines as curves (per line: `smooth = false` keeps straight segments)
  showLabels: true,
  pick: null, // { what: 'map'|'station'|'real-station'|'real-line', prompt, cb }
  segEdit: null, // { line, a, b }
  routeCursor: null, // { line, route, pos } — insert new stops after `pos`
  osm: {}, // layer → data
  osmOn: { metro: false, rail: false },
  realHidden: new Set(),
  region: 'shanghai',
};

export const key = (kind, id) => `${kind}:${id}`;
export function layerOf(kind, id) {
  const lid = S.origins[kind]?.[id];
  return S.layers.find((l) => l.id === lid) || S.layers.find((l) => l.default) || S.layers[S.layers.length - 1];
}
export const pathOf = (kind, id) => {
  const l = layerOf(kind, id);
  return `${l?.path ? l.path + '/' : ''}${S.kinds[kind]}/${id}.toml`;
};
/** Can this entity be edited here (writable layer, server allows writes)? */
export const isWritable = (kind, id) => !!layerOf(kind, id)?.writable;

export function loadBundle(b) {
  S.project = b.project || {};
  S.kinds = Object.fromEntries(b.kinds.map((k) => [k.name, k.dir]));
  S.layers = b.layers || [];
  S.origins = b.origins || {};
  S.ents = {};
  S.base = {};
  for (const k of b.kinds) {
    S.ents[k.name] = b.entities[k.name] || {};
    for (const [id, v] of Object.entries(S.ents[k.name])) S.base[key(k.name, id)] = JSON.stringify(v);
  }
  S.deleted.clear();
  S.diagnostics = b.diagnostics || [];
  S.region = S.project.default_region || Object.keys(S.ents.region || {})[0] || 'shanghai';
}

export function isDirty(kind, id) {
  const k = key(kind, id);
  if (S.deleted.has(k)) return true;
  const e = S.ents[kind]?.[id];
  return e !== undefined && JSON.stringify(e) !== S.base[k];
}

export function dirtyList() {
  const out = [];
  for (const [kind, m] of Object.entries(S.ents))
    for (const id of Object.keys(m)) if (isDirty(kind, id)) out.push({ kind, id, state: S.base[key(kind, id)] === undefined ? 'new' : 'modified' });
  for (const k of S.deleted) {
    const [kind, ...rest] = k.split(':');
    out.push({ kind, id: rest.join(':'), state: 'deleted' });
  }
  return out;
}

/** Mark an entity as saved with its current content. */
export function markSaved(kind, id) {
  const k = key(kind, id);
  if (S.deleted.has(k)) {
    S.deleted.delete(k);
    delete S.base[k];
  } else {
    S.base[k] = JSON.stringify(S.ents[kind][id]);
  }
  S.touched.add(pathOf(kind, id));
}

export function revert(kind, id) {
  const k = key(kind, id);
  S.deleted.delete(k);
  if (S.base[k] === undefined) delete S.ents[kind][id];
  else S.ents[kind][id] = JSON.parse(S.base[k]);
}

export function removeEntity(kind, id) {
  const k = key(kind, id);
  if (S.base[k] !== undefined) {
    S.deleted.add(k);
    S._deletedCopies = S._deletedCopies || {};
    S._deletedCopies[k] = clone(S.ents[kind][id]);
  }
  delete S.ents[kind][id];
}

export function restoreDeleted(kind, id) {
  const k = key(kind, id);
  S.deleted.delete(k);
  S.ents[kind][id] = JSON.parse(S.base[k]);
}

// ---------------------------------------------------------------- derived

export const stopId = (s) => (typeof s === 'string' ? s : s?.station);

/** Station id → Set(line id). */
export function stationLines() {
  const m = new Map();
  for (const [lid, l] of Object.entries(S.ents.line || {}))
    for (const r of l.routes || [])
      for (const s of r.stops || []) {
        const sid = stopId(s);
        if (!m.has(sid)) m.set(sid, new Set());
        m.get(sid).add(lid);
      }
  return m;
}

/** Unique adjacent station pairs of a line: [{a, b, routes}] in route order. */
export function linePairs(line) {
  const seen = new Map();
  for (const r of line.routes || []) {
    const ids = (r.stops || []).map(stopId);
    const n = ids.length;
    const last = r.loop && n > 2 ? n : n - 1;
    for (let i = 0; i < last; i++) {
      const a = ids[i];
      const b = ids[(i + 1) % n];
      if (!a || !b || a === b) continue;
      const k = a < b ? `${a}|${b}` : `${b}|${a}`;
      if (!seen.has(k)) seen.set(k, { a, b, key: k });
    }
  }
  return [...seen.values()];
}

export function findSegment(line, a, b) {
  const segs = line.segments || [];
  let s = segs.find((x) => x.from === a && x.to === b);
  if (s) return { seg: s, reversed: false };
  s = segs.find((x) => x.from === b && x.to === a);
  if (s) return { seg: s, reversed: true };
  return null;
}

/** Points from station a to station b, including stored waypoints. */
export function segmentLatLngs(line, a, b) {
  const sa = S.ents.station[a]?.location;
  const sb = S.ents.station[b]?.location;
  if (!sa || !sb) return null;
  const f = findSegment(line, a, b);
  let via = (f?.seg.via || []).map((p) => [p.lat, p.lon]);
  if (f?.reversed) via = via.reverse();
  return [[sa.lat, sa.lon], ...via, [sb.lat, sb.lon]];
}

export function networkOf(lineId) {
  return lineId.split('/')[0];
}

export function stationCode(lineId, route, idx) {
  const stop = route.stops[idx];
  if (stop && typeof stop === 'object' && stop.code) return stop.code;
  const line = S.ents.line[lineId];
  const fmt = S.ents.network?.[networkOf(lineId)]?.code_format;
  if (!fmt || !line?.number) return '';
  return fmt.replace(/\{(line|seq)(?::0?(\d+))?\}/g, (_, k, w) => {
    const v = k === 'line' ? String(line.number) : String(idx + 1);
    return w ? v.padStart(+w, '0') : v;
  });
}

export function lineVisible(id, l) {
  if (S.hiddenLines.has(id)) return false;
  if (S.statusFilter.size && !S.statusFilter.has(l.status || 'concept')) return false;
  if (S.orgFilter.size && l.org) return S.orgFilter.has(l.org);
  if (S.orgFilter.size) {
    const orgs = new Set((l.routes || []).flatMap((r) => (r.stops || []).map((s) => S.ents.station[stopId(s)]?.org)));
    if (![...S.orgFilter].some((o) => orgs.has(o))) return false;
  }
  return true;
}

export function lineLabel(l) {
  return l.number ? `${l.number}` : '';
}

export function orgName(org) {
  const o = S.ents.org?.[org];
  return o ? o.name?.short || o.name?.zh || org : org;
}

export function campusName(org, campus) {
  const c = (S.ents.org?.[org]?.campuses || []).find((x) => x.id === campus);
  return c ? c.name?.zh || campus : campus;
}

/** Next free line number (e.g. `UJ-3`) for a school, following the network's number_format. */
export function nextLineNumber(network, org) {
  const fmt = S.ents.network?.[network]?.number_format;
  const code = S.ents.org?.[org]?.code || '';
  if (!fmt) return '';
  const used = new Set(
    Object.entries(S.ents.line || {})
      .filter(([id, l]) => id.startsWith(network + '/') && l.number)
      .map(([, l]) => l.number),
  );
  for (let n = 1; ; n++) {
    const num = fmt.replace('{n}', n).replace('{org}', code);
    if (!used.has(num)) return num;
  }
}

/** OSM track geometry for a line bound with role "track" (from the metro layer cache). */
export function trackPaths(line) {
  const data = S.osm.metro;
  const targets = (line.bindings || []).filter((b) => b.role === 'track').map((b) => b.target.replace(/^osm:/, ''));
  if (!data || !targets.length) return null;
  const hit = data.lines.filter((l) => l.osm.some((o) => targets.includes(o)));
  return hit.length ? hit.flatMap((l) => l.paths) : null;
}

export const hasTrackBinding = (line) => (line.bindings || []).some((b) => b.role === 'track');
