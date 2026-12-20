// Smooth line rendering: a centripetal Catmull–Rom spline through every
// station and waypoint of a route. The curve passes exactly through the
// stations (markers stay on the line), has a continuous tangent at each of
// them, and the centripetal parameterisation avoids loops/overshoot at
// sharp turns. Rendering only — the data files keep stations + waypoints.

import { S, stopId, segmentLatLngs } from './state.js';

const M_LAT = 110540;
const M_LON = 111320;

function toXY(p, c) {
  return [p[1] * M_LON * c, p[0] * M_LAT];
}
function toLL(q, c) {
  return [q[1] / M_LAT, q[0] / (M_LON * c)];
}

/** Point at t∈[0,1] between p1 and p2 (centripetal, alpha = 0.5). */
function catmull(p0, p1, p2, p3, t) {
  const d = (a, b) => Math.max(Math.hypot(b[0] - a[0], b[1] - a[1]) ** 0.5, 1e-6);
  const t1 = d(p0, p1);
  const t2 = t1 + d(p1, p2);
  const t3 = t2 + d(p2, p3);
  const u = t1 + (t2 - t1) * t;
  const lerp = (a, b, ta, tb) => [
    ((tb - u) / (tb - ta)) * a[0] + ((u - ta) / (tb - ta)) * b[0],
    ((tb - u) / (tb - ta)) * a[1] + ((u - ta) / (tb - ta)) * b[1],
  ];
  const a1 = lerp(p0, p1, 0, t1);
  const a2 = lerp(p1, p2, t1, t2);
  const a3 = lerp(p2, p3, t2, t3);
  const b1 = lerp(a1, a2, 0, t2);
  const b2 = lerp(a2, a3, t1, t3);
  return lerp(b1, b2, t1, t2);
}

/** Sample the spline through `pts` (planar) from index i to j. */
function sample(pts, i, j, loop) {
  const n = pts.length;
  const at = (k) => {
    if (k >= 0 && k < n) return pts[k];
    if (loop) return pts[(k + n - 1) % (n - 1)]; // first == last
    // mirror the end point to get a natural end tangent
    const [e, f] = k < 0 ? [pts[0], pts[1]] : [pts[n - 1], pts[n - 2]];
    return f ? [2 * e[0] - f[0], 2 * e[1] - f[1]] : e;
  };
  const out = [pts[i]];
  for (let k = i; k < j; k++) {
    const p1 = pts[k];
    const p2 = pts[k + 1];
    const len = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
    const steps = Math.max(4, Math.min(48, Math.round(len / 12)));
    for (let s = 1; s <= steps; s++) out.push(s === steps ? p2 : catmull(at(k - 1), p1, p2, at(k + 2), s / steps));
  }
  return out;
}

/** Should this line be drawn smooth? (global toggle + per-line `smooth = false`) */
export const isSmooth = (line) => S.smooth && line.smooth !== false;

/**
 * Curves of a line: Map "a|b" (sorted station ids) → [[lat, lon], …] running
 * from the smaller id to the larger one (the order the renderer uses).
 */
export function lineCurves(line) {
  const out = new Map();
  for (const r of line.routes || []) {
    const ids = (r.stops || []).map(stopId).filter(Boolean);
    const loop = !!r.loop && ids.length > 2;
    const seq = loop ? [...ids, ids[0]] : ids;
    // split into runs of consecutive stations that have coordinates
    let run = [];
    const flush = () => {
      if (run.length >= 2) addRun(line, run, loop && run.length === seq.length, out);
      run = [];
    };
    for (const sid of seq) {
      if (S.ents.station[sid]?.location) run.push(sid);
      else flush();
    }
    flush();
  }
  return out;
}

function addRun(line, seq, loop, out) {
  const c = Math.cos((S.ents.station[seq[0]].location.lat * Math.PI) / 180);
  const pts = [];
  const idx = [];
  for (let k = 0; k < seq.length; k++) {
    if (k === 0) {
      const p = S.ents.station[seq[0]].location;
      pts.push(toXY([p.lat, p.lon], c));
      idx.push(0);
      continue;
    }
    const seg = segmentLatLngs(line, seq[k - 1], seq[k]) || [];
    for (const p of seg.slice(1)) pts.push(toXY(p, c));
    idx.push(pts.length - 1);
  }
  for (let k = 1; k < seq.length; k++) {
    const a = seq[k - 1];
    const b = seq[k];
    if (a === b) continue;
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    if (out.has(key)) continue;
    const ll = sample(pts, idx[k - 1], idx[k], loop).map((q) => toLL(q, c));
    out.set(key, a < b ? ll : ll.reverse());
  }
}
