/* Team store for the plan page.
   - The team link carries a secret key after # (it never reaches any server).
   - Every change is encrypted with that key and sent to ntfy.sh, so open pages see it in seconds.
   - A GitHub Action (tools/sync.cjs) folds the changes into data/state.enc on the "data" branch,
     encrypted with the same key, so the plan stays after ntfy forgets the messages (about 12 h).
   - Each page also keeps its own copy and its unsent changes in localStorage.
   It exposes the same small API the page used inside Claude: claude.use('db') / claude.use('user'). */
(function () {
  'use strict';
  const C = window.MNGCRDT;
  const CONF = Object.assign({
    ntfy: 'https://ntfy.sh/',
    state: /\.github\.io$/.test(location.hostname)
      ? 'https://raw.githubusercontent.com/AhdafMarketing/mongolia/data/state.enc'
      : 'data/state.enc'
  }, window.MNG_CONF || {});
  const MAXOP = 2600, MAXMSG = 2800, RESEND = 6 * 36e5, DROP = 13 * 864e5;

  const te = new TextEncoder(), td = new TextDecoder();
  const b64e = u8 => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
  const b64d = s => { s = s.replace(/-/g, '+').replace(/_/g, '/'); s += '='.repeat((4 - s.length % 4) % 4); const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; };
  const rid = n => { const a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789', r = crypto.getRandomValues(new Uint8Array(n)); let s = ''; for (const x of r) s += a[x % 62]; return s; };
  const ls = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { } },
    del(k) { try { localStorage.removeItem(k); } catch (e) { } }
  };

  // ---- key from the link ----
  let RAW = null;
  const CODE_RE = /^[2-9a-km-zA-HJ-NP-Z]{10}$/;
  const m = /^#([2-9a-km-zA-HJ-NP-Z]{10})$/.exec(location.hash);
  if (m) { RAW = m[1]; try { localStorage.setItem('mng-code', RAW); } catch (e) { } }
  else { try { RAW = localStorage.getItem('mng-code'); } catch (e) { } if (RAW && !CODE_RE.test(RAW)) RAW = null; }

  const MNG = window.MNG = { status: RAW ? 'loading' : 'nokey', live: false, pending: 0, link: '', _subs: new Set(),
    on(fn) { this._subs.add(fn); fn(this); return () => this._subs.delete(fn); } };
  const tell = () => { for (const f of MNG._subs) try { f(MNG); } catch (e) { } };
  if (RAW) MNG.link = location.origin + location.pathname + '#' + RAW;

  let KEY = null, TOPIC = '', st = C.empty(), remote = false, ready = null;
  let out = [], sent = [];
  const colL = new Map(), docL = new Map(), prev = new Map();

  async function enc(prefix, obj) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, KEY, te.encode(JSON.stringify(obj))));
    const all = new Uint8Array(12 + ct.length); all.set(iv); all.set(ct, 12);
    return prefix + b64e(all);
  }
  async function dec(prefix, s) {
    if (typeof s !== 'string' || !s.startsWith(prefix)) throw new Error('format');
    const all = b64d(s.slice(prefix.length).trim());
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.subarray(0, 12) }, KEY, all.subarray(12));
    return JSON.parse(td.decode(pt));
  }

  // ---- views and listeners ----
  const clone = o => o == null ? o : JSON.parse(JSON.stringify(o));
  function colDocs(c) {
    const r = new Map(), pre = c + '/';
    for (const p in st.docs) if (p.startsWith(pre)) { const v = C.view(st.docs[p]); if (v) r.set(p.slice(pre.length), v); }
    return r;
  }
  function snapCol(c, fromCache, changes) {
    const cur = colDocs(c);
    const docs = [...cur].map(([id, v]) => ({ id, exists: true, data: () => clone(v) }));
    return { docs, size: docs.length, empty: !docs.length, metadata: { fromCache }, docChanges: () => changes };
  }
  function emit(force) {
    const fromCache = !remote;
    for (const [c, set] of colL) {
      if (!set.size) continue;
      const cur = colDocs(c), old = prev.get(c) || new Map(), changes = [];
      const curS = new Map();
      for (const [id, v] of cur) {
        const s = JSON.stringify(v); curS.set(id, s);
        if (!old.has(id)) changes.push({ type: 'added', doc: { id, data: () => clone(v) } });
        else if (old.get(id) !== s) changes.push({ type: 'modified', doc: { id, data: () => clone(v) } });
      }
      for (const [id] of old) if (!cur.has(id)) changes.push({ type: 'removed', doc: { id, data: () => ({}) } });
      prev.set(c, curS);
      if (!changes.length && !force) continue;
      const snap = snapCol(c, fromCache, changes);
      for (const l of set) if (l.init) try { l.cb(snap); } catch (e) { console.error(e); }
    }
    for (const [p, set] of docL) {
      if (!set.size) continue;
      const v = C.view(st.docs[p]), s = JSON.stringify(v);
      if (prev.get('#' + p) === s && !force) continue;
      prev.set('#' + p, s);
      const snap = { exists: !!v, id: p.split('/')[1], data: () => clone(v), metadata: { fromCache } };
      for (const l of set) if (l.init) try { l.cb(snap); } catch (e) { console.error(e); }
    }
  }
  let emitQ = 0, saveQ = 0;
  const emitSoon = () => { if (!emitQ) emitQ = setTimeout(() => { emitQ = 0; emit(false); }, 30); };
  const saveSoon = () => { if (!saveQ) saveQ = setTimeout(() => { saveQ = 0; ls.set('mng-cache:' + TOPIC, st); }, 400); };
  const failAll = e => { for (const s of [...colL.values(), ...docL.values()]) for (const l of s) if (l.err) try { l.err(e); } catch (x) { } };

  // ---- sending ----
  let flushing = false, retryT = 0, backoff = 0;
  const saveQueues = () => { ls.set('mng-out:' + TOPIC, out); ls.set('mng-sent:' + TOPIC, sent); MNG.pending = out.length; tell(); };
  function write(k, p, d) {
    const op = { i: rid(12), t: Date.now(), k, p };
    if (d !== undefined) op.d = JSON.parse(JSON.stringify(d));
    if (te.encode(JSON.stringify(op)).length > MAXOP) { const e = new Error('too large'); e.code = 'too_large'; throw e; }
    C.applyOp(st, op); emitSoon(); saveSoon();
    out.push(op); saveQueues(); flushSoon(250);
  }
  function flushSoon(ms) { clearTimeout(retryT); retryT = setTimeout(flush, ms); }
  async function flush() {
    if (flushing || !out.length || !KEY) return;
    flushing = true;
    try {
      while (out.length) {
        const pack = []; let size = 20;
        for (const op of out) { const n = te.encode(JSON.stringify(op)).length + 1; if (pack.length && size + n > MAXMSG) break; pack.push(op); size += n; }
        const body = await enc('m1.', { v: 1, o: pack });
        const r = await fetch(CONF.ntfy + TOPIC, { method: 'POST', body, headers: { 'Content-Type': 'text/plain' } });
        if (!r.ok) throw new Error('ntfy ' + r.status);
        const ids = new Set(pack.map(o => o.i));
        out = out.filter(o => !ids.has(o.i));
        for (const o of pack) sent.push(o);
        saveQueues(); backoff = 0;
      }
    } catch (e) {
      backoff = Math.min(60000, backoff ? backoff * 2 : 4000);
      flushSoon(backoff);
    } finally { flushing = false; }
  }
  addEventListener('online', () => flushSoon(300));

  // ---- receiving ----
  async function onMsg(text) {
    let m; try { m = await dec('m1.', text); } catch (e) { return; }
    if (!m || !Array.isArray(m.o)) return;
    let ch = false;
    for (const op of m.o) if (C.applyOp(st, op)) ch = true;
    if (ch) { emitSoon(); saveSoon(); }
  }
  let es = null, esAt = 0;
  function listen() {
    try { if (es) es.close(); } catch (e) { }
    esAt = Date.now();
    es = new EventSource(CONF.ntfy + TOPIC + '/sse?since=all');
    es.onopen = () => { MNG.live = true; tell(); };
    es.onerror = () => { if (MNG.live) { MNG.live = false; tell(); } };
    es.onmessage = e => { let j; try { j = JSON.parse(e.data); } catch (x) { return; } if (j && j.event === 'message' && j.message) onMsg(j.message); };
  }
  async function pull() {
    let r;
    try { r = await fetch(CONF.state + (CONF.state.includes('?') ? '&' : '?') + 't=' + Date.now(), { cache: 'no-store' }); }
    catch (e) { return false; }
    if (r.status === 404) { if (!remote) { remote = true; emit(true); } return true; }
    if (!r.ok) return false;
    let o;
    try { o = await dec('s1.', await r.text()); }
    catch (e) { MNG.status = 'badkey'; ls.del('mng-code'); tell(); const er = new Error('bad key'); er.code = 'badkey'; failAll(er); return false; }
    const first = !remote; remote = true;
    const seen = o.seen || {};
    C.join(st, o);
    // changes the GitHub copy never got (e.g. ntfy forgot them) go out again; very old ones are dropped
    const now = Date.now(), back = [];
    sent = sent.filter(op => { if (op.i in seen) return false; if (now - op.t > DROP) return false; if (now - op.t > RESEND) { back.push(op); return false; } return true; });
    if (back.length) { out.push(...back); flushSoon(500); }
    saveQueues(); saveSoon();
    if (first) emit(true); else emitSoon();
    return true;
  }
  let lastPull = 0;
  async function refresh() { if (Date.now() - lastPull < 60000) return; lastPull = Date.now(); await pull(); }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !KEY) return;
    if (!es || es.readyState === 2 || Date.now() - esAt > 10 * 60000) listen();
    refresh(); flushSoon(300);
  });
  setInterval(() => { if (KEY && document.visibilityState === 'visible') { lastPull = 0; refresh(); } }, 10 * 60000);

  async function start() {
    // the short code in the link is stretched into the real 256-bit key (slow on purpose, so it can't be guessed)
    const base = await crypto.subtle.importKey('raw', te.encode(RAW), 'PBKDF2', false, ['deriveBits']);
    const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: te.encode('ahdaf-mng-v2'), iterations: 150000 }, base, 256));
    KEY = await crypto.subtle.importKey('raw', bits, 'AES-GCM', false, ['encrypt', 'decrypt']);
    const tb = te.encode('mng-topic:'), hin = new Uint8Array(tb.length + 32); hin.set(tb); hin.set(bits, tb.length);
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', hin));
    TOPIC = 'mng' + [...h.subarray(0, 14)].map(x => x.toString(16).padStart(2, '0')).join('');
    const cache = ls.get('mng-cache:' + TOPIC, null);
    const hasCache = !!(cache && cache.docs && Object.keys(cache.docs).length);
    if (hasCache) C.join(st, cache);
    out = ls.get('mng-out:' + TOPIC, []); sent = ls.get('mng-sent:' + TOPIC, []);
    MNG.pending = out.length; MNG.status = 'ok'; tell();
    listen();
    lastPull = Date.now();
    const p = pull().then(() => flushSoon(200));
    gotData = hasCache ? null : Promise.race([p, new Promise(r => setTimeout(r, 6000))]);
  }
  let gotData = null;
  if (RAW) ready = start().then(() => gotData).catch(e => { console.error(e); MNG.status = 'badkey'; tell(); });

  // ---- the API the page uses ----
  function listenTo(map, key, cb, err) {
    if (!map.has(key)) map.set(key, new Set());
    const l = { cb, err, init: false }; map.get(key).add(l);
    Promise.resolve(ready).then(() => {
      if (MNG.status === 'badkey') { if (err) { const e = new Error('bad key'); e.code = 'badkey'; err(e); } return; }
      l.init = true;
      if (map === colL) { const cur = colDocs(key), s = new Map(); for (const [id, v] of cur) s.set(id, JSON.stringify(v)); prev.set(key, s);
        cb(snapCol(key, !remote, [...cur].map(([id, v]) => ({ type: 'added', doc: { id, data: () => clone(v) } })))); }
      else { const v = C.view(st.docs[key]); prev.set('#' + key, JSON.stringify(v)); cb({ exists: !!v, id: key.split('/')[1], data: () => clone(v), metadata: { fromCache: !remote } }); }
    });
    return () => map.get(key).delete(l);
  }
  const db = {
    collection(c) {
      return {
        onSnapshot: (cb, err) => listenTo(colL, c, cb, err),
        add: async d => { const id = rid(20); write('s', c + '/' + id, d); return { id }; },
        doc: id => db.doc(c + '/' + id)
      };
    },
    doc(p) {
      return {
        id: p.split('/')[1],
        onSnapshot: (cb, err) => listenTo(docL, p, cb, err),
        set: async d => { write('s', p, d); },
        update: async d => { if (!C.view(st.docs[p])) { const e = new Error('not found'); e.code = 'not_found'; throw e; } write('u', p, d); },
        delete: async () => { write('d', p); }
      };
    }
  };
  const user = {
    me: async () => { let d = ls.get('mng-dev', ''); if (!/^[A-Za-z0-9]{12}$/.test(d)) { d = rid(12); ls.set('mng-dev', d); } return { id: 'd_' + d, name: '', canEdit: true }; },
    can: async () => true,
    profiles: async () => ({})
  };
  window.claude = { use: async n => (n === 'db' ? (RAW ? db : null) : n === 'user' ? user : null) };
})();
