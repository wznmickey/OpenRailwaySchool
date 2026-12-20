// Leaflet map: base tiles, the fictional network, real OSM layers and the
// drag handles used while editing.

import { S, stationLines, linePairs, segmentLatLngs, lineVisible, stopId, findSegment, trackPaths, isWritable } from './state.js';

const writable = (sid) => (isWritable('station', sid) ? 1 : 0);
import { h, round7, zh, throttleFrame, distM } from './util.js';
import { lineCurves, isSmooth } from './curve.js';

/* global L */

export let map;
let murLayer, transferLayer, bindLayer, handleLayer, stationLayer;
const realLayers = {};
let canvas;
let hooks = {};

// Polyline drawn with a perpendicular pixel offset so that lines sharing a
// corridor run side by side instead of on top of each other.
const OffsetPolyline = L.Polyline.extend({
  _projectLatlngs(latlngs, result, projectedBounds) {
    const start = result.length;
    L.Polyline.prototype._projectLatlngs.call(this, latlngs, result, projectedBounds);
    const off = this.options.offset || 0;
    if (!off) return;
    for (let i = start; i < result.length; i++) result[i] = offsetRing(result[i], off);
  },
});

function offsetRing(pts, d) {
  const n = pts.length;
  if (n < 2) return pts;
  const normals = [];
  for (let i = 0; i < n - 1; i++) {
    const dx = pts[i + 1].x - pts[i].x;
    const dy = pts[i + 1].y - pts[i].y;
    const len = Math.hypot(dx, dy) || 1;
    normals.push([-dy / len, dx / len]);
  }
  return pts.map((p, i) => {
    let nx, ny;
    if (i === 0) [nx, ny] = normals[0];
    else if (i === n - 1) [nx, ny] = normals[n - 2];
    else {
      const [ax, ay] = normals[i - 1];
      const [bx, by] = normals[i];
      nx = ax + bx;
      ny = ay + by;
      const len = Math.hypot(nx, ny) || 1;
      // miter length, clamped to avoid spikes at sharp corners
      const cos = (ax * nx + ay * ny) / len;
      const scale = 1 / Math.max(cos, 0.5);
      nx = (nx / len) * scale;
      ny = (ny / len) * scale;
    }
    return L.point(p.x + nx * d, p.y + ny * d);
  });
}

export function initMap(el, h_) {
  hooks = h_;
  const region = S.ents.region?.[S.region];
  const c = region?.center || { lat: 31.03, lon: 121.44 };
  map = L.map(el, { zoomControl: true, preferCanvas: false }).setView([c.lat, c.lon], region?.zoom || 13);
  canvas = L.canvas({ padding: 0.3 });

  // OSM standard tiles; the grey/dark variants are the same tiles with a CSS
  // filter (see .tiles-grey/.tiles-dark in app.css), so no API key is needed.
  const osmTiles = (cls) =>
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      className: cls,
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    });
  const grey = osmTiles('tiles-grey');
  const osm = osmTiles('');
  const dark = osmTiles('tiles-dark');
  realLayers.orm = L.tileLayer('https://{s}.tiles.openrailwaymap.org/standard/{z}/{x}/{y}.png', {
    maxZoom: 19,
    opacity: 0.8,
    attribution: 'Style: <a href="https://www.openrailwaymap.org/">OpenRailwayMap</a> (CC-BY-SA)',
  });
  const dk = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  (dk ? dark : grey).addTo(map);
  L.control.layers({ 'OSM 灰度': grey, 'OSM 标准': osm, 'OSM 深色': dark }, {}, { position: 'topright' }).addTo(map);
  L.control.scale({ imperial: false }).addTo(map);

  for (const [name, z] of [['realLines', 380], ['realStations', 390], ['links', 395], ['murLines', 410], ['murStations', 420], ['handles', 640]]) {
    map.createPane(name).style.zIndex = z;
  }
  realLayers.metro = L.layerGroup();
  realLayers.rail = L.layerGroup();
  transferLayer = L.layerGroup().addTo(map);
  bindLayer = L.layerGroup().addTo(map);
  murLayer = L.layerGroup().addTo(map);
  stationLayer = L.layerGroup().addTo(map);
  handleLayer = L.layerGroup().addTo(map);

  map.on('click', (e) => hooks.onMapClick?.(e));
  map.on('zoomend', updateLabelVisibility);
  updateLabelVisibility();
  return map;
}

function updateLabelVisibility() {
  const hide = !S.showLabels || map.getZoom() < 15;
  map.getContainer().classList.toggle('hide-labels', hide);
}
export function setLabels(on) {
  S.showLabels = on;
  updateLabelVisibility();
}

// ---------------------------------------------------------------- MUR network

export function renderMur({ handles = true } = {}) {
  murLayer.clearLayers();
  stationLayer.clearLayers();
  transferLayer.clearLayers();
  bindLayer.clearLayers();

  const lines = Object.entries(S.ents.line || {}).filter(([id, l]) => lineVisible(id, l));
  const selLine = S.sel?.kind === 'line' ? S.sel.id : null;
  const selStation = S.sel?.kind === 'station' ? S.sel.id : null;

  // pair key → lines using it (for side-by-side offsets)
  const corridor = new Map();
  const perLine = [];
  for (const [id, l] of lines) {
    // Real lines bound to OSM track geometry are drawn as-is (no offsets).
    const track = trackPaths(l);
    if (track) {
      const faded = selLine && selLine !== id;
      const pl = L.polyline(track, {
        pane: 'murLines',
        color: l.color || '#888',
        weight: selLine === id ? 6 : 4,
        opacity: faded ? 0.15 : 0.85,
        dashArray: l.status === 'under-construction' ? '8 6' : null,
        smoothFactor: 1.5,
      });
      pl.on('click', (e) => {
        L.DomEvent.stopPropagation(e);
        hooks.onLineClick?.(id, null, null, e);
      });
      pl.bindTooltip(`${l.number ? l.number + ' · ' : ''}${zh(l.name, id)}`, { sticky: true });
      murLayer.addLayer(pl);
      continue;
    }
    const pairs = linePairs(l);
    perLine.push([id, l, pairs]);
    for (const p of pairs) {
      if (!corridor.has(p.key)) corridor.set(p.key, []);
      corridor.get(p.key).push(id);
    }
  }
  for (const ids of corridor.values()) ids.sort();

  const W = 5;
  for (const [id, l, pairs] of perLine) {
    const faded = selLine && selLine !== id;
    const curves = isSmooth(l) ? lineCurves(l) : null;
    for (const p of pairs) {
      // draw from the lexicographically smaller station so offsets agree
      const [a, b] = p.a < p.b ? [p.a, p.b] : [p.b, p.a];
      const pts = curves?.get(p.key) || segmentLatLngs(l, a, b);
      if (!pts) continue;
      const ids = corridor.get(p.key);
      const k = ids.indexOf(id);
      const offset = (k - (ids.length - 1) / 2) * W;
      const seg = findSegment(l, a, b)?.seg;
      const dashed = l.style === 'dashed' || l.status === 'under-construction' || seg?.status === 'under-construction';
      const isSeg = S.segEdit && S.segEdit.line === id && p.key === segKey(S.segEdit.a, S.segEdit.b);
      const opacity = faded ? 0.18 : 0.95;
      const pl = new OffsetPolyline(pts, {
        pane: 'murLines',
        color: l.color || '#888',
        weight: isSeg ? W + 3 : W,
        opacity,
        offset,
        dashArray: dashed ? '8 6' : null,
        lineCap: 'butt',
        lineJoin: 'round',
        interactive: true,
      });
      // Overlays: national-rail style (white ties) and two-colour lines.
      const overlay =
        l.style === 'rail' ? { color: '#fff', weight: 2, dashArray: '6 6' }
        : l.style === 'dual' && l.secondary_color ? { color: l.secondary_color, weight: 2 }
        : null;
      if (overlay && !dashed) {
        murLayer.addLayer(new OffsetPolyline(pts, { pane: 'murLines', offset, opacity, lineCap: 'butt', interactive: false, ...overlay }));
      }
      pl.on('click', (e) => {
        L.DomEvent.stopPropagation(e);
        hooks.onLineClick?.(id, p.a, p.b, e);
      });
      pl.bindTooltip(`${l.number ? l.number + ' · ' : ''}${zh(l.name, id)}`, { sticky: true });
      murLayer.addLayer(pl);
    }
  }

  // stations: visibility first, then draw (framework stations below community
  // ones, so a virtual platform sitting on a real station stays clickable)
  const served = stationLines();
  const visibleLines = new Set(lines.map(([id]) => id));
  const visibleStations = new Set();
  const shown = new Map();
  for (const [sid, s] of Object.entries(S.ents.station || {})) {
    const ls = served.get(sid);
    const shownBy = ls ? [...ls].filter((x) => visibleLines.has(x)) : [];
    const orphan = !ls || ls.size === 0;
    if (!shownBy.length && !(orphan && (!S.orgFilter.size || S.orgFilter.has(s.org)))) continue;
    if (!s.location) continue;
    visibleStations.add(sid);
    shown.set(sid, { s, shownBy, orphan });
  }
  const order = [...shown.keys()].sort((a, b) => (writable(a) - writable(b)) || a.localeCompare(b));
  for (const sid of order) {
    const { s, shownBy, orphan } = shown.get(sid);
    // virtual platform of a visible real station right underneath?
    const host = (s.bindings || []).find((b) => {
      if ((b.role || 'platform') !== 'platform' || !b.target.startsWith('station:')) return false;
      const t = S.ents.station[b.target.slice(8)];
      return visibleStations.has(b.target.slice(8)) && t?.location && distM(t.location, s.location) < 40;
    });
    const inter = shownBy.length > 1 || (s.bindings || []).some((b) => (b.role || 'platform') === 'platform');
    const col = shownBy.length === 1 ? S.ents.line[shownBy[0]].color : '#222';
    const faded = selLine && !shownBy.includes(selLine);
    const m = L.circleMarker([s.location.lat, s.location.lon], {
      pane: 'murStations',
      radius: sid === selStation ? 8 : host ? 3 : inter ? 5.5 : 4,
      color: sid === selStation ? '#1f6feb' : orphan ? '#999' : col,
      weight: host ? 1.5 : inter ? 2.5 : 2,
      fillColor: host ? col : '#fff',
      fillOpacity: faded ? 0.4 : 1,
      opacity: faded ? 0.4 : 1,
      dashArray: orphan ? '2 2' : null,
    });
    if (!host) {
      m.bindTooltip(zh(s.name, sid), {
        permanent: true,
        direction: 'right',
        offset: [5, 0],
        className: 'stn-label',
        interactive: false,
      });
    } else {
      m.bindTooltip(`${zh(s.name, sid)}（虚拟站台）`, { direction: 'top' });
    }
    m.on('click', (e) => {
      L.DomEvent.stopPropagation(e);
      hooks.onStationClick?.(sid, e);
    });
    stationLayer.addLayer(m);
  }

  // virtual transfers (dashed connectors between nearby stations)
  if (S.showTransfers) {
    const done = new Set();
    for (const [sid, s] of Object.entries(S.ents.station || {})) {
      for (const t of s.transfers || []) {
        const o = S.ents.station[t.to];
        if (!o?.location || !s.location) continue;
        if (!visibleStations.has(sid) && !visibleStations.has(t.to)) continue;
        const k = sid < t.to ? sid + '|' + t.to : t.to + '|' + sid;
        if (done.has(k)) continue;
        done.add(k);
        transferLayer.addLayer(
          L.polyline(
            [
              [s.location.lat, s.location.lon],
              [o.location.lat, o.location.lon],
            ],
            { pane: 'links', color: '#777', weight: 3, dashArray: '2 5', opacity: 0.8, interactive: false },
          ),
        );
      }
    }
  }

  // bindings to real stations
  for (const [sid, s] of Object.entries(S.ents.station || {})) {
    if (!visibleStations.has(sid)) continue;
    for (const b of s.bindings || []) {
      const r = bindingTarget(b.target);
      if (!r || !s.location) continue;
      if (distM(s.location, r) < 15) continue;
      bindLayer.addLayer(
        L.polyline(
          [
            [s.location.lat, s.location.lon],
            [r.lat, r.lon],
          ],
          { pane: 'links', color: '#1f6feb', weight: 2, dashArray: '4 4', opacity: 0.8, interactive: false },
        ),
      );
    }
  }
  if (handles) renderHandles();
}

export const segKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

function realStationIndex() {
  const m = new Map();
  for (const layer of ['metro', 'rail'])
    for (const s of S.osm[layer]?.stations || []) m.set('osm:' + s.osm, s);
  return m;
}

/** Binding target → { name, lat, lon } (OSM object or another station entity). */
export function bindingTarget(target) {
  if (target.startsWith('station:')) {
    const st = S.ents.station[target.slice(8)];
    return st?.location ? { name: zh(st.name), lat: st.location.lat, lon: st.location.lon, entity: target.slice(8) } : null;
  }
  return realStationIndex().get(target) || null;
}

export function findRealStation(target) {
  return realStationIndex().get(target);
}

// ---------------------------------------------------------------- edit handles

// While dragging, redraw lines/stations but keep the handle being dragged.
const rerender = throttleFrame(() => {
  renderMur({ handles: false });
  hooks.onGeometryEdited?.();
});

export function renderHandles() {
  handleLayer.clearLayers();
  if (S.mode !== 'edit') return;
  // Station drag handle
  if (S.sel?.kind === 'station') {
    const s = S.ents.station[S.sel.id];
    if (s?.location) {
      const m = L.marker([s.location.lat, s.location.lon], {
        pane: 'handles',
        draggable: true,
        icon: L.divIcon({ className: '', html: '<div class="handle"></div>', iconSize: [14, 14], iconAnchor: [7, 7] }),
        title: '拖动以移动车站',
      });
      m.on('drag', (e) => {
        const p = e.target.getLatLng();
        s.location = { ...s.location, lat: round7(p.lat), lon: round7(p.lng) };
        if (s.location_source && s.location_source !== 'manual') s.location_source = 'manual';
        rerenderStationsOnly();
      });
      m.on('dragend', () => hooks.onEdited?.());
      handleLayer.addLayer(m);
    }
  }
  // Segment waypoint handles
  if (S.segEdit) {
    const { line: lid, a, b } = S.segEdit;
    const line = S.ents.line[lid];
    if (!line) return;
    const f = findSegment(line, a, b);
    const via = f?.seg.via || [];
    via.forEach((p, i) => {
      const m = L.marker([p.lat, p.lon], {
        pane: 'handles',
        draggable: true,
        icon: L.divIcon({ className: '', html: '<div class="handle via"></div>', iconSize: [10, 10], iconAnchor: [5, 5] }),
        title: '拖动调整走向；右键/双击删除',
      });
      m.on('drag', (e) => {
        const ll = e.target.getLatLng();
        via[i] = { lat: round7(ll.lat), lon: round7(ll.lng) };
        rerenderLinesOnly();
      });
      m.on('dragend', () => hooks.onEdited?.());
      const del = (e) => {
        L.DomEvent.stop(e);
        via.splice(i, 1);
        if (!via.length) line.segments = line.segments.filter((x) => x !== f.seg);
        if (line.segments && !line.segments.length) delete line.segments;
        hooks.onEdited?.();
      };
      m.on('contextmenu', del);
      m.on('dblclick', del);
      handleLayer.addLayer(m);
    });
  }
}

const rerenderStationsOnly = rerender;
const rerenderLinesOnly = rerender;

/** Insert a waypoint into the segment being edited at the clicked position. */
export function insertWaypoint(latlng) {
  const { line: lid, a, b } = S.segEdit;
  const line = S.ents.line[lid];
  let f = findSegment(line, a, b);
  if (!f) {
    line.segments = line.segments || [];
    const seg = { from: a, to: b, via: [] };
    line.segments.push(seg);
    f = { seg, reversed: false };
  }
  f.seg.via = f.seg.via || [];
  const sa = S.ents.station[f.seg.from].location;
  const sb = S.ents.station[f.seg.to].location;
  const pts = [sa, ...f.seg.via, sb].map((p) => map.latLngToLayerPoint([p.lat, p.lon]));
  const c = map.latLngToLayerPoint(latlng);
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i < pts.length - 1; i++) {
    const d = L.LineUtil.pointToSegmentDistance(c, pts[i], pts[i + 1]);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  f.seg.via.splice(best, 0, { lat: round7(latlng.lat), lon: round7(latlng.lng) });
}

// ---------------------------------------------------------------- real layers

export function renderReal(layer) {
  const g = realLayers[layer];
  g.clearLayers();
  const data = S.osm[layer];
  if (!data || !S.osmOn[layer]) {
    map.removeLayer(g);
    return;
  }
  for (const line of data.lines) {
    if (S.realHidden.has(line.key)) continue;
    if (layer === 'rail') {
      const base = L.polyline(line.paths, {
        pane: 'realLines',
        renderer: canvas,
        color: line.highspeed ? '#6b4f9e' : '#555',
        weight: 3.5,
        opacity: 0.75,
      });
      const ties = L.polyline(line.paths, {
        pane: 'realLines',
        renderer: canvas,
        color: '#fff',
        weight: 1.5,
        dashArray: '6 6',
        opacity: 0.9,
        interactive: false,
      });
      base.on('click', (e) => hooks.onRealLineClick?.(layer, line, e));
      base.bindTooltip(line.name || '(未命名铁路)', { sticky: true });
      g.addLayer(base).addLayer(ties);
    } else {
      const constr = line.route === 'construction';
      const pl = L.polyline(line.paths, {
        pane: 'realLines',
        renderer: canvas,
        color: line.colour || (constr ? '#8a8f98' : '#888'),
        weight: 3,
        opacity: constr ? 0.7 : 0.55,
        dashArray: constr ? '5 5' : null,
      });
      pl.on('click', (e) => hooks.onRealLineClick?.(layer, line, e));
      pl.bindTooltip(line.name || line.ref, { sticky: true });
      g.addLayer(pl);
    }
  }
  for (const st of data.stations) {
    const m = L.circleMarker([st.lat, st.lon], {
      pane: 'realStations',
      renderer: canvas,
      radius: layer === 'rail' ? 5 : 3.5,
      color: layer === 'rail' ? '#222' : '#555',
      weight: 1.5,
      fillColor: '#fff',
      fillOpacity: 1,
    });
    m.bindTooltip(`${st.name}${st.lines?.length ? ' · ' + st.lines.join('/') : ''}`, { direction: 'top', className: 'real-label' });
    m.on('click', (e) => {
      L.DomEvent.stopPropagation(e);
      hooks.onRealStationClick?.(layer, st, e);
    });
    g.addLayer(m);
  }
  g.addTo(map);
}

export function setOrm(on) {
  if (on) realLayers.orm.addTo(map);
  else map.removeLayer(realLayers.orm);
}

export function popup(latlng, content) {
  return L.popup({ maxWidth: 320 }).setLatLng(latlng).setContent(content).openOn(map);
}

export function closePopup() {
  map.closePopup();
}

export function fitStations(ids) {
  const pts = ids.map((id) => S.ents.station[id]?.location).filter(Boolean).map((p) => [p.lat, p.lon]);
  if (pts.length === 1) map.setView(pts[0], Math.max(map.getZoom(), 16));
  else if (pts.length) map.fitBounds(pts, { padding: [40, 40], maxZoom: 17 });
}

export function fitLine(id) {
  const l = S.ents.line[id];
  if (!l) return;
  fitStations((l.routes || []).flatMap((r) => (r.stops || []).map(stopId)));
}

export function panTo(lat, lon, zoom) {
  map.setView([lat, lon], zoom || Math.max(map.getZoom(), 16));
}

export { h };
