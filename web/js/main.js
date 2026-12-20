// Entry point: boot, sidebar, selection, pick modes, saving and downloading.

import { Api } from './api.js';
import { S, loadBundle, isDirty, dirtyList, markSaved, key, pathOf, stationLines, lineVisible, orgName, stopId, hasTrackBinding, layerOf } from './state.js';
import * as M from './map.js';
import { renderInspector } from './inspector.js';
import { ctl } from './ctl.js';
import { $, $$, h, toast, zh, modal, downloadBlob, contrastText, debounce } from './util.js';
import { renderDiff, diffLines, diffStats } from './diff.js';
import { openPrHelper, prTarget } from './pr.js';

const STATUS_ZH = {
  concept: '构想',
  planned: '规划',
  'under-construction': '在建',
  operating: '运营',
  suspended: '停运',
  closed: '废止',
};
ctl.STATUS_ZH = STATUS_ZH;

// ---------------------------------------------------------------- rendering

function renderAll() {
  M.renderMur();
  renderSidebar();
  renderInspector();
  updateBadges();
  writeHash();
}
ctl.renderAll = renderAll;
ctl.renderMapAndLists = () => {
  M.renderMur();
  renderSidebar();
  updateBadges();
};

function updateBadges() {
  const d = dirtyList().length;
  const dc = $('#dirty-count');
  dc.textContent = d;
  dc.className = 'badge' + (d ? ' warn' : '');
  const errs = S.diagnostics.filter((x) => x.severity === 'error').length;
  const warns = S.diagnostics.length - errs;
  const b = $('#diag-count');
  b.textContent = errs ? errs : warns;
  b.className = 'badge' + (errs ? ' err' : warns ? ' warn' : '');
  b.title = `${errs} 个错误，${warns} 个警告`;
}

function lineItem(id, l) {
  const cb = h('input', { type: 'checkbox', checked: !S.hiddenLines.has(id), title: '显示/隐藏' });
  cb.addEventListener('click', (e) => e.stopPropagation());
  cb.addEventListener('change', () => {
    if (cb.checked) S.hiddenLines.delete(id);
    else S.hiddenLines.add(id);
    ctl.renderMapAndLists();
  });
  const sw = h('span.swatch', { style: { background: l.color || '#888', color: l.text_color || contrastText(l.color) } }, l.number || '·');
  const nStops = new Set((l.routes || []).flatMap((r) => (r.stops || []).map(stopId))).size;
  return h(
    'div.item',
    {
      class: 'item' + (S.sel?.kind === 'line' && S.sel.id === id ? ' selected' : ''),
      onclick: () => select('line', id, { fit: true }),
      title: id,
    },
    cb,
    sw,
    h('span.name', zh(l.name, id), h('span.sub', ` ${nStops} 站`)),
    h('span.status', STATUS_ZH[l.status] || l.status || '构想'),
    isDirty('line', id) ? h('span.dirty-dot', { title: '未保存' }) : null,
  );
}

function renderSidebar() {
  // lines grouped by network
  const q = $('#line-search').value.trim().toLowerCase();
  const list = $('#line-list');
  list.replaceChildren();
  const byNet = {};
  for (const [id, l] of Object.entries(S.ents.line || {})) {
    if (q && !(`${id} ${zh(l.name)} ${l.name?.en || ''} ${l.number || ''}`.toLowerCase().includes(q))) continue;
    (byNet[id.split('/')[0]] ||= []).push([id, l]);
  }
  for (const [net, arr] of Object.entries(byNet)) {
    const n = S.ents.network?.[net];
    const layer = layerOf('network', net);
    list.append(h('div.group-head', `${zh(n?.name, net)}${n?.name?.short ? ` (${n.name.short})` : ''}`,
      layer ? h('span.status', { style: { marginLeft: '6px' }, title: layer.path }, `${zh(layer.name, layer.id)}${layer.writable ? '' : ' · 只读'}`) : null));
    arr.sort((a, b) => String(a[1].number || 'zz').localeCompare(String(b[1].number || 'zz'), 'zh', { numeric: true }));
    for (const [id, l] of arr) list.append(lineItem(id, l));
  }

  // status & org chips
  const statuses = [...new Set(Object.values(S.ents.line || {}).map((l) => l.status || 'concept'))];
  $('#status-filter').replaceChildren(
    h('span.small.muted', '状态'),
    ...statuses.map((st) =>
      h('span.chip', { class: 'chip' + (S.statusFilter.has(st) ? ' on' : ''), onclick: () => toggleSet(S.statusFilter, st) }, STATUS_ZH[st] || st),
    ),
  );
  $('#org-filter').replaceChildren(
    h('span.small.muted', '学校'),
    ...Object.keys(S.ents.org || {}).map((o) =>
      h('span.chip', { class: 'chip' + (S.orgFilter.has(o) ? ' on' : ''), onclick: () => toggleSet(S.orgFilter, o), title: zh(S.ents.org[o].name) }, orgName(o)),
    ),
  );

  renderStationList();
  renderRealList();
}

function toggleSet(set, v) {
  if (set.has(v)) set.delete(v);
  else set.add(v);
  ctl.renderMapAndLists();
}

function renderStationList() {
  const q = $('#station-search').value.trim().toLowerCase();
  const list = $('#station-list');
  list.replaceChildren();
  const served = stationLines();
  const rows = Object.entries(S.ents.station || {}).filter(
    ([id, s]) => !q || `${id} ${zh(s.name)} ${s.name?.en || ''}`.toLowerCase().includes(q),
  );
  rows.sort((a, b) => a[0].localeCompare(b[0]));
  let area = null;
  for (const [id, s] of rows.slice(0, 400)) {
    const ar = id.split('/')[0];
    if (ar !== area) {
      area = ar;
      list.append(h('div.group-head', ar));
    }
    const ls = [...(served.get(id) || [])];
    list.append(
      h(
        'div.item',
        { class: 'item' + (S.sel?.kind === 'station' && S.sel.id === id ? ' selected' : ''), onclick: () => select('station', id, { fit: true }) },
        h('span.name', zh(s.name, id), h('span.sub', ' ' + id.split('/')[1])),
        ...ls.slice(0, 5).map((lid) => {
          const l = S.ents.line[lid];
          return h('span.swatch', { style: { background: l.color, color: l.text_color || contrastText(l.color), minWidth: '18px', height: '16px' } }, l.number || '');
        }),
        isDirty('station', id) ? h('span.dirty-dot') : null,
      ),
    );
  }
  if (rows.length > 400) list.append(h('div.hint', `还有 ${rows.length - 400} 个，请输入关键字筛选`));
}

function renderRealList() {
  const list = $('#real-line-list');
  list.replaceChildren();
  const data = S.osm.metro;
  if (!data || !S.osmOn.metro) return;
  list.append(h('div.group-head', `地铁线路（${data.lines.length}）`));
  for (const l of data.lines) {
    const cb = h('input', { type: 'checkbox', checked: !S.realHidden.has(l.key) });
    cb.addEventListener('change', () => {
      if (cb.checked) S.realHidden.delete(l.key);
      else S.realHidden.add(l.key);
      M.renderReal('metro');
    });
    list.append(
      h(
        'label.item',
        cb,
        h('span.swatch', { style: { background: l.colour || '#888', color: contrastText(l.colour || '#888') } }, l.ref || '·'),
        h('span.name', l.name || l.ref),
      ),
    );
  }
}

// ---------------------------------------------------------------- selection

const isNarrow = () => window.matchMedia('(max-width: 760px)').matches;

function select(kind, id, { fit = false } = {}) {
  const prevLine = S.sel?.kind === 'line' ? S.sel.id : null;
  S.sel = kind ? { kind, id } : null;
  if (!(kind === 'line' && id === prevLine)) {
    S.segEdit = null;
    S.routeCursor = null;
  }
  if (S.pick && !S.pick.keepOnSelect) endPick();
  if (kind && isNarrow()) $('#sidebar').classList.add('collapsed');
  renderAll();
  if (fit && kind === 'line') M.fitLine(id);
  if (fit && kind === 'station') M.fitStations([id]);
}
ctl.select = select;

// ---------------------------------------------------------------- pick mode

function startPick(what, prompt, cb, opts = {}) {
  S.pick = { what, prompt, cb, ...opts };
  document.body.classList.add('picking');
  const b = $('#mode-banner');
  b.replaceChildren(prompt, h('button', { onclick: () => endPick() }, '完成 / Esc'));
  b.hidden = false;
}
function endPick() {
  S.pick = null;
  document.body.classList.remove('picking');
  $('#mode-banner').hidden = true;
  renderInspector();
}
ctl.startPick = startPick;
ctl.endPick = endPick;

function consumePick(...args) {
  const p = S.pick;
  if (!p.sticky) endPick();
  p.cb(...args);
}

const hooks = {
  onMapClick(e) {
    if (S.pick?.what === 'map') return consumePick(e.latlng);
    if (S.pick) return;
    if (S.segEdit) {
      S.segEdit = null;
      return renderAll();
    }
    if (S.sel && !['changes', 'diagnostics'].includes(S.sel.kind)) select(null);
  },
  onStationClick(sid) {
    if (S.pick?.what === 'station') return consumePick(sid);
    // binding to a real station entity (e.g. base/stations/shmetro/…)
    if (S.pick?.what === 'real-station') return consumePick('entity', { entity: sid });
    if (S.pick) return;
    select('station', sid);
  },
  onLineClick(id, a, b, e) {
    if (S.pick) return;
    if (a && S.mode === 'edit' && S.sel?.kind === 'line' && S.sel.id === id) {
      if (S.segEdit && S.segEdit.line === id && M.segKey(S.segEdit.a, S.segEdit.b) === M.segKey(a, b)) {
        M.insertWaypoint(e.latlng);
      } else {
        S.segEdit = { line: id, a, b };
        toast('已选中区间：点击该区间加途经点，拖动途经点调整，右键删除');
      }
      return renderAll();
    }
    select('line', id);
  },
  onRealStationClick(layer, st, e) {
    if (S.pick?.what === 'real-station') return consumePick(layer, st);
    if (S.pick) return;
    showRealStationPopup(layer, st, e.latlng);
  },
  onRealLineClick(layer, line, e) {
    if (S.pick?.what === 'real-line') return consumePick(layer, line);
    if (S.pick) return;
    M.popup(
      e.latlng,
      h(
        'div.popup',
        h('h4', line.name || line.ref || '(未命名)'),
        h('div.small.muted', [line.route, line.network].filter(Boolean).join(' · ')),
        h('div.small', ...line.osm.slice(0, 4).flatMap((o) => [h('a', { href: `https://www.openstreetmap.org/${o}`, target: '_blank', rel: 'noopener' }, o), ' '])),
      ),
    );
  },
  onEdited() {
    renderAll();
  },
};

function showRealStationPopup(layer, st, latlng) {
  const target = 'osm:' + st.osm;
  const boundBy = Object.entries(S.ents.station || {}).filter(([, s]) => (s.bindings || []).some((b) => b.target === target));
  const selSt = S.sel?.kind === 'station' ? S.sel.id : null;
  const content = h(
    'div.popup',
    h('h4', st.name, st.name_en ? h('span.small.muted', ' ' + st.name_en) : null),
    h('div.small.muted', `${layer === 'rail' ? '国铁' : '地铁'} · ${(st.lines || []).join(' / ') || '—'}`),
    h('div.small', h('a', { href: `https://www.openstreetmap.org/${st.osm}`, target: '_blank', rel: 'noopener' }, st.osm)),
    boundBy.length ? h('div.small', '已绑定：', ...boundBy.map(([id, s]) => h('button.link', { onclick: () => select('station', id) }, zh(s.name, id) + ' '))) : null,
    S.mode === 'edit'
      ? h(
          'div.row',
          selSt && !boundBy.some(([id]) => id === selSt)
            ? h('button.btn.small', { onclick: () => { ctl.bindReal(selSt, layer, st); M.closePopup(); } }, `绑定到「${zh(S.ents.station[selSt].name)}」`)
            : null,
          h('button.btn.small', { onclick: () => { M.closePopup(); ctl.newStationAt(st, layer); } }, '在此新建虚拟站台'),
        )
      : null,
  );
  M.popup(latlng, content);
}

// ---------------------------------------------------------------- save / download

async function saveOne({ kind, id, state }) {
  if (state === 'deleted') await S.api.del(kind, id);
  else await S.api.put(kind, id, S.ents[kind][id]);
  markSaved(kind, id);
}

async function previewAll(items) {
  const parts = [];
  for (const it of items) {
    let old = '';
    let neu = '';
    if (it.state === 'deleted') {
      old = await S.api.raw(pathOf(it.kind, it.id)).catch(() => '');
    } else {
      const r = await S.api.preview(it.kind, it.id, S.ents[it.kind][it.id], pathOf(it.kind, it.id));
      old = r.old || '';
      neu = r.new;
    }
    parts.push({ ...it, old, neu });
  }
  return parts;
}

ctl.saveItems = async (items) => {
  if (!items.length) return toast('没有需要保存的修改');
  if (!S.api.canPreview) return toast('此部署未包含编辑引擎（wasm），无法生成文件');
  let parts;
  try {
    parts = await previewAll(items);
  } catch (e) {
    return toast('预览失败：' + e.message, 5000);
  }
  const body = h('div');
  for (const p of parts) {
    const st = diffStats(diffLines(p.old, p.neu));
    body.append(h('div.diff-file', `${pathOf(p.kind, p.id)}  `, h('span.small.muted', `${{ new: '新建', modified: '修改', deleted: '删除' }[p.state]} +${st.add} −${st.del}`)));
    body.append(renderDiff(p.old, p.neu));
  }
  const actions = [{ label: '取消', value: null }];
  if (S.api.canWrite) actions.push({ label: `写入 ${parts.length} 个文件`, value: 'save', primary: true });
  const canPr = parts.some((p) => prTarget(p.kind, p.id));
  if (canPr) actions.push({ label: '在 GitHub 提交 PR…', value: 'pr', primary: !S.api.canWrite });
  actions.push({ label: '下载这些文件', value: 'download' });
  const v = await modal({ title: S.api.canWrite ? '保存预览（只会改动下列行）' : '修改预览（只会改动下列行）', body, actions, wide: true });
  if (v === 'pr') return openPrHelper(parts);
  if (v === 'save') {
    let ok = 0;
    for (const it of items) {
      try {
        await saveOne(it);
        ok++;
      } catch (e) {
        toast(`${pathOf(it.kind, it.id)}：${e.message}`, 6000);
        break;
      }
    }
    toast(`已保存 ${ok} 个文件`);
    await refreshDiagnostics();
    renderAll();
  } else if (v === 'download') {
    await downloadZip(parts);
  }
};

async function downloadZip(parts) {
  const overrides = {};
  const deleted = [];
  for (const p of parts) {
    if (p.state === 'deleted') deleted.push(pathOf(p.kind, p.id));
    else overrides[pathOf(p.kind, p.id)] = p.neu;
  }
  if (deleted.length) overrides['_deleted.txt'] = '以下文件应删除：\n' + deleted.join('\n') + '\n';
  const blob = await S.api.exportZip(Object.keys(overrides).length ? [] : ['railway.toml'], overrides);
  downloadBlob('railway-changes.zip', blob);
}

async function refreshDiagnostics() {
  try {
    const d = await S.api.check();
    if (d) S.diagnostics = d;
  } catch {
    /* ignore */
  }
}
ctl.refreshDiagnostics = refreshDiagnostics;

async function onDownload() {
  const dirty = dirtyList();
  if (S.api.static) {
    if (!dirty.length || !S.api.canPreview) {
      return modal({
        title: '下载',
        body: h('p', '这是静态部署：在「编辑」模式修改后，可以在这里下载修改过的文件或直接去 GitHub 提交 PR。完整数据请到 Git 仓库获取；单个文件可在右侧详情里「查看源文件」。'),
      });
    }
    try {
      return downloadZip(await previewAll(dirty));
    } catch (e) {
      return toast('下载失败：' + e.message, 5000);
    }
  }
  const body = h(
    'div',
    h('p', '配置文件按「一实体一文件」组织，解压后覆盖到仓库的 data/ 目录即可提交合并请求。'),
    h('ul', h('li', `本次会话已保存的文件：${S.touched.size} 个`), h('li', `尚未保存的修改：${dirty.length} 个（会按保存后的格式生成）`)),
  );
  const v = await modal({
    title: '下载配置文件',
    body,
    actions: [
      { label: '取消', value: null },
      { label: '全部数据 (zip)', value: 'all' },
      { label: '仅修改过的文件 (zip)', value: 'changed', primary: true },
    ],
  });
  try {
    if (v === 'all') {
      if (dirty.length) toast('注意：未保存的修改不会包含在「全部数据」中', 4000);
      downloadBlob('railway-data.zip', await S.api.exportZip());
    } else if (v === 'changed') {
      const parts = dirty.length ? await previewAll(dirty) : [];
      const overrides = {};
      for (const p of parts) if (p.state !== 'deleted') overrides[pathOf(p.kind, p.id)] = p.neu;
      const deleted = parts.filter((p) => p.state === 'deleted').map((p) => pathOf(p.kind, p.id));
      if (deleted.length) overrides['_deleted.txt'] = '以下文件应删除：\n' + deleted.join('\n') + '\n';
      const paths = [...S.touched].filter((p) => !(p in overrides));
      if (!paths.length && !Object.keys(overrides).length) return toast('还没有任何修改');
      downloadBlob('railway-changes.zip', await S.api.exportZip(paths.length ? paths : ['railway.toml'], overrides));
    }
  } catch (e) {
    toast('下载失败：' + e.message, 5000);
  }
}

// ---------------------------------------------------------------- real layers

async function loadReal(layer, refresh = false) {
  const status = $('#real-status');
  status.textContent = refresh ? '正在从 OSM 重新下载（可能需要一两分钟）…' : '加载中…';
  try {
    if (refresh || !S.osm[layer]) S.osm[layer] = await S.api.osm(S.region, layer, refresh);
    const t = S.osm[layer].fetched_at;
    status.textContent = t ? `数据时间 ${new Date(t * 1000).toLocaleDateString()}` : '';
  } catch (e) {
    status.textContent = '加载失败：' + e.message;
    S.osmOn[layer] = false;
    $(`#real-${layer}`).checked = false;
  }
  M.renderReal(layer);
  M.renderMur();
  renderRealList();
}

// ---------------------------------------------------------------- URL hash

function writeHash() {
  if (!M.map) return;
  const c = M.map.getCenter();
  let s = `#${M.map.getZoom()}/${c.lat.toFixed(5)}/${c.lng.toFixed(5)}`;
  if (S.sel?.kind === 'station' || S.sel?.kind === 'line') s += `/${S.sel.kind}:${S.sel.id}`;
  history.replaceState(null, '', s);
}

function readHash() {
  const m = location.hash.match(/^#(\d+)\/([\d.-]+)\/([\d.-]+)(?:\/(station|line):(.+))?$/);
  if (!m) return;
  M.map.setView([+m[2], +m[3]], +m[1]);
  if (m[4] && S.ents[m[4]]?.[decodeURIComponent(m[5])]) S.sel = { kind: m[4], id: decodeURIComponent(m[5]) };
}

// ---------------------------------------------------------------- boot

function setMode(mode) {
  if (mode === 'edit' && !S.api.canPreview) return toast('此部署未包含编辑引擎，只能浏览');
  S.mode = mode;
  document.body.classList.toggle('editing', mode === 'edit');
  $$('#mode-switch button').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  if (mode === 'view') {
    S.segEdit = null;
    if (S.pick) endPick();
  }
  if (mode === 'edit' && !S.api.canWrite) toast('在线编辑：修改后「预览」，再在 GitHub 提交 PR 或下载文件', 5000);
  renderAll();
}

function wireUi() {
  $$('#mode-switch button').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));
  $$('.tabs button').forEach((b) =>
    b.addEventListener('click', () => {
      $$('.tabs button').forEach((x) => x.classList.toggle('active', x === b));
      $$('.pane').forEach((p) => p.classList.toggle('active', p.dataset.pane === b.dataset.tab));
    }),
  );
  $('#toggle-sidebar').addEventListener('click', () => {
    $('#sidebar').classList.toggle('collapsed');
    setTimeout(() => M.map.invalidateSize(), 50);
  });
  $('#line-search').addEventListener('input', debounce(renderSidebar, 150));
  $('#station-search').addEventListener('input', debounce(renderStationList, 150));
  $('#lines-all').addEventListener('click', () => {
    S.hiddenLines.clear();
    ctl.renderMapAndLists();
  });
  $('#lines-none').addEventListener('click', () => {
    Object.keys(S.ents.line).forEach((id) => S.hiddenLines.add(id));
    ctl.renderMapAndLists();
  });
  $('#show-transfers').addEventListener('change', (e) => {
    S.showTransfers = e.target.checked;
    M.renderMur();
  });
  $('#show-labels').addEventListener('change', (e) => M.setLabels(e.target.checked));
  $('#smooth-lines').addEventListener('change', (e) => {
    S.smooth = e.target.checked;
    M.renderMur();
  });
  for (const layer of ['metro', 'rail']) {
    $(`#real-${layer}`).addEventListener('change', (e) => {
      S.osmOn[layer] = e.target.checked;
      if (e.target.checked && !S.osm[layer]) loadReal(layer);
      else {
        M.renderReal(layer);
        renderRealList();
      }
    });
  }
  $('#real-orm').addEventListener('change', (e) => M.setOrm(e.target.checked));
  $('#real-refresh').addEventListener('click', async () => {
    for (const layer of ['metro', 'rail']) if (S.osmOn[layer]) await loadReal(layer, true);
  });
  $('#btn-changes').addEventListener('click', () => select('changes'));
  $('#btn-diagnostics').addEventListener('click', async () => {
    await refreshDiagnostics();
    select('diagnostics');
  });
  $('#btn-download').addEventListener('click', onDownload);
  $('#insp-close').addEventListener('click', () => select(null));
  $('#new-station').addEventListener('click', () => ctl.newStationPick());
  $('#new-line').addEventListener('click', () => ctl.newLine());
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && S.pick) endPick();
  });
  window.addEventListener('beforeunload', (e) => {
    if (dirtyList().length) e.preventDefault();
  });
  M.map.on('moveend', writeHash);
}

async function boot() {
  S.api = await Api.connect();
  let bundle;
  try {
    bundle = await S.api.bundle();
  } catch (e) {
    document.body.replaceChildren(h('p', { style: { padding: '20px' } }, '无法加载数据：' + e.message));
    return;
  }
  loadBundle(bundle);
  const title = S.project.title?.zh || '铁路地图';
  $('#title').textContent = title;
  document.title = `${title} · 真实地图`;
  if (isNarrow()) $('#sidebar').classList.add('collapsed');
  M.initMap($('#map'), hooks);
  wireUi();
  // Console handle for scripting / debugging: railway.S.ents.station[…]
  window.railway = { S, ctl, map: M.map, hooks, renderAll };
  readHash();
  if (!S.api.canPreview) {
    $('#mode-switch').hidden = true;
    $('#btn-changes').hidden = true;
  }
  // ?layers=metro,rail,orm&mode=edit — handy for sharing links
  const qs = new URLSearchParams(location.search);
  for (const l of (qs.get('layers') || '').split(',').filter(Boolean)) {
    const cb = $(`#real-${l}`);
    if (cb) {
      cb.checked = true;
      cb.dispatchEvent(new Event('change'));
    }
  }
  if (qs.get('mode') === 'edit') setMode('edit');
  renderAll();
  if (!location.hash.includes('/')) {
    // frame the community network (the real metro covers all of Shanghai)
    const def = S.layers.find((l) => l.default)?.id;
    const mine = Object.keys(S.ents.station || {}).filter((id) => !def || S.origins.station?.[id] === def);
    const all = mine.length ? mine : Object.keys(S.ents.station || {});
    if (all.length) M.fitStations(all);
  }
  // Real lines bound to OSM tracks: fetch the cached geometry in the background.
  if (Object.values(S.ents.line || {}).some(hasTrackBinding) && !S.osm.metro) {
    S.api
      .osm(S.region, 'metro')
      .then((d) => {
        S.osm.metro = d;
        M.renderMur();
        if (S.osmOn.metro) M.renderReal('metro');
      })
      .catch((e) => toast('真实线路走向加载失败，暂以直线显示：' + e.message, 5000));
  }
}

window.addEventListener('error', (e) => toast('脚本错误：' + e.message, 8000));
window.addEventListener('unhandledrejection', (e) => toast('脚本错误：' + (e.reason?.message || e.reason), 8000));

boot();

export { key };
