// Right-hand panel: details in view mode, forms in edit mode, plus the
// changes list and diagnostics.

import {
  S, key, pathOf, isDirty, dirtyList, stationLines, stopId, stationCode, revert, removeEntity,
  restoreDeleted, findSegment, linePairs, networkOf, orgName, campusName, layerOf, isWritable, nextLineNumber,
} from './state.js';
import * as M from './map.js';
import { ctl } from './ctl.js';
import { $, h, zh, toast, modal, field, round7, randomSlug, ID_SEG, clone, contrastText, distM } from './util.js';

const MODES = {
  metro: '地铁', 'light-rail': '轻轨', tram: '有轨电车', monorail: '单轨', maglev: '磁浮', suburban: '市域',
  intercity: '城际', 'high-speed': '高铁', 'people-mover': '旅客捷运', cable: '索道', bus: '公交', other: '其他',
};
const STATUSES = ['concept', 'planned', 'under-construction', 'operating', 'suspended', 'closed'];
const ROLES = { platform: '共站（虚拟站台）', transfer: '站外换乘', nearby: '邻近', track: '共线' };
const TRANSFER_KINDS = { virtual: '虚拟换乘', 'in-station': '站内换乘', walk: '步行' };
const KNOWN_STATION_KEYS = new Set(['name', 'org', 'campus', 'location', 'location_source', 'platforms', 'transfers', 'bindings', 'note', 'osm', 'status']);
const KNOWN_LINE_KEYS = new Set(['name', 'number', 'color', 'text_color', 'mode', 'status', 'style', 'train_type', 'routes', 'segments', 'bindings', 'note', 'secondary_color', 'org', 'operator', 'smooth']);

let wasHidden = true;

export function renderInspector() {
  const insp = $('#inspector');
  const body = $('#insp-body');
  const title = $('#insp-title');
  const sel = S.sel;
  const hide = !sel || ((sel.kind === 'station' || sel.kind === 'line') && !S.ents[sel.kind][sel.id]);
  insp.hidden = hide;
  if (hide !== wasHidden) {
    wasHidden = hide;
    setTimeout(() => M.map?.invalidateSize(), 0);
  }
  if (hide) return;
  const scroll = body.scrollTop;
  body.replaceChildren();
  title.replaceChildren();
  const edit = S.mode === 'edit' && (!['station', 'line'].includes(sel.kind) || isWritable(sel.kind, sel.id));
  if (['station', 'line'].includes(sel.kind)) body.append(layerNote(sel.kind, sel.id));
  if (sel.kind === 'station') stationPanel(sel.id, title, body, edit);
  else if (sel.kind === 'line') linePanel(sel.id, title, body, edit);
  else if (sel.kind === 'changes') changesPanel(title, body);
  else if (sel.kind === 'diagnostics') diagnosticsPanel(title, body);
  body.scrollTop = scroll;
}

// ---------------------------------------------------------------- helpers

/** A small edit happened: redraw map and lists but keep the form (and focus). */
const changed = () => ctl.renderMapAndLists();
/** A structural edit: redraw everything including this panel. */
const structural = () => ctl.renderAll();

function textIn(obj, k, { placeholder = '', type = 'text', after, width } = {}) {
  const inp = h('input', { type, value: obj[k] ?? '', placeholder, style: width ? { width } : null });
  inp.addEventListener('change', () => {
    const v = inp.value.trim();
    if (v === '') delete obj[k];
    else obj[k] = type === 'number' ? Number(v) : v;
    after?.();
    changed();
  });
  return inp;
}

function selectIn(obj, k, options, { empty = null, after } = {}) {
  const sel = h('select');
  if (empty !== null) sel.append(h('option', { value: '' }, empty));
  for (const [v, label] of Object.entries(options)) sel.append(h('option', { value: v }, label));
  sel.value = obj[k] ?? '';
  sel.addEventListener('change', () => {
    if (sel.value === '') delete obj[k];
    else obj[k] = sel.value;
    after ? after() : changed();
  });
  return sel;
}

function nameFields(ent) {
  ent.name = ent.name || {};
  return [field('中文名', textIn(ent.name, 'zh', { placeholder: '必填' })), field('英文名', textIn(ent.name, 'en'))];
}

function swatch(lid, extra = '') {
  const l = S.ents.line[lid];
  if (!l) return h('span', lid);
  return h(
    'span.swatch',
    { style: { background: l.color, color: l.text_color || contrastText(l.color), cursor: 'pointer' }, title: zh(l.name, lid), onclick: () => ctl.select('line', lid, { fit: true }) },
    (l.number || '·') + extra,
  );
}

function stationLink(sid) {
  const s = S.ents.station[sid];
  return h('button.link', { onclick: () => ctl.select('station', sid, { fit: true }), title: sid }, s ? zh(s.name, sid) : `⚠ ${sid}`);
}

function fileBlock(kind, id) {
  const p = pathOf(kind, id);
  const pre = h('pre.src', { hidden: true });
  const btn = h('button.link', {
    onclick: async () => {
      if (!pre.hidden) return (pre.hidden = true);
      try {
        pre.textContent = await S.api.raw(p);
      } catch {
        pre.textContent = '（文件尚未保存）';
      }
      pre.hidden = false;
    },
  }, '查看源文件');
  return h('div', h('div.path', p), btn, pre);
}

function extraFields(ent, known) {
  const extra = Object.fromEntries(Object.entries(ent).filter(([k]) => !known.has(k)));
  if (!Object.keys(extra).length) return null;
  return [h('h3', '扩展字段'), h('pre.src', JSON.stringify(extra, null, 2))];
}

function advancedJson(kind, id) {
  const ta = h('textarea', { rows: 12 }, JSON.stringify(S.ents[kind][id], null, 2));
  const det = h(
    'details',
    h('summary.small', '高级：直接编辑 JSON（可添加任意扩展字段，如时刻表、车次等）'),
    ta,
    h('div.row', h('button.btn.small', {
      onclick: (e) => {
        e.preventDefault();
        try {
          const v = JSON.parse(ta.value);
          if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('必须是对象');
          S.ents[kind][id] = v;
          structural();
          toast('已应用');
        } catch (err) {
          toast('JSON 无效：' + err.message);
        }
      },
    }, '应用')),
  );
  return det;
}

function entityActions(kind, id, { onDelete } = {}) {
  const dirty = isDirty(kind, id);
  return h(
    'div.row',
    { style: { marginTop: '14px' } },
    h('button.btn.primary', { disabled: !dirty, onclick: () => ctl.saveItems(dirtyList().filter((x) => x.kind === kind && x.id === id)) }, !dirty ? '无修改' : S.api.canWrite ? '预览并保存…' : '预览 / 提交 PR…'),
    dirty && S.base[key(kind, id)] !== undefined
      ? h('button.btn', { onclick: () => { revert(kind, id); structural(); } }, '撤销修改')
      : null,
    h('span.spacer'),
    h('button.btn.danger', { onclick: onDelete }, '删除'),
  );
}

function layerNote(kind, id) {
  const l = layerOf(kind, id);
  if (!l) return '';
  const wrap = h('div.row.small', { style: { marginBottom: '6px' } },
    h('span.status', `${zh(l.name, l.id)}${l.writable ? '' : ' · 只读'}`));
  if (!l.writable && S.mode === 'edit') {
    wrap.append(h('span.muted', '主体框架数据不在此编辑。'));
    if (kind === 'station') {
      const st = S.ents.station[id];
      wrap.append(h('button.btn.small', {
        onclick: () => ctl.newStationAt({ lat: st.location.lat, lon: st.location.lon, name: zh(st.name), name_en: st.name?.en || '', entity: id }, 'entity'),
      }, '＋ 在此新建虚拟站台'));
    }
  }
  return wrap;
}

// ---------------------------------------------------------------- station

function stationPanel(id, title, body, edit) {
  const s = S.ents.station[id];
  title.append(...[zh(s.name, id), s.name?.en ? h('span.small.muted', ' ' + s.name.en) : null, isDirty('station', id) ? h('span.dirty-dot', { style: { marginLeft: '6px' } }) : null].filter(Boolean));
  const served = [...(stationLines().get(id) || [])];

  if (!edit) {
    const kv = h('div.kv');
    const add = (k, v) => v != null && v !== '' && kv.append(h('div', k), h('div', v));
    add('标识', h('code', id));
    if (s.org) add('学校', `${orgName(s.org)}${s.campus ? ' · ' + campusName(s.org, s.campus) : ''}`);
    if (s.location) add('坐标', `${s.location.lat}, ${s.location.lon}`);
    if (s.location_source) add('坐标来源', { osm: 'OSM 精确匹配', 'osm-approx': 'OSM 近似', estimated: '估算（待校正）', manual: '手动' }[s.location_source] || s.location_source);
    if (s.status) add('状态', ctl.STATUS_ZH[s.status] || s.status);
    if (s.osm) add('OSM', h('a', { href: `https://www.openstreetmap.org/${s.osm}`, target: '_blank', rel: 'noopener' }, s.osm));
    if (s.note) add('备注', s.note);
    body.append(kv);
    if (served.length) {
      body.append(h('h3', '线路'));
      const wrap = h('div.row');
      for (const lid of served) {
        const l = S.ents.line[lid];
        const codes = (l.routes || []).flatMap((r) => r.stops.map((st, i) => (stopId(st) === id ? stationCode(lid, r, i) : null)).filter(Boolean));
        wrap.append(swatch(lid), h('span.small', `${zh(l.name)}${codes.length ? ` (${[...new Set(codes)].join('/')})` : ''}`));
      }
      body.append(wrap);
    }
    if (s.platforms?.length) {
      body.append(h('h3', '站台'));
      for (const p of s.platforms) body.append(h('div.small', `${p.id}${p.length_m ? ` · ${p.length_m} m` : ''}${p.tracks ? ` · ${p.tracks} 线` : ''}${p.note ? ' · ' + p.note : ''}`));
    }
    if (s.transfers?.length) {
      body.append(h('h3', '换乘'));
      for (const t of s.transfers) body.append(h('div.small', stationLink(t.to), ' ', TRANSFER_KINDS[t.kind] || t.kind || ''));
    }
    const back = Object.entries(S.ents.station).filter(([oid, o]) => oid !== id && (o.transfers || []).some((t) => t.to === id));
    if (back.length) body.append(h('div.small.muted', '被换乘：', ...back.map(([oid]) => [stationLink(oid), ' '])));
    if (s.bindings?.length) {
      body.append(h('h3', '绑定的真实车站'));
      for (const b of s.bindings) body.append(bindingRow(id, b, false));
    }
    const vps = Object.entries(S.ents.station).filter(([, o]) => (o.bindings || []).some((b) => b.target === 'station:' + id));
    if (vps.length) {
      body.append(h('h3', '本站的虚拟站台 / 换乘'));
      for (const [oid, o] of vps) {
        const b = o.bindings.find((x) => x.target === 'station:' + id);
        const ls = [...(stationLines().get(oid) || [])];
        body.append(h('div.row.small', stationLink(oid), h('span.muted', ROLES[b.role || 'platform']), ...ls.map((l) => swatch(l))));
      }
    }
    body.append(...(extraFields(s, KNOWN_STATION_KEYS) || []), h('h3', '文件'), fileBlock('station', id));
    return;
  }

  // ---- edit form
  body.append(field('标识', h('code', id)), ...nameFields(s));
  const orgSel = selectIn(s, 'org', Object.fromEntries(Object.entries(S.ents.org || {}).map(([k, o]) => [k, zh(o.name, k)])), {
    empty: '（无）',
    after: () => {
      delete s.campus;
      structural();
    },
  });
  body.append(field('学校', orgSel));
  if (s.org) {
    const cps = Object.fromEntries((S.ents.org[s.org]?.campuses || []).map((c) => [c.id, zh(c.name, c.id)]));
    body.append(field('校区', selectIn(s, 'campus', cps, { empty: '（无）' })));
  }
  s.location = s.location || { lat: 0, lon: 0 };
  const lat = textIn(s.location, 'lat', { type: 'number', after: () => markManual(s) });
  const lon = textIn(s.location, 'lon', { type: 'number', after: () => markManual(s) });
  lat.step = lon.step = '0.000001';
  body.append(field('纬度', lat), field('经度', lon));
  body.append(h('p.hint', `坐标为 WGS-84（与 OSM 一致，非高德/百度的 GCJ-02）。拖动地图上的蓝色手柄即可移动车站。来源：${s.location_source || '—'}`));
  body.append(field('备注', textIn(s, 'note')));

  // platforms
  body.append(h('h3', '站台', h('span.spacer'), h('button.btn.small', {
    onclick: () => {
      s.platforms = s.platforms || [];
      let n = s.platforms.length + 1;
      while (s.platforms.some((p) => p.id === String(n))) n++;
      s.platforms.push({ id: String(n), length_m: 120 });
      structural();
    },
  }, '＋ 站台')));
  (s.platforms || []).forEach((p, i) => {
    body.append(h('div.card',
      h('div.row', 'id', textIn(p, 'id', { width: '50px' }), '长度(m)', textIn(p, 'length_m', { type: 'number', width: '70px' }), '股道', textIn(p, 'tracks', { type: 'number', width: '50px' }),
        h('button.icon-btn', { title: '删除', onclick: () => { s.platforms.splice(i, 1); if (!s.platforms.length) delete s.platforms; structural(); } }, '✕')),
      h('div.row', '备注', textIn(p, 'note', { width: '220px' })),
    ));
  });

  // transfers
  body.append(h('h3', '换乘', h('span.spacer'), h('button.btn.small', {
    onclick: () => ctl.startPick('station', '点击要换乘的车站', (to) => {
      if (to === id) return toast('不能换乘到自己');
      s.transfers = s.transfers || [];
      if (s.transfers.some((t) => t.to === to)) return toast('已存在');
      s.transfers.push({ to, kind: 'virtual' });
      structural();
    }),
  }, '＋ 点选车站')));
  (s.transfers || []).forEach((t, i) => {
    body.append(h('div.row', stationLink(t.to), selectIn(t, 'kind', TRANSFER_KINDS), h('button.icon-btn', { onclick: () => { s.transfers.splice(i, 1); if (!s.transfers.length) delete s.transfers; structural(); } }, '✕')));
  });

  // bindings
  body.append(h('h3', '绑定真实车站', h('span.spacer'), h('button.btn.small', {
    onclick: () => {
      ctl.startPick('real-station', '点击要绑定的真实车站（上海地铁站点；国铁站请先在「真实线网」打开图层）', (layer, st) => ctl.bindReal(id, layer, st));
    },
  }, '＋ 点选真实车站')));
  body.append(h('p.hint', '「共站（虚拟站台）」表示本站是真实车站里的一个虚拟站台；「站外换乘」表示步行换乘。'));
  for (const b of s.bindings || []) body.append(bindingRow(id, b, true));

  if (served.length) body.append(h('h3', '线路'), h('div.row', ...served.map((l) => swatch(l))));
  body.append(advancedJson('station', id), h('h3', '文件'), fileBlock('station', id));
  body.append(entityActions('station', id, { onDelete: () => deleteStation(id) }));
}

function markManual(s) {
  s.location_source = 'manual';
}

function ensureRealLayer() {
  if (!S.osmOn.metro && !S.osmOn.rail) {
    const cb = $('#real-metro');
    cb.checked = true;
    cb.dispatchEvent(new Event('change'));
  }
}

function bindingRow(sid, b, edit) {
  const s = S.ents.station[sid];
  const real = M.bindingTarget(b.target);
  const osmUrl = b.target.startsWith('osm:') ? `https://www.openstreetmap.org/${b.target.slice(4)}` : null;
  const d = real && s.location ? Math.round(distM(s.location, real)) : null;
  const link = real?.entity
    ? h('button.link.small', { onclick: () => ctl.select('station', real.entity, { fit: true }) }, b.target)
    : osmUrl ? h('a.small', { href: osmUrl, target: '_blank', rel: 'noopener' }, b.target) : h('span.small', b.target);
  const row = h('div.card',
    h('div.row', h('strong', b.name || real?.name || b.target), b.system ? h('span.status', b.system) : null, d != null ? h('span.small.muted', `${d} m`) : null, link),
  );
  if (edit) {
    row.append(h('div.row', '关系', selectIn(b, 'role', ROLES),
      real ? h('button.btn.small', { onclick: () => { s.location = { lat: round7(real.lat), lon: round7(real.lon) }; s.location_source = 'manual'; structural(); } }, '移到该站位置') : null,
      h('span.spacer'),
      h('button.icon-btn', { title: '解除绑定', onclick: () => { s.bindings = s.bindings.filter((x) => x !== b); if (!s.bindings.length) delete s.bindings; structural(); } }, '✕')));
  } else {
    row.append(h('div.small.muted', ROLES[b.role || 'platform'] || b.role));
  }
  return row;
}

/** Bind a community station to a real station entity (virtual platform). */
ctl.bindStation = (sid, target) => {
  const s = S.ents.station[sid];
  const t = S.ents.station[target];
  if (!t || target === sid) return toast('请选择另一个车站');
  s.bindings = s.bindings || [];
  if (s.bindings.some((b) => b.target === 'station:' + target)) return toast('已绑定');
  const d = s.location && t.location ? distM(s.location, t.location) : 0;
  s.bindings.push({ target: 'station:' + target, name: zh(t.name, target), role: d > 250 ? 'transfer' : 'platform' });
  toast(`已绑定到 ${zh(t.name)}${d > 250 ? '（距离较远，设为站外换乘）' : '（虚拟站台）'}`);
  structural();
};

ctl.bindReal = (sid, layer, st) => {
  if (layer === 'entity') return ctl.bindStation(sid, st.entity);
  const s = S.ents.station[sid];
  const target = 'osm:' + st.osm;
  s.bindings = s.bindings || [];
  if (s.bindings.some((b) => b.target === target)) return toast('已绑定');
  const d = s.location ? distM(s.location, st) : 0;
  s.bindings.push({ target, name: st.name, system: layer === 'rail' ? 'cr' : st.kind === 'tram' ? 'tram' : 'shmetro', role: d > 250 ? 'transfer' : 'platform' });
  toast(`已绑定到 ${st.name}${d > 250 ? '（距离较远，设为站外换乘）' : ''}`);
  structural();
};

async function deleteStation(id) {
  const users = [...(stationLines().get(id) || [])];
  const refs = Object.entries(S.ents.station).filter(([oid, o]) => oid !== id && (o.transfers || []).some((t) => t.to === id));
  const msg = users.length || refs.length
    ? `该站被 ${users.length} 条线路、${refs.length} 个换乘引用，删除时会一并从这些文件中移除（会产生对应文件的修改）。`
    : '确定删除该车站文件？';
  const v = await modal({ title: `删除 ${zh(S.ents.station[id].name, id)}`, body: h('p', msg), actions: [{ label: '取消', value: null }, { label: '删除', value: 'y', danger: true }] });
  if (v !== 'y') return;
  for (const lid of users) {
    const l = S.ents.line[lid];
    for (const r of l.routes || []) r.stops = r.stops.filter((x) => stopId(x) !== id);
    if (l.segments) {
      l.segments = l.segments.filter((x) => x.from !== id && x.to !== id);
      if (!l.segments.length) delete l.segments;
    }
  }
  for (const [, o] of refs) {
    o.transfers = o.transfers.filter((t) => t.to !== id);
    if (!o.transfers.length) delete o.transfers;
  }
  removeEntity('station', id);
  S.sel = null;
  structural();
}

// ---------------------------------------------------------------- line

function linePanel(id, title, body, edit) {
  const l = S.ents.line[id];
  title.append(...[swatch(id), ' ', zh(l.name, id), isDirty('line', id) ? h('span.dirty-dot', { style: { marginLeft: '6px' } }) : null].filter(Boolean));
  const tt = l.train_type ? S.ents['train-type']?.[l.train_type] : null;

  if (!edit) {
    const kv = h('div.kv');
    const add = (k, v) => v != null && v !== '' && kv.append(h('div', k), h('div', v));
    add('标识', h('code', id));
    add('所属', zh(S.ents.network?.[networkOf(id)]?.name, networkOf(id)));
    if (l.org) add('学校', zh(S.ents.org?.[l.org]?.name, l.org));
    add('运营', l.operator);
    add('英文名', l.name?.en);
    add('类型', MODES[l.mode] || l.mode);
    add('状态', ctl.STATUS_ZH[l.status] || l.status);
    if (tt) add('车型', `${zh(tt.name)}${tt.cars ? ` · ${tt.cars} 节` : ''}${tt.max_speed_kmh ? ` · ${tt.max_speed_kmh} km/h` : ''}`);
    add('备注', l.note);
    body.append(kv);
    const served = stationLines();
    for (const r of l.routes || []) {
      body.append(h('h3', `${zh(r.name, r.id === 'main' ? '主线' : r.id)}${r.loop ? '（环线）' : ''}`, h('span.small.muted', ` ${r.stops.length} 站`)));
      const ol = h('ol.stops');
      r.stops.forEach((st, i) => {
        const sid = stopId(st);
        const others = [...(served.get(sid) || [])].filter((x) => x !== id);
        ol.append(h('li', h('span.code', stationCode(id, r, i)), h('span.nm', stationLink(sid)), ...others.map((o) => swatch(o))));
      });
      body.append(ol);
    }
    if (l.bindings?.length) {
      body.append(h('h3', '绑定的真实线路'));
      for (const b of l.bindings) body.append(h('div.small', b.name || b.target, ' · ', ROLES[b.role] || b.role || ''));
    }
    body.append(...(extraFields(l, KNOWN_LINE_KEYS) || []), h('h3', '文件'), fileBlock('line', id));
    return;
  }

  // ---- edit form
  body.append(field('标识', h('code', id)), ...nameFields(l), field('编号', textIn(l, 'number', { placeholder: nextLineNumber(networkOf(id), l.org) || '如 UJ-3' })));
  body.append(field('学校', selectIn(l, 'org', Object.fromEntries(Object.entries(S.ents.org || {}).map(([k, o]) => [k, `${zh(o.name, k)}${o.code ? ` (${o.code})` : ''}`])), { empty: '（无）' })));
  const color = h('input', { type: 'color', value: /^#[0-9a-f]{6}$/i.test(l.color || '') ? l.color : '#888888' });
  const colorTxt = textIn(l, 'color', { after: () => (color.value = l.color || '#888888') });
  color.addEventListener('input', () => {
    l.color = color.value.toUpperCase();
    colorTxt.value = l.color;
    changed();
  });
  body.append(field('颜色', h('div.inline', color, colorTxt)));
  body.append(field('文字颜色', textIn(l, 'text_color', { placeholder: '#FFFFFF' })));
  body.append(field('类型', selectIn(l, 'mode', MODES, { empty: '—' })));
  body.append(field('状态', selectIn(l, 'status', Object.fromEntries(STATUSES.map((x) => [x, ctl.STATUS_ZH[x] || x])), { empty: '—' })));
  body.append(field('线型', selectIn(l, 'style', { dashed: '虚线', rail: '国铁（黑白）', dual: '双色（配合 secondary_color）' }, { empty: '实线' })));
  const smooth = h('input', { type: 'checkbox', checked: l.smooth !== false });
  smooth.addEventListener('change', () => {
    // default is smooth: only write `smooth = false` when turned off
    if (smooth.checked) delete l.smooth;
    else l.smooth = false;
    changed();
  });
  body.append(field('走向', h('label.small', smooth, ' 平滑曲线（取消则各站之间画直线）')));
  body.append(field('车型', selectIn(l, 'train_type', Object.fromEntries(Object.entries(S.ents['train-type'] || {}).map(([k, t]) => [k, zh(t.name, k)])), { empty: '—' })));
  body.append(field('备注', textIn(l, 'note')));

  // routes
  body.append(h('h3', '交路 / 支线', h('span.spacer'), h('button.btn.small', {
    onclick: () => {
      l.routes = l.routes || [];
      let n = l.routes.length + 1;
      while (l.routes.some((r) => r.id === `branch-${n}`)) n++;
      l.routes.push({ id: `branch-${n}`, stops: [] });
      S.routeCursor = { line: id, route: l.routes.length - 1, pos: -1 };
      structural();
    },
  }, '＋ 交路')));
  body.append(h('p.hint', '点 ▸ 设置插入位置，再点「点选车站添加」后在地图上依次点击车站。'));
  (l.routes || []).forEach((r, ri) => body.append(routeCard(id, l, r, ri)));

  // segments
  const pairs = linePairs(l);
  body.append(h('h3', '区间走向', h('span.small.muted', ` ${(l.segments || []).length}/${pairs.length} 段已设定`)));
  body.append(h('p.hint', '在地图上点击本线某个区间即可编辑：再次点击该区间添加途经点，拖动调整，右键或双击删除。'));
  for (const seg of l.segments || []) {
    const active = S.segEdit && S.segEdit.line === id && M.segKey(S.segEdit.a, S.segEdit.b) === M.segKey(seg.from, seg.to);
    body.append(h('div.row.small', { style: active ? { fontWeight: 600 } : null },
      stationLink(seg.from), '—', stationLink(seg.to), h('span.muted', ` ${(seg.via || []).length} 个途经点`), h('span.spacer'),
      h('button.btn.small', { onclick: () => { S.segEdit = { line: id, a: seg.from, b: seg.to }; M.fitStations([seg.from, seg.to]); structural(); } }, '编辑'),
      h('button.icon-btn', { title: '恢复为直线', onclick: () => { l.segments = l.segments.filter((x) => x !== seg); if (!l.segments.length) delete l.segments; if (active) S.segEdit = null; structural(); } }, '✕')));
  }

  // bindings to real lines
  body.append(h('h3', '绑定真实线路', h('span.spacer'), h('button.btn.small', {
    onclick: () => {
      ensureRealLayer();
      ctl.startPick('real-line', '点击地图上的真实线路（共线/共轨）', (layer, rl) => {
        l.bindings = l.bindings || [];
        const target = 'osm:' + rl.osm[0];
        if (l.bindings.some((b) => b.target === target)) return toast('已绑定');
        l.bindings.push({ target, name: rl.name || rl.ref, role: 'track' });
        structural();
      });
    },
  }, '＋ 点选')));
  (l.bindings || []).forEach((b, i) => body.append(h('div.row.small', b.name || b.target, selectIn(b, 'role', ROLES), h('span.spacer'),
    h('button.icon-btn', { onclick: () => { l.bindings.splice(i, 1); if (!l.bindings.length) delete l.bindings; structural(); } }, '✕'))));

  body.append(advancedJson('line', id), h('h3', '文件'), fileBlock('line', id));
  body.append(entityActions('line', id, {
    onDelete: async () => {
      const v = await modal({ title: `删除线路 ${zh(l.name, id)}`, body: h('p', '车站文件不会被删除。'), actions: [{ label: '取消', value: null }, { label: '删除', value: 'y', danger: true }] });
      if (v !== 'y') return;
      removeEntity('line', id);
      S.sel = null;
      structural();
    },
  }));
}

function routeCard(lid, l, r, ri) {
  const card = h('div.card');
  const cur = S.routeCursor && S.routeCursor.line === lid && S.routeCursor.route === ri ? S.routeCursor.pos : null;
  const nameObj = r.name || {};
  const nameIn = h('input', { value: nameObj.zh || '', placeholder: '交路名称（可选）', style: { width: '140px' } });
  nameIn.addEventListener('change', () => {
    const v = nameIn.value.trim();
    if (v) r.name = { ...(r.name || {}), zh: v };
    else if (r.name) {
      delete r.name.zh;
      if (!Object.keys(r.name).length) delete r.name;
    }
    changed();
  });
  const loop = h('input', { type: 'checkbox', checked: !!r.loop });
  loop.addEventListener('change', () => {
    if (loop.checked) r.loop = true;
    else delete r.loop;
    changed();
  });
  card.append(h('div.row', 'id', textIn(r, 'id', { width: '80px' }), nameIn, h('label.small', loop, '环线')));

  const ol = h('ol.stops');
  const setCursor = (pos) => {
    S.routeCursor = { line: lid, route: ri, pos };
    structural();
  };
  ol.append(h('li', { class: cur === -1 ? 'cursor' : '' }, h('button.icon-btn', { title: '插入到最前', onclick: () => setCursor(-1) }, '▸'), h('span.small.muted', '（起点之前）')));
  r.stops.forEach((st, i) => {
    const sid = stopId(st);
    const codeIn = h('input.code-in', { value: typeof st === 'object' ? st.code || '' : '', placeholder: stationCode(lid, { stops: r.stops.map(stopId) }, i) });
    codeIn.addEventListener('change', () => {
      const v = codeIn.value.trim();
      let obj = typeof st === 'object' ? st : { station: st };
      if (v) obj.code = v;
      else delete obj.code;
      r.stops[i] = Object.keys(obj).length === 1 ? obj.station : obj;
      changed();
    });
    const move = (d) => {
      const j = i + d;
      if (j < 0 || j >= r.stops.length) return;
      [r.stops[i], r.stops[j]] = [r.stops[j], r.stops[i]];
      structural();
    };
    ol.append(h('li', { class: cur === i ? 'cursor' : '' },
      h('button.icon-btn', { title: '在此之后插入', onclick: () => setCursor(i) }, '▸'),
      codeIn,
      h('span.nm', stationLink(sid)),
      h('button.icon-btn', { title: '上移', onclick: () => move(-1) }, '↑'),
      h('button.icon-btn', { title: '下移', onclick: () => move(1) }, '↓'),
      h('button.icon-btn', { title: '移除', onclick: () => { r.stops.splice(i, 1); cleanupSegments(l); structural(); } }, '✕')));
  });
  card.append(ol);
  const picking = S.pick?.what === 'station' && S.pick.route === ri && S.pick.line === lid;
  card.append(h('div.row',
    h('button.btn.small', {
      class: 'btn small' + (picking ? ' on' : ''),
      onclick: () => {
        if (picking) return ctl.endPick();
        if (!S.routeCursor || S.routeCursor.line !== lid || S.routeCursor.route !== ri) S.routeCursor = { line: lid, route: ri, pos: r.stops.length - 1 };
        ctl.startPick('station', `连续点击车站加入「${zh(l.name)} · ${r.id}」，Esc 结束`, (sid) => {
          const c = S.routeCursor;
          const at = c.pos + 1;
          if (r.stops.map(stopId)[at - 1] === sid) return toast('与前一站相同');
          r.stops.splice(at, 0, sid);
          c.pos = at;
          structural();
        }, { sticky: true, keepOnSelect: true, line: lid, route: ri });
        structural();
      },
    }, picking ? '结束添加' : '＋ 点选车站添加'),
    h('button.btn.small', { onclick: () => { r.stops.reverse(); structural(); } }, '反转'),
    h('span.spacer'),
    (l.routes.length > 1) ? h('button.btn.small.danger', { onclick: () => { l.routes.splice(ri, 1); cleanupSegments(l); S.routeCursor = null; structural(); } }, '删除交路') : null,
  ));
  return card;
}

/** Drop segment geometry for station pairs that are no longer adjacent. */
function cleanupSegments(l) {
  if (!l.segments) return;
  const keys = new Set(linePairs(l).map((p) => p.key));
  l.segments = l.segments.filter((s) => keys.has(M.segKey(s.from, s.to)));
  if (!l.segments.length) delete l.segments;
}

// ---------------------------------------------------------------- creation

function areaOptions() {
  return [...new Set(Object.keys(S.ents.station || {}).map((id) => id.split('/')[0]))].sort();
}

async function newStationDialog({ lat, lon, name = '', name_en = '', binding = null, appendTo = null }) {
  // Default directory/school: the selected station, else the nearest one (< 3 km).
  let refId = S.sel?.kind === 'station' ? S.sel.id : null;
  if (!refId) {
    let best = 3000;
    for (const [sid, x] of Object.entries(S.ents.station || {})) {
      if (!x.location) continue;
      const d = distM(x.location, { lat, lon });
      if (d < best) [best, refId] = [d, sid];
    }
  }
  const selSt = refId ? S.ents.station[refId] : null;
  const defArea = refId ? refId.split('/')[0] : ctl.lastArea || areaOptions()[0] || 'misc';
  const area = h('input', { value: defArea, list: 'area-list', placeholder: '如 sjtu-minhang' });
  const slug = h('input', { value: randomSlug('s'), placeholder: '小写拼音，如 xiayuan' });
  const nzh = h('input', { value: name, placeholder: '必填' });
  const nen = h('input', { value: name_en });
  const org = h('select', h('option', { value: '' }, '（无）'), ...Object.entries(S.ents.org || {}).map(([k, o]) => h('option', { value: k }, zh(o.name, k))));
  const campus = h('select');
  const fillCampus = () => {
    campus.replaceChildren(h('option', { value: '' }, '（无）'), ...(S.ents.org?.[org.value]?.campuses || []).map((c) => h('option', { value: c.id }, zh(c.name, c.id))));
  };
  org.addEventListener('change', fillCampus);
  campus.addEventListener('change', () => {
    const c = (S.ents.org?.[org.value]?.campuses || []).find((x) => x.id === campus.value);
    if (c?.area) area.value = c.area;
  });
  if (selSt?.org) {
    org.value = selSt.org;
    fillCampus();
    campus.value = selSt.campus || '';
  } else fillCampus();
  const body = h('div',
    h('datalist#area-list', ...areaOptions().map((a) => h('option', { value: a }))),
    field('中文名', nzh), field('英文名', nen), field('学校', org), field('校区', campus),
    field('目录', area), field('标识', slug),
    h('p.hint', '车站 id = 目录/标识，也就是文件路径 stations/目录/标识.toml。建议用拼音；随机后缀可避免多人同时新建时冲突。'),
    h('p.hint', `位置：${lat.toFixed(6)}, ${lon.toFixed(6)}`),
  );
  const id = () => `${area.value.trim()}/${slug.value.trim()}`;
  const v = await modal({
    title: binding ? `在「${name}」新建虚拟站台` : '新建车站',
    body,
    actions: [
      { label: '取消', value: null },
      {
        label: '创建', value: 'ok', primary: true,
        validate: () => {
          if (!nzh.value.trim()) return '请填写中文名';
          if (!ID_SEG.test(area.value.trim()) || !ID_SEG.test(slug.value.trim())) return '目录和标识只能用小写字母、数字和 -';
          if (S.ents.station[id()]) return '该 id 已存在';
          return null;
        },
      },
    ],
  });
  if (v !== 'ok') return;
  const sid = id();
  ctl.lastArea = area.value.trim();
  const ent = { name: { zh: nzh.value.trim() } };
  if (nen.value.trim()) ent.name.en = nen.value.trim();
  if (org.value) ent.org = org.value;
  if (campus.value) ent.campus = campus.value;
  ent.location = { lat: round7(lat), lon: round7(lon) };
  ent.location_source = binding ? 'osm' : 'manual';
  if (binding) ent.bindings = [binding];
  S.ents.station[sid] = ent;
  // Started while picking stops for a route: insert the new station there.
  const c = appendTo;
  if (c && S.ents.line[c.line]?.routes?.[c.route]) {
    const r = S.ents.line[c.line].routes[c.route];
    r.stops.splice(c.pos + 1, 0, sid);
    S.routeCursor = { ...c, pos: c.pos + 1 };
    toast('已新建并加入当前交路');
    structural();
    return;
  }
  ctl.select('station', sid);
}

ctl.newStationPick = () => {
  if (S.mode !== 'edit') return toast('请先切换到编辑模式');
  // Only when the user is in the middle of "点选车站添加" do we append to that route.
  const appendTo = S.pick?.what === 'station' && S.pick.line && S.routeCursor ? { ...S.routeCursor } : null;
  ctl.startPick('map', appendTo ? '点击地图放置新车站（将加入当前交路）' : '点击地图放置新车站', (ll) =>
    newStationDialog({ lat: ll.lat, lon: ll.lng, appendTo }),
  );
};

ctl.newStationAt = (st, layer) =>
  newStationDialog({
    lat: st.lat,
    lon: st.lon,
    name: st.name,
    name_en: st.name_en,
    binding: layer === 'entity'
      ? { target: 'station:' + st.entity, name: st.name, role: 'platform' }
      : { target: 'osm:' + st.osm, name: st.name, system: layer === 'rail' ? 'cr' : st.kind === 'tram' ? 'tram' : 'shmetro', role: 'platform' },
  });

ctl.newLine = async () => {
  // only networks that live in a writable layer
  const nets = Object.keys(S.ents.network || {}).filter((n) => isWritable('network', n));
  if (!nets.length) return toast('没有可写的线路网络');
  const net = h('select', ...nets.map((n) => h('option', { value: n }, zh(S.ents.network[n].name, n))));
  const orgs = Object.entries(S.ents.org || {});
  const org = h('select', ...orgs.map(([k, o]) => h('option', { value: k }, `${zh(o.name, k)}${o.code ? ` (${o.code})` : ''}`)));
  const selSt = S.sel?.kind === 'station' ? S.ents.station[S.sel.id] : null;
  if (selSt?.org) org.value = selSt.org;
  const num = h('input');
  const slug = h('input');
  const nzh = h('input');
  const col = h('input', { type: 'color', value: '#' + Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0') });
  const touched = new Set();
  const fill = () => {
    if (!touched.has(num)) num.value = nextLineNumber(net.value, org.value);
    const n = num.value.trim();
    if (!touched.has(slug)) slug.value = n.toLowerCase().replace(/[^a-z0-9-]/g, '');
    if (!touched.has(nzh)) nzh.value = n ? `${n}线` : '';
  };
  for (const el of [num, slug, nzh]) el.addEventListener('input', () => { touched.add(el); fill(); });
  net.addEventListener('change', fill);
  org.addEventListener('change', fill);
  fill();
  const fmt = () => S.ents.network[net.value]?.number_format;
  const body = h('div', field('所属网络', net), field('学校', org), field('编号', num), field('标识', slug), field('名称', nzh), field('颜色', col),
    h('p.hint', `编号格式 ${fmt() || '自由'}：U + 学校代码 + 序号，如 UJ-1（交大 J、华师大 H）。自动填入该校下一个未用序号；线路 id = 网络/标识，即文件 lines/网络/标识.toml。`));
  const v = await modal({
    title: '新建线路', body,
    actions: [{ label: '取消', value: null }, {
      label: '创建', value: 'ok', primary: true,
      validate: () => {
        if (!ID_SEG.test(slug.value.trim())) return '标识只能用小写字母、数字和 -';
        if (S.ents.line[`${net.value}/${slug.value.trim()}`]) return '该 id 已存在';
        if (!nzh.value.trim()) return '请填写名称';
        const dup = Object.entries(S.ents.line).find(([lid, l]) => lid.startsWith(net.value + '/') && num.value.trim() && l.number === num.value.trim());
        if (dup) return `编号 ${num.value} 已被 ${dup[0]} 使用`;
        return null;
      },
    }],
  });
  if (v !== 'ok') return;
  const id = `${net.value}/${slug.value.trim()}`;
  const color = col.value.toUpperCase();
  const ent = { name: { zh: nzh.value.trim(), en: `Line ${num.value.trim()}` } };
  if (num.value.trim()) ent.number = num.value.trim();
  if (org.value) ent.org = org.value;
  Object.assign(ent, { color, mode: 'metro', status: 'concept', text_color: contrastText(color) === '#000' ? '#000000' : '#FFFFFF', routes: [{ id: 'main', stops: [] }] });
  S.ents.line[id] = ent;
  S.routeCursor = { line: id, route: 0, pos: -1 };
  ctl.select('line', id);
  toast('线路已创建：点「＋ 点选车站添加」开始添加车站');
};

// ---------------------------------------------------------------- changes & diagnostics

function changesPanel(title, body) {
  title.append('修改');
  const items = dirtyList();
  const label = { new: '新建', modified: '修改', deleted: '删除' };
  if (!items.length) body.append(h('p.muted', '没有未保存的修改。'));
  else {
    body.append(h('div.row', h('button.btn.primary', { onclick: () => ctl.saveItems(items) }, `${S.api.canWrite ? '预览并保存' : '预览 / 提交 PR'}全部（${items.length}）`)));
    for (const it of items) {
      const ent = S.ents[it.kind]?.[it.id] || S._deletedCopies?.[key(it.kind, it.id)];
      body.append(h('div.item',
        h('span.status', label[it.state]),
        h('span.name', { onclick: () => it.state !== 'deleted' && ctl.select(it.kind, it.id, { fit: true }) }, zh(ent?.name, it.id), h('div.path', pathOf(it.kind, it.id))),
        h('button.btn.small', { onclick: () => ctl.saveItems([it]) }, '保存…'),
        h('button.btn.small', {
          onclick: () => {
            if (it.state === 'deleted') restoreDeleted(it.kind, it.id);
            else revert(it.kind, it.id);
            structural();
          },
        }, '撤销'),
      ));
    }
  }
  if (S.touched.size) {
    body.append(h('h3', '本次会话已写入的文件'));
    for (const p of S.touched) body.append(h('div.path', p));
    body.append(h('p.hint', '用 git diff 查看并提交；或点顶部「下载」获取这些文件。'));
  }
}

function diagnosticsPanel(title, body) {
  title.append('数据校验');
  const ds = S.diagnostics;
  body.append(h('p.hint', '基于已保存的文件（等同于 `railway check`）。合并他人的修改后请再运行一次。'));
  if (!ds.length) body.append(h('p', '✓ 没有发现问题'));
  for (const d of ds) {
    const can = d.kind && S.ents[d.kind]?.[d.id];
    body.append(h('div', { class: `diag ${d.severity}` },
      h('span.sev', d.severity === 'error' ? '错误 ' : '警告 '),
      can ? h('button.link', { onclick: () => ctl.select(d.kind, d.id, { fit: true }) }, d.path) : h('span.path', d.path),
      h('div', d.message)));
  }
}

export { clone };
