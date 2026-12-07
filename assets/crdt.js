/* Shared merge rules for the plan data (used by the page and by tools/sync.cjs).
   Every document keeps: c = stamp of its last full write (set/add), x = stamp of its last delete,
   f = {field: [value, t, id]}. A stamp is [time ms, op id]. The newest stamp always wins, so ops can
   arrive in any order, twice, or late, and every device still ends with the same data. */
(function (root) {
  'use strict';
  function cmp(a, b) {
    if (!a) return b ? -1 : 0;
    if (!b) return 1;
    return (a[0] - b[0]) || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
  }
  function empty() { return { v: 1, docs: {}, seen: {}, at: 0 }; }
  function getDoc(st, p) { return st.docs[p] || (st.docs[p] = { c: null, x: null, f: {} }); }
  function putF(d, k, v, s) {
    const o = d.f[k];
    if (!o || cmp([o[1], o[2]], s) < 0) { d.f[k] = [v === undefined ? null : v, s[0], s[1]]; return true; }
    return false;
  }
  // op = {i: id, t: ms, k: 's' set | 'u' update | 'd' delete, p: 'collection/doc', d: {fields}}
  function applyOp(st, op) {
    if (!op || typeof op.p !== 'string' || typeof op.i !== 'string' || typeof op.t !== 'number') return false;
    if (!/^[A-Za-z0-9_-]{1,40}\/[A-Za-z0-9_-]{1,64}$/.test(op.p)) return false;
    const s = [op.t, op.i], d = getDoc(st, op.p);
    let ch = false;
    if (op.k === 's') {
      if (cmp(d.c, s) < 0) { d.c = s; ch = true; }
      for (const k in (op.d || {})) if (putF(d, k, op.d[k], s)) ch = true;
    } else if (op.k === 'u') {
      for (const k in (op.d || {})) if (putF(d, k, op.d[k], s)) ch = true;
    } else if (op.k === 'd') {
      if (cmp(d.x, s) < 0) { d.x = s; ch = true; }
    }
    return ch;
  }
  // The visible document, or null when it does not exist (never set, or deleted after its last set).
  function view(d) {
    if (!d || !d.c || (d.x && cmp(d.x, d.c) > 0)) return null;
    const o = {};
    for (const k in d.f) { const e = d.f[k]; if (cmp([e[1], e[2]], d.c) >= 0) o[k] = e[0]; }
    return o;
  }
  function joinDoc(a, b) {
    let ch = false;
    if (cmp(a.c, b.c) < 0) { a.c = b.c; ch = true; }
    if (cmp(a.x, b.x) < 0) { a.x = b.x; ch = true; }
    for (const k in (b.f || {})) { const e = b.f[k]; if (putF(a, k, e[0], [e[1], e[2]])) ch = true; }
    return ch;
  }
  // Merge another state into st (order does not matter).
  function join(st, o) {
    let ch = false;
    for (const p in (o.docs || {})) if (joinDoc(getDoc(st, p), o.docs[p])) ch = true;
    for (const i in (o.seen || {})) if (!(i in st.seen)) st.seen[i] = o.seen[i];
    return ch;
  }
  // Drop what can never show again: fields older than the last set or delete, and old op ids.
  function compact(st, now) {
    for (const p in st.docs) {
      const d = st.docs[p];
      const th = cmp(d.c, d.x) >= 0 ? d.c : d.x;
      if (!th) continue;
      for (const k in d.f) { const e = d.f[k]; if (cmp([e[1], e[2]], th) < 0) delete d.f[k]; }
    }
    const keep = now - 14 * 864e5;
    for (const i in st.seen) if (st.seen[i] < keep) delete st.seen[i];
    return st;
  }
  const api = { cmp, empty, applyOp, view, join, compact };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.MNGCRDT = api;
})(typeof window !== 'undefined' ? window : globalThis);
