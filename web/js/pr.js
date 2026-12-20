// "Submit a PR" without any API automation: jump to GitHub's own web editor
// with the generated content, and let GitHub do fork + branch + PR.
//
//   modified file → content copied to clipboard + open /edit/<branch>/<path>
//   new file      → open /new/<branch>?filename=<path>&value=<content> (prefilled)
//   deleted file  → open /delete/<branch>/<path>
//   many files    → zip with branch-relative paths + open /upload/<branch>
//
// The target repo/branch comes from the layer's `github = { repo, branch }`
// in railway.toml; paths are relative to that branch (layer prefix removed).

import { S, layerOf, pathOf } from './state.js';
import { h, toast, modal, downloadBlob, zh } from './util.js';
import { makeZip } from './zip.js';

const GH = 'https://github.com';
const MAX_URL = 7000; // beyond this, prefilled /new URLs get unreliable

/** GitHub target for an entity, or null when its layer has no `github` config. */
export function prTarget(kind, id) {
  const l = layerOf(kind, id);
  const g = l?.github;
  if (!g?.repo) return null;
  const full = pathOf(kind, id);
  const rel = l.path && full.startsWith(l.path + '/') ? full.slice(l.path.length + 1) : full;
  return { repo: g.repo, branch: g.branch || 'main', path: rel };
}

const enc = (p) => p.split('/').map(encodeURIComponent).join('/');

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** Compare our base text with the branch head (read-only, unauthenticated). */
async function staleness(t, old) {
  try {
    const r = await fetch(`https://raw.githubusercontent.com/${t.repo}/${t.branch}/${enc(t.path)}`, { cache: 'no-store' });
    if (r.status === 404) return old == null ? 'ok' : 'missing';
    if (!r.ok) return 'unknown';
    return (await r.text()) === (old ?? '') ? 'ok' : 'changed';
  } catch {
    return 'unknown';
  }
}

/** parts: [{ kind, id, state, old, neu }] from the save preview. */
export async function openPrHelper(parts) {
  const items = parts.map((p) => ({ ...p, t: prTarget(p.kind, p.id) })).filter((p) => p.t);
  if (!items.length) return toast('这些文件所在的数据层没有配置 GitHub 仓库');
  const { repo, branch } = items[0].t;
  const names = items.map((p) => zh(S.ents[p.kind]?.[p.id]?.name, p.id));

  const rows = items.map((p) => {
    const status = h('span.small.muted', '检查中…');
    staleness(p.t, p.state === 'new' ? null : p.old).then((s) => {
      status.textContent = { ok: '✓ 与 GitHub 一致', changed: '⚠ GitHub 上已被修改，请刷新页面后重做', missing: '⚠ GitHub 上已不存在', unknown: '' }[s];
      status.style.color = s === 'ok' ? 'var(--ok)' : 'var(--warn)';
    });
    let btn;
    if (p.state === 'deleted') {
      btn = h('button.btn.small', { onclick: () => window.open(`${GH}/${repo}/delete/${enc(branch)}/${enc(p.t.path)}`, '_blank', 'noopener') }, '打开删除页');
    } else if (p.state === 'new') {
      const url = `${GH}/${repo}/new/${enc(branch)}?filename=${encodeURIComponent(p.t.path)}&value=${encodeURIComponent(p.neu)}`;
      btn = h('button.btn.small', {
        onclick: async () => {
          if (url.length <= MAX_URL) return window.open(url, '_blank', 'noopener');
          const ok = await copy(p.neu);
          toast(ok ? '内容较长，已复制到剪贴板，请在新页面粘贴' : '请手动复制内容');
          window.open(`${GH}/${repo}/new/${enc(branch)}?filename=${encodeURIComponent(p.t.path)}`, '_blank', 'noopener');
        },
      }, '打开新建页（已填好内容）');
    } else {
      btn = h('button.btn.small', {
        onclick: async () => {
          const ok = await copy(p.neu);
          toast(ok ? '新内容已复制：在 GitHub 编辑框中全选后粘贴' : '复制失败，请从下方「复制内容」手动复制', 5000);
          window.open(`${GH}/${repo}/edit/${enc(branch)}/${enc(p.t.path)}`, '_blank', 'noopener');
        },
      }, '复制内容并打开编辑页');
    }
    const copyBtn = p.state === 'deleted' ? null : h('button.btn.small', { onclick: async () => toast((await copy(p.neu)) ? '已复制' : '复制失败') }, '复制内容');
    return h('div.card',
      h('div.row', h('strong', p.t.path), h('span.status', { new: '新建', modified: '修改', deleted: '删除' }[p.state])),
      h('div.row', btn, copyBtn, status));
  });

  const zipBtn = h('button.btn.small', {
    onclick: () => {
      const files = items.filter((p) => p.state !== 'deleted').map((p) => [p.t.path, p.neu]);
      const del = items.filter((p) => p.state === 'deleted').map((p) => p.t.path);
      if (del.length) files.push(['_deleted.txt', `请在 PR 中删除以下文件：\n${del.join('\n')}\n`]);
      downloadBlob('pr-files.zip', makeZip(files));
      window.open(`${GH}/${repo}/upload/${enc(branch)}`, '_blank', 'noopener');
    },
  }, '下载 zip 并打开上传页');

  const title = `编辑：${names.slice(0, 3).join('、')}${names.length > 3 ? ` 等 ${names.length} 项` : ''}`;
  const body = h('div',
    h('p', `目标：`, h('a', { href: `${GH}/${repo}/tree/${enc(branch)}`, target: '_blank', rel: 'noopener' }, `${repo} · ${branch} 分支`),
      `。按钮会打开 GitHub 自带的编辑页面，提交时选择「Propose changes」或「Create a new branch … and start a pull request」，GitHub 会自动 fork 并创建 PR。`),
    ...rows,
    items.length > 1
      ? h('div.card',
          h('div.row', h('strong', `一次提交全部 ${items.length} 个文件`)),
          h('p.small', '下载 zip（路径相对分支根目录），解压后把其中的文件夹拖进 GitHub 上传页，一次提交并发起 PR。也可以逐个文件提交到同一个分支。'),
          h('div.row', zipBtn))
      : null,
    h('p.small.muted', `建议的 PR 标题：${title}`),
  );
  await modal({ title: '在 GitHub 提交 PR', body, actions: [{ label: '完成', value: null }], wide: true });
}
