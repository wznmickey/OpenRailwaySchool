// Small DOM / data helpers shared by all modules.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/** h('div.cls#id', {attr, onclick}, ...children) */
export function h(spec, attrs, ...children) {
  if (attrs == null || typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs)) {
    children.unshift(attrs);
    attrs = {};
  }
  const m = spec.match(/^([a-z0-9]+)?((?:[.#][\w-]+)*)$/i);
  const el = document.createElement(m?.[1] || 'div');
  // never let a button submit the surrounding <form method="dialog">
  if (el.tagName === 'BUTTON' && !('type' in attrs)) el.type = 'button';
  for (const part of (m?.[2] || '').match(/[.#][\w-]+/g) || []) {
    if (part[0] === '.') el.classList.add(part.slice(1));
    else el.id = part.slice(1);
  }
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  const add = (c) => {
    if (c == null || c === false) return;
    if (Array.isArray(c)) c.forEach(add);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  };
  children.forEach(add);
  return el;
}

export const clone = (o) => (o === undefined ? undefined : JSON.parse(JSON.stringify(o)));
export const round7 = (x) => Math.round(x * 1e7) / 1e7;
export const zh = (name, fallback = '') => (name && (name.zh || name.en)) || fallback;

export function randomSlug(prefix = 's', n = 5) {
  const a = 'abcdefghijkmnpqrstuvwxyz23456789';
  let s = prefix;
  const r = crypto.getRandomValues(new Uint8Array(n));
  for (const b of r) s += a[b % a.length];
  return s;
}

export const ID_SEG = /^[a-z0-9][a-z0-9-]{0,63}$/;

let toastTimer;
export function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

export function downloadBlob(filename, blob) {
  const a = h('a', { href: URL.createObjectURL(blob), download: filename });
  document.body.append(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(a.href);
    a.remove();
  }, 1000);
}

/**
 * Show the modal. `body` is a Node (or function returning one). Resolves with
 * the value of the clicked action, or null when dismissed.
 */
export function modal({ title, body, actions = [{ label: '关闭', value: null }], wide = false }) {
  const dlg = $('#modal');
  $('#modal-title').textContent = title;
  const b = $('#modal-body');
  b.replaceChildren(typeof body === 'function' ? body() : body);
  const acts = $('#modal-actions');
  acts.replaceChildren();
  dlg.style.width = wide ? 'min(1000px, calc(100vw - 32px))' : '';
  return new Promise((resolve) => {
    let done = false;
    // `close` is dispatched asynchronously: when one modal opens right after
    // another, the previous close event arrives while the new one is open.
    const onClose = () => {
      if (!dlg.open) finish(null);
    };
    const finish = (v) => {
      if (done) return;
      done = true;
      dlg.removeEventListener('close', onClose);
      dlg.close();
      resolve(v);
    };
    for (const a of actions) {
      const btn = h('button.btn', { type: 'button', class: a.primary ? 'btn primary' : a.danger ? 'btn danger' : 'btn' }, a.label);
      btn.addEventListener('click', async () => {
        if (a.validate) {
          const err = await a.validate();
          if (err) return toast(err);
        }
        finish(a.value);
      });
      acts.append(btn);
    }
    dlg.addEventListener('close', onClose);
    dlg.showModal();
    const first = b.querySelector('input,select,textarea');
    if (first) first.focus();
  });
}

export function field(label, control) {
  return h('div.field', h('label', label), control);
}

export function debounce(fn, ms) {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}

export function throttleFrame(fn) {
  let pending = false;
  return (...a) => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      fn(...a);
    });
  };
}

/** Readable text colour for a background. */
export function contrastText(hex) {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return '#fff';
  let s = m[1];
  if (s.length === 3) s = [...s].map((c) => c + c).join('');
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(s.slice(i, i + 2), 16) / 255);
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return lum > 0.6 ? '#000' : '#fff';
}

export function distM(a, b) {
  const k = Math.PI / 180;
  const x = (b.lon - a.lon) * k * Math.cos(((a.lat + b.lat) / 2) * k);
  const y = (b.lat - a.lat) * k;
  return Math.sqrt(x * x + y * y) * 6371000;
}
