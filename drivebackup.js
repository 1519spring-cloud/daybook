/* Drive backup, shared module. The same file goes in every web app Claude builds for Hilary.
   Sends the app's own backup text to a private Google Apps Script, which saves it in Hilary's Google Drive.
   The connection code (script address + key) is pasted in once per phone. It is a secret: it lives only in the
   app's storage on the phone, is left out of backups, and must never be committed to a public repository.
   The app passes in:
     app        name shown on the list, e.g. 'Waypoint'
     version    app version
     get, set   read and write one value in the app's own storage: get(def), set(value)
     build      async () => ({ text, stable, summary, empty, photos })  text: the backup; stable: the text used to spot changes;
                photos (optional): [{ id, type, read }]  id: MD5 of the bytes; read: async () => Uint8Array. Each is sent once, ever.
     restore    async (text, { photo, progress }) => void   photo: async (id) => { type, bytes } from Drive
     onBackup   optional, called after a successful backup */
const DRIVEBACKUP = (() => {
  'use strict';
  const MIN_GAP = 60e3, EVERY = 10 * 60e3, TIMEOUT = 90e3;
  let o = null, busy = null, lastTry = 0, tell = () => {};
  const h = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const when = (iso) => iso ? new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'never';
  const state = async () => (await o.get(null)) || {};
  const save = async (patch) => { const s = { ...(await state()), ...patch }; await o.set(s); return s; };
  async function sha(text) {
    const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
  }
  function parseCode(v) {
    const m = /^(https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec)#([\w-]{32,})$/.exec(String(v || '').replace(/\s+/g, ''));
    return m ? { url: m[1], key: m[2] } : null;
  }
  function toB64(u8) { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); }
  function fromB64(t) { const s = atob(t), u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; }
  // Sends the photos Drive says it lacks, three at a time. If interrupted, the next run carries on where this one stopped.
  async function sendPhotos(conn, list) {
    let next = 0, done = 0;
    const worker = async () => {
      while (next < list.length) {
        const p = list[next++]; const body = { action: 'photo_put', app: o.app, id: p.id, type: p.type, data: toB64(await p.read()) };
        try { await call(conn, body); } catch (_) { await new Promise((r) => setTimeout(r, 2000)); await call(conn, body); }
        tell(`Sending photos: ${++done} of ${list.length}. Keep ${o.app} open.`);
      }
    };
    tell(`Sending photos: 0 of ${list.length}. Keep ${o.app} open.`);
    await Promise.all([worker(), worker(), worker()]);
  }
  async function call(conn, body) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), TIMEOUT);
    try {
      // text/plain keeps this a simple request; Apps Script cannot answer a CORS preflight.
      const res = await fetch(conn.url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ ...body, key: conn.key }), signal: ctl.signal });
      const raw = await res.text(); let j;
      try { j = JSON.parse(raw); } catch (_) { throw new Error('Google sent back a page instead of an answer. The script may need to be deployed again.'); }
      if (!j.ok) throw new Error(j.error || 'The backup script reported a problem.');
      return j;
    } catch (e) {
      if (e.name === 'AbortError') throw new Error('Google Drive took too long to answer.');
      if (e instanceof TypeError) throw new Error('Could not reach Google Drive.');
      throw e;
    } finally { clearTimeout(t); }
  }
  /* Back up if something changed. Resolves to 'saved', 'same', 'empty', 'off' or 'offline'; throws on failure. */
  function run(force) {
    if (busy) return busy;
    busy = (async () => {
      const s = await state(); if (!s.conn) return 'off';
      if (!navigator.onLine) return 'offline';
      lastTry = Date.now();
      try {
        const b = await o.build();
        if (b.empty) return 'empty'; // a fresh install must never look like the newest backup
        const print = await sha(b.stable);
        if (!force && print === s.print) { await save({ checked: new Date().toISOString(), err: '' }); return 'same'; }
        const sum = await sha(b.text);
        const photos = b.photos || []; let r;
        for (let round = 0; ; round++) { // Drive accepts a backup only once it holds every photo the backup mentions
          r = await call(s.conn, { action: 'put', app: o.app, version: o.version, summary: b.summary, sha256: sum, text: b.text, photos: photos.map((p) => p.id) });
          if (!r.missing) break;
          if (round === 2) throw new Error('Some photos would not save to Drive.');
          const want = new Set(r.missing); await sendPhotos(s.conn, photos.filter((p) => want.has(p.id)));
        }
        if (r.sha256 !== sum) throw new Error('The copy in Drive did not match this phone, so it was not counted as a backup.');
        await save({ print, last: r.saved, checked: r.saved, err: '' });
        if (o.onBackup) await o.onBackup(r.saved);
        return 'saved';
      } catch (e) { await save({ err: e.message }); throw e; }
    })();
    return busy.finally(() => { busy = null; });
  }
  const quiet = () => { if (Date.now() - lastTry > MIN_GAP) run(false).catch(() => {}); };
  function boot(opts) {
    o = opts; run(false).catch(() => {});
    document.addEventListener('visibilitychange', quiet);
    setInterval(() => { if (!document.hidden) quiet(); }, EVERY);
  }
  async function label() { const s = await state(); return !s.conn ? 'not connected' : s.err ? `problem: ${s.err}` : `last: ${when(s.last)}`; }

  function rows(list) {
    return list.map((a) => `<div class="db-row"><span>${h(a.app)}</span><span>${a.saved ? h(when(a.saved)) : '<b style="color:var(--danger)">no backup yet</b>'}</span></div>`).join('');
  }
  async function openSheet({ restoreOnly = false, onRestored } = {}) {
    if (!document.getElementById('db-css')) { // the few styles this screen needs that an app may not have
      const c = document.createElement('style'); c.id = 'db-css';
      c.textContent = '.db .scroll>.card{padding:16px;margin:0 0 14px}.db h3{margin:0 0 8px;font-size:17px}.db .btn{display:block;width:100%;text-align:center}.db .btn:disabled{opacity:.5}.db label.f{display:block;margin:0 0 4px;font-size:14px}.db .field{width:100%;box-sizing:border-box}.db .small{font-size:14px;line-height:1.45}.db .muted{color:var(--muted)}.db .db-row{display:flex;justify-content:space-between;gap:12px;padding:4px 0;font-size:15px}.db .db-row span:last-child{text-align:right}';
      document.head.appendChild(c);
    }
    const el = document.createElement('div'); el.className = 'sheet db'; document.body.appendChild(el);
    const say = (t) => { const n = el.querySelector('#db-msg'); if (n) n.textContent = t; };
    tell = (t) => { if (el.isConnected) say(t); };
    async function draw(msg = '') {
      const s = await state();
      el.innerHTML = `<header><button class="txtbtn l" data-a="x" data-db="x">Close</button><div class="ttl">Google Drive backup</div><span style="min-width:64px"></span></header><div class="scroll">
        ${s.conn ? `<div class="card"><h3>This app</h3>
            <p class="small" style="margin:0 0 10px">${restoreOnly ? 'Connected. Tap Restore from Drive to bring back your data.' : `Backs up by itself when ${h(o.app)} is open and something has changed. Last backup: <b>${h(when(s.last))}</b>${s.err ? `<br><span style="color:var(--danger)">${h(s.err)}</span>` : ''}`}</p>
            ${restoreOnly ? '' : '<button class="btn block" data-db="now">Back up now</button>'}
            <button class="btn ${restoreOnly ? '' : 'ghost '}block" style="margin-top:10px" data-db="restore">Restore from Drive</button></div>
          <div class="card"><h3>All web apps</h3><div id="db-all"><p class="small" style="margin:0">Checking…</p></div>
            <p class="small muted" style="margin:10px 0 0">Before you switch phones, open any app whose backup is missing or old.</p></div>
          <div class="card"><button class="btn ghost block" style="color:var(--danger)" data-db="off">Disconnect this app</button></div>`
        : `<div class="card"><p class="small" style="margin-top:0">Paste the connection code once. It is stored only in this app on this phone and is left out of backups.</p>
            <label class="f">Connection code</label><input class="field" id="db-code" type="password" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="https://script.google.com/…">
            <button class="btn block" style="margin-top:10px" data-db="connect">Connect</button></div>`}
        <p class="small" id="db-msg" role="status" style="margin:10px 4px">${h(msg)}</p></div>`;
      if (s.conn) call(s.conn, { action: 'status' }).then((r) => { const n = el.querySelector('#db-all'); if (n) n.innerHTML = `${rows(r.apps)}`; })
        .catch((e) => { const n = el.querySelector('#db-all'); if (n) n.innerHTML = `<p class="small" style="margin:0">${h(e.message)}</p>`; });
    }
    el.addEventListener('click', async (ev) => {
      const b = ev.target.closest('[data-db]'); if (!b || b.disabled) return; const a = b.dataset.db;
      if (a === 'x') return el.remove();
      b.disabled = true;
      try {
        if (a === 'connect') {
          const conn = parseCode(el.querySelector('#db-code').value);
          if (!conn) { say('That is not a connection code. It starts with https://script.google.com/ and has a # near the end.'); return; }
          say('Checking…'); await call(conn, { action: 'status' });
          await save({ conn, err: '' }); await draw('Connected.');
          if (!restoreOnly) { say('Connected. Backing up…'); const r = await run(false); await draw(r === 'saved' ? 'Connected and backed up.' : 'Connected.'); }
        } else if (a === 'now') {
          say('Backing up…'); const r = await run(true);
          await draw({ saved: 'Backed up.', empty: 'Nothing to back up yet.', offline: 'No connection. It will back up next time.' }[r] || '');
        } else if (a === 'restore') {
          say('Looking for the newest backup…'); const s = await state(); const r = await call(s.conn, { action: 'get', app: o.app });
          if (await sha(r.text) !== r.sha256) throw new Error('That backup did not arrive intact. Try again.');
          if (!confirm(`Restore the ${o.app} backup from ${when(r.saved)} (${r.summary})? It is merged with what is on this phone; matching records are replaced.`)) { say(''); return; }
          const photo = async (id) => { const p = await call(s.conn, { action: 'photo_get', app: o.app, id }); return { type: p.type, bytes: fromB64(p.data) }; };
          await o.restore(r.text, { photo, progress: say }); el.remove(); if (onRestored) await onRestored();
        } else if (a === 'off') {
          if (!confirm('Disconnect? Backups already in Drive stay there.')) return;
          await o.set({}); await draw('Disconnected.');
        }
      } catch (e) { say(e.message); } finally { b.disabled = false; }
    });
    await draw(); return el;
  }
  return { boot, run, label, openSheet, parseCode };
})();
