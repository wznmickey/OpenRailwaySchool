// Minimal line diff (LCS) rendered as a unified diff, used to preview exactly
// what a save will change in the TOML file before it is written.

import { h } from './util.js';

export function diffLines(a, b) {
  const A = a.split('\n');
  const B = b.split('\n');
  // Trim common prefix/suffix to keep the DP table small.
  let pre = 0;
  while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++;
  // Only trim the common suffix for big files: trimming it greedily can pair
  // a closing `]` with the wrong one and make the preview look odd.
  let suf = 0;
  if ((A.length - pre) * (B.length - pre) > 4e6)
    while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) suf++;
  const a2 = A.slice(pre, A.length - suf);
  const b2 = B.slice(pre, B.length - suf);
  const n = a2.length;
  const m = b2.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i][j] = a2[i] === b2[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const ops = [];
  for (let k = 0; k < pre; k++) ops.push([' ', A[k]]);
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a2[i] === b2[j]) {
      ops.push([' ', a2[i]]);
      i++;
      j++;
    } else if (j < m && (i === n || dp[i][j + 1] >= dp[i + 1][j])) {
      ops.push(['+', b2[j++]]);
    } else {
      ops.push(['-', a2[i++]]);
    }
  }
  for (let k = A.length - suf; k < A.length; k++) ops.push([' ', A[k]]);
  return ops;
}

export function diffStats(ops) {
  return {
    add: ops.filter((o) => o[0] === '+').length,
    del: ops.filter((o) => o[0] === '-').length,
  };
}

/** Unified diff view with `ctx` lines of context. */
export function renderDiff(oldText, newText, ctx = 3) {
  const ops = diffLines(oldText ?? '', newText ?? '');
  const box = h('div.diff');
  const changed = ops.map((o) => o[0] !== ' ');
  const show = ops.map((_, i) => {
    for (let k = Math.max(0, i - ctx); k <= Math.min(ops.length - 1, i + ctx); k++) if (changed[k]) return true;
    return false;
  });
  if (!changed.some(Boolean)) {
    box.append(h('div.hunk', '（无变化）'));
    return box;
  }
  let lineNo = 0;
  let gap = false;
  ops.forEach(([op, text], i) => {
    if (op !== '+') lineNo++;
    if (!show[i]) {
      gap = true;
      return;
    }
    if (gap || i === 0) box.append(h('div.hunk', `@@ 第 ${lineNo} 行附近 @@`));
    gap = false;
    box.append(h('div', { class: op === '+' ? 'add' : op === '-' ? 'del' : '' }, `${op} ${text}`));
  });
  return box;
}
