// Folds the team's changes from ntfy.sh into the encrypted state file.
//   node tools/sync.cjs <state.enc>                 (run by .github/workflows/sync.yml every 5 minutes)
//   node tools/sync.cjs <state.enc> --seed docs.json (first time: build the state from plain documents)
//   node tools/sync.cjs <state.enc> --dump out.json  (read the state, for checks)
// The code comes from the MNG_KEY environment variable (the 10 characters after # in the team link).
'use strict';
const fs = require('fs');
const path = require('path');
const C = require(path.join(__dirname, '..', 'assets', 'crdt.js'));
const { subtle } = globalThis.crypto;
const getRandomValues = a => globalThis.crypto.getRandomValues(a);

const RAW = (process.env.MNG_KEY || '').trim();
if (!/^[2-9a-km-zA-HJ-NP-Z]{10}$/.test(RAW)) { console.error('MNG_KEY missing or malformed'); process.exit(1); }
const NTFY = process.env.MNG_NTFY || 'https://ntfy.sh/';
const file = process.argv[2] || 'state.enc';
const flag = process.argv[3], arg = process.argv[4];

const b64e = b => Buffer.from(b).toString('base64url');
const b64d = s => new Uint8Array(Buffer.from(s, 'base64url'));

async function main() {
  const base = await subtle.importKey('raw', new TextEncoder().encode(RAW), 'PBKDF2', false, ['deriveBits']);
  const bits = Buffer.from(await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode('ahdaf-mng-v2'), iterations: 150000 }, base, 256));
  const key = await subtle.importKey('raw', bits, 'AES-GCM', false, ['encrypt', 'decrypt']);
  const h = new Uint8Array(await subtle.digest('SHA-256', Buffer.concat([Buffer.from('mng-topic:'), bits])));
  const topic = 'mng' + Buffer.from(h.subarray(0, 14)).toString('hex');
  const enc = async (prefix, obj) => {
    const iv = getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(obj))));
    return prefix + b64e(Buffer.concat([Buffer.from(iv), Buffer.from(ct)]));
  };
  const dec = async (prefix, s) => {
    if (typeof s !== 'string' || !s.startsWith(prefix)) throw new Error('format');
    const all = b64d(s.slice(prefix.length).trim());
    const pt = await subtle.decrypt({ name: 'AES-GCM', iv: all.subarray(0, 12) }, key, all.subarray(12));
    return JSON.parse(new TextDecoder().decode(pt));
  };

  let st = C.empty();
  if (fs.existsSync(file)) st = await dec('s1.', fs.readFileSync(file, 'utf8'));
  st.docs = st.docs || {}; st.seen = st.seen || {};

  if (flag === '--dump') {
    const out = {};
    for (const p of Object.keys(st.docs).sort()) { const v = C.view(st.docs[p]); if (v) out[p] = v; }
    fs.writeFileSync(arg, JSON.stringify({ at: st.at, seen: Object.keys(st.seen).length, docs: out }, null, 1));
    console.log('docs', Object.keys(out).length);
    return;
  }

  const before = JSON.stringify(st);
  let applied = 0;
  if (flag === '--seed') {
    const docs = JSON.parse(fs.readFileSync(arg, 'utf8'));
    for (const p of Object.keys(docs)) {
      const d = docs[p];
      const op = { i: 'seed-' + p.replace('/', '-'), t: +d.at || Date.now(), k: 's', p, d };
      C.applyOp(st, op); st.seen[op.i] = op.t; applied++;
    }
  } else {
    const r = await fetch(NTFY + topic + '/json?poll=1&since=all');
    if (!r.ok) { console.log('ntfy answered', r.status, '- nothing changed'); return; }
    const lines = (await r.text()).split('\n').filter(Boolean);
    for (const line of lines) {
      let j; try { j = JSON.parse(line); } catch (e) { continue; }
      if (j.event !== 'message' || !j.message) continue;
      let m; try { m = await dec('m1.', j.message); } catch (e) { continue; }
      for (const op of (m.o || [])) {
        if (!op || typeof op.i !== 'string') continue;
        C.applyOp(st, op);
        if (!(op.i in st.seen)) { st.seen[op.i] = op.t; applied++; }
      }
    }
  }
  C.compact(st, Date.now());
  if (JSON.stringify(st) === before) { console.log('no new changes'); return; }
  st.v = 1; st.at = Date.now();
  fs.writeFileSync(file, await enc('s1.', st));
  console.log('saved', applied, 'new changes');
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'changed=1\n');
}
main().catch(e => { console.error(e); process.exit(1); });
