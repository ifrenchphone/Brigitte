'use strict';
// Brigitte — Messenger 6.x (iOS 6) : lecture de messenger.com et réponses FQL de l'app — leo vza, 13 déc. 2026
// Source : une page messenger.com ouverte en permanence dans le Chromium du moteur (session facebook.com du bridge).
//  - procédures Lightspeed [5, nom, args…] : intégrées au HTML au chargement, puis reçues en direct sur
//    wss://gateway.messenger.com/ws/lightspeed (trames : en-tête binaire puis JSON {request_id, payload:"{…step…}"}) ;
//  - liste affichée dans la page (a[href*="/t/"]) : seule source pour une partie des discussions chiffrées (/e2ee/t/).
// Correspondance des arguments (déduite des données, voir messenger/NOTES.md) :
//  deleteThenInsertThread / updateOrInsertThread : 0 dernière activité (ms), 1 lu jusqu'à (ms), 2 aperçu, 3 nom, 4 image,
//    7 clé, 9 type (1 = à deux, 2 = groupe…), 10 dossier, 18 expéditeur de l'aperçu ; 63 / 68 = autre clé (page /e2ee/t/)
//  deleteThenInsertContact : 0 id, 2 photo, 9 nom, 18 prénom, 43 nom d'utilisateur
//  addParticipantIdToGroupThread : 0 clé de discussion, 1 id du participant
//  upsertMessage : 0 texte, 3 clé, 5 heure (ms), 8 mid, 9 offline_threading_id, 10 expéditeur
const fs = require('fs');
const path = require('path');

const val = a => Array.isArray(a) && a[0] === 19 ? String(a[1]) : (Array.isArray(a) && a.length === 1 && a[0] === 9 ? null : a);
function calls(step, out) {
  if (!Array.isArray(step)) return;
  if (step.length >= 2 && step[0] === 5 && typeof step[1] === 'string') out.push([step[1], step.slice(2).map(val)]);
  for (const x of step) calls(x, out);
}

// heures lues dans la page messenger.com (fr / en) — leo vza
const MOIS = { janvier: 0, février: 1, fevrier: 1, mars: 2, avril: 3, mai: 4, juin: 5, juillet: 6, août: 7, aout: 7, septembre: 8, octobre: 9, novembre: 10, décembre: 11, decembre: 11,
  january: 0, february: 1, march: 2, april: 3, may: 4, june: 5, july: 6, august: 7, september: 8, october: 9, november: 10, december: 11 };
const JOURS = { dimanche: 0, lundi: 1, mardi: 2, mercredi: 3, jeudi: 4, vendredi: 5, samedi: 6, sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };
// « 14:38 », « hier 14:38 », « lundi 09:12 », « 23 novembre 2026, 07:30 », « 23 novembre, 07:30 », « November 23, 2026 at 7:30 AM »
function parseWhen(w, now = Date.now()) {
  if (!w) return null; w = String(w).toLowerCase().replace(/ | /g, ' ').replace(/\s+à\s+|\s+at\s+/g, ' ').replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
  const hm = /(\d{1,2})[:h](\d{2})\s*(am|pm)?$/.exec(w); if (!hm) return null;
  let H = +hm[1], M = +hm[2]; if (hm[3] === 'pm' && H < 12) H += 12; if (hm[3] === 'am' && H === 12) H = 0;
  const d = new Date(now); const rest = w.slice(0, hm.index).trim();
  const at = (y, mo, da) => new Date(y, mo, da, H, M, 0, 0).getTime();
  if (!rest) { const t = at(d.getFullYear(), d.getMonth(), d.getDate()); return t > now + 60e3 ? t - 864e5 : t; }
  if (/^(hier|yesterday)$/.test(rest)) return at(d.getFullYear(), d.getMonth(), d.getDate() - 1);
  if (rest in JOURS) { let back = (d.getDay() - JOURS[rest] + 7) % 7 || 7; return at(d.getFullYear(), d.getMonth(), d.getDate() - back); }
  let m = /^(\d{1,2}) ([a-zéû]+)(?: (\d{4}))?$/.exec(rest) || null, da, mo, y;
  if (m && m[2] in MOIS) { da = +m[1]; mo = MOIS[m[2]]; y = m[3] ? +m[3] : d.getFullYear(); }
  else if ((m = /^([a-z]+) (\d{1,2})(?: (\d{4}))?$/.exec(rest)) && m[1] in MOIS) { mo = MOIS[m[1]]; da = +m[2]; y = m[3] ? +m[3] : d.getFullYear(); }
  else if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(rest))) { da = +m[1]; mo = +m[2] - 1; y = +m[3] < 100 ? 2000 + +m[3] : +m[3]; }
  else return null;
  let t = at(y, mo, da); if (!m[3] && t > now + 864e5) t = at(y - 1, mo, da); return t;
}
// ancienneté dans la liste : « 1 min », « 3 h », « 2 j », « 2 sem. », « 1 mois », « 1 an », « 3w », « 5d »
function parseAge(x) {
  const m = /(\d+)\s*(min|h|j|d|sem|w|mois|mo|an|ans|y)\b/i.exec(String(x || '')); if (!m) return null;
  const n = +m[1], u = m[2].toLowerCase(); return n * ({ min: 60e3, h: 3600e3, j: 864e5, d: 864e5, sem: 7 * 864e5, w: 7 * 864e5, mois: 30 * 864e5, mo: 30 * 864e5, an: 365 * 864e5, ans: 365 * 864e5, y: 365 * 864e5 }[u]);
}

module.exports = function messenger({ browser, login, dataDir, log = console.log }) {
  const FILE = path.join(dataDir, 'messenger.json');
  const S = { threads: {}, contacts: {}, parts: {}, messages: {}, page: [], at: 0 };
  try { Object.assign(S, JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch { }
  let saveT = null;
  const save = () => { clearTimeout(saveT); saveT = setTimeout(() => fs.writeFile(FILE, JSON.stringify(S), { mode: 0o600 }, () => { }), 2000); };
  const st = { running: false, page: null, lastHtml: 0, lastDom: 0, frames: 0, procs: 0, error: null };
  const listeners = new Set(); // nouveaux messages (temps réel vers l'app)
  // file des messages reçus pour l'app (long-poll /_brpoll) : { seq, key, mid, text, sender, name, ts }
  let viewerId = null, seq = Date.now(); const events = [], waiters = new Set();
  function emit(e) {
    if (!e) return;
    if (viewerId && String(e.sender) === String(viewerId)) e.silent = true; // nos propres envois (PC, téléphone) : rafraîchit sans notification
    if (e.silent && events.some(x => x.silent && String(x.key) === String(e.key) && Date.now() - x.ts < 3e3)) return;
    e.seq = ++seq; events.push(e); while (events.length > 200) events.shift();
    domCache.delete(String(e.key)); log(`messenger : message reçu (${e.key})`);
    for (const w of waiters) w();
  }
  function poll(since, ms = 25e3) {
    const ready = () => events.filter(e => e.seq > since);
    if (since > 0 && ready().length) return Promise.resolve({ seq, events: ready() });
    if (!(since > 0)) return Promise.resolve({ seq, events: [] }); // premier appel : point de départ, rien d'ancien
    return new Promise(ok => { const done = () => { clearTimeout(t); waiters.delete(done); ok({ seq, events: ready() }); }; const t = setTimeout(done, ms); waiters.add(done); });
  }

  function thread(a) {
    const key = a[7]; if (!key) return;
    const t = S.threads[key] || (S.threads[key] = { key });
    const old = { snippet: t.snippet, last: t.last };
    Object.assign(t, { last: +a[0] || t.last || 0, read: +a[1] || t.read || 0, snippet: a[2] ?? t.snippet ?? '', name: a[3] ?? t.name ?? null, pic: a[4] || t.pic || null,
      type: a[9] ?? t.type, folder: a[10] ?? t.folder, snippetSender: a[18] != null && a[18] !== '' && String(a[18]) !== '0' ? String(a[18]) : (t.snippetSender || null) });
    for (const i of [63, 68]) if (a[i] && /^\d{6,}$/.test(String(a[i])) && String(a[i]) !== String(key)) t.alt = String(a[i]);
    // filet temps réel : aperçu changé + activité plus récente + pas de nous -> nouveau message
    if (st.lastHtml && Date.now() - st.lastHtml > 15e3 && t.last > (old.last || 0) && t.snippet && t.snippet !== old.snippet) {
      const known = events.some(e => String(e.key) === String(key) && Date.now() - e.ts < 20e3);
      const c = S.contacts[t.snippetSender] || {};
      if (!known) emit({ key: String(key), mid: null, text: t.snippet, sender: t.snippetSender || viewerId, name: c.name || t.name || null, ts: t.last });
      // l'historique de l'app relit les messages : on garde celui-ci même sans upsertMessage
      const box = S.messages[key] || (S.messages[key] = {}); const mid = 'brigitte.' + key + '.' + t.last;
      if (t.snippetSender && !Object.values(box).some(m => m.ts === t.last)) box[mid] = { mid, text: t.snippet, ts: t.last, otid: null, sender: String(t.snippetSender) };
    }
  }
  const KNOWN = new Set(['deleteThenInsertThread', 'updateOrInsertThread', 'deleteThenInsertContact', 'addParticipantIdToGroupThread', 'upsertMessage', 'insertMessage', 'checkAuthoritativeMessageExists', 'setMessageDisplayedContentTypes', 'updateParticipantLastMessageSendTimestamp']);
  const unknownSeen = new Set();
  function ingest(payload) {
    const out = []; calls(payload && payload.step, out);
    for (const [n, a] of out) {
      st.procs++;
      if (/Message/.test(n) && !KNOWN.has(n) && !unknownSeen.has(n) && st.lastHtml && Date.now() - st.lastHtml > 15e3) { unknownSeen.add(n); log(`messenger : procédure en direct ${n} (${a.length} args) ${JSON.stringify(a.map(v => typeof v === 'string' ? (v.length > 12 ? 'str' + v.length : v) : v)).slice(0, 300)}`); }
      if (n === 'deleteThenInsertThread' || n === 'updateOrInsertThread') thread(a);
      else if (n === 'deleteThenInsertContact' && a[0]) S.contacts[a[0]] = { id: String(a[0]), pic: a[2] || null, name: a[9] || null, first: a[18] || null, username: a[43] || null };
      else if (n === 'addParticipantIdToGroupThread' && a[0] && a[1]) { const p = S.parts[a[0]] || (S.parts[a[0]] = []); if (!p.includes(String(a[1]))) p.push(String(a[1])); }
      else if ((n === 'upsertMessage' || n === 'insertMessage') && a[3] && a[8]) { // insertMessage = nouveau message en direct (même ordre d'arguments)
        const k = String(a[3]), box = S.messages[k] || (S.messages[k] = {});
        const isNew = !box[a[8]];
        box[a[8]] = { mid: a[8], text: typeof a[0] === 'string' ? a[0] : '', ts: +a[5] || 0, otid: a[9] || null, sender: a[10] ? String(a[10]) : null };
        const ids = Object.keys(box); if (ids.length > 200) for (const x of ids.sort((p, q) => box[p].ts - box[q].ts).slice(0, ids.length - 200)) delete box[x];
        if (isNew && st.lastHtml && Date.now() - st.lastHtml > 15e3) {
          const m = box[a[8]], c = S.contacts[m.sender] || {};
          const th = S.threads[k] || (S.threads[k] = { key: k }); th.last = Math.max(th.last || 0, m.ts); th.snippet = m.text; th.snippetSender = m.sender; th.stale = false;
          emit({ key: k, mid: m.mid, text: m.text, sender: m.sender, name: c.name || null, ts: m.ts });
          for (const f of listeners) try { f(k, m); } catch { }
        }
      }
    }
    if (out.length) { S.at = Date.now(); save(); }
  }
  function htmlPayloads(html) {
    const re = /"payload":"(\{\\"name\\")/g; let m, n = 0;
    while ((m = re.exec(html))) {
      const i = m.index + '"payload":'.length; let j = i + 1;
      for (; j < html.length; j++) { const c = html[j]; if (c === '\\') { j++; continue; } if (c === '"') break; }
      try { ingest(JSON.parse(JSON.parse(html.slice(i, j + 1)))); n++; } catch { }
    }
    return n;
  }
  async function readDom(page) {
    const list = await page.evaluate(() => [...document.querySelectorAll('a[href*="/t/"]')].filter((a, i, all) => /\/t\/\d+/.test(a.getAttribute('href')) && a.closest('[role="row"],[role="listitem"]') && all.findIndex(b => b.getAttribute('href') === a.getAttribute('href')) === i).map(a => {
      const lines = a.innerText.split('\n').map(x => x.trim()).filter(x => x && !/^(En ligne|Active now|Actif|Active|Message non lu.*|Unread message.*|Non lu|·)$/i.test(x));
      return { href: a.getAttribute('href'), id: (/\/t\/(\d+)/.exec(a.getAttribute('href')) || [])[1], e2ee: /\/e2ee\//.test(a.getAttribute('href')), title: lines[0] || '', snippet: lines.slice(1).join(' ').replace(/\s*·\s*[^·]*$/, ''), age: [...a.innerText.split('\n').map(x => x.trim())].reverse().find(x => /^\d+\s*(min|h|j|d|sem\.?|w|mois|mo|an|ans|y)\.?$/i.test(x)) || (/·\s*(\d+\s*[a-zé.]+)\s*$/i.exec(lines.slice(1).join(' ')) || [])[1] || '', unread: /non lu|unread/i.test(a.innerText) };
    }));
    if (list.length) {
      const prev = new Map(S.page.map(x => [x.id, x]));
      for (const x of list) { const o = prev.get(x.id), a = parseAge(x.age); x.ts = o && o.ts && o.snippet === x.snippet ? o.ts : (a != null ? Date.now() - a : (o && o.ts) || null); }
      if (st.lastDom) for (const x of list) {
        const o = prev.get(x.id);
        const mine = /^(Vous|You)\s*:/.test(x.snippet);
        if (o && o.snippet !== x.snippet) { const tt = S.threads[x.id] || (S.threads[x.id] = { key: x.id }); tt.stale = true; tt.last = Math.max(tt.last || 0, Date.now()); domCache.delete(String(x.id)); }
        if (x.snippet && (!o || o.snippet !== x.snippet || (x.unread && !o.unread)) && (x.unread || mine || !o)) {
          const known = events.some(e => String(e.key) === x.id && Date.now() - e.ts < 20e3); // déjà signalé par Lightspeed
          if (!known) emit({ key: x.id, mid: null, text: x.snippet.replace(/^(Vous|You)\s*:\s*/, ''), sender: mine ? viewerId : null, silent: mine || !x.unread, name: x.title, ts: Date.now() });
        }
      }
      const ids = new Set(list.map(x => x.id)); S.page = [...list, ...S.page.filter(x => !ids.has(x.id))]; st.lastDom = Date.now(); save();
    }
    return list.length;
  }

  // historique : fait défiler la liste des discussions de la page jusqu'à « want » discussions (ou la fin)
  async function loadMore(page, want = 100) {
    let last = -1, same = 0;
    for (let i = 0; i < 40 && S.page.length < want; i++) {
      await page.evaluate(() => {
        const a = [...document.querySelectorAll('a[href*="/t/"]')].pop(); if (!a) return;
        let el = a; while (el && el !== document.body) { if (el.scrollHeight > el.clientHeight + 20 && /(auto|scroll)/.test(getComputedStyle(el).overflowY)) { el.scrollTop = el.scrollHeight; return; } el = el.parentElement; }
        a.scrollIntoView({ block: 'end' });
      });
      await page.waitForTimeout(1800);
      const n = await page.evaluate(() => document.querySelectorAll('a[href*="/t/"]').length);
      // la liste est virtualisée : on cumule ce qu'on a vu
      const seen = await page.evaluate(() => [...document.querySelectorAll('a[href*="/t/"]')].filter(a => /\/t\/\d+/.test(a.getAttribute('href'))).map(a => {
        const lines = a.innerText.split('\n').map(x => x.trim()).filter(x => x && !/^(En ligne|Active now|Actif|Active|Message non lu.*|Unread message.*|Non lu|·)$/i.test(x));
        return { href: a.getAttribute('href'), id: (/\/t\/(\d+)/.exec(a.getAttribute('href')) || [])[1], e2ee: /\/e2ee\//.test(a.getAttribute('href')), title: lines[0] || '', snippet: lines.slice(1).join(' ').replace(/\s*·\s*[^·]*$/, ''), age: [...a.innerText.split('\n').map(x => x.trim())].reverse().find(x => /^\d+\s*(min|h|j|d|sem\.?|w|mois|mo|an|ans|y)\.?$/i.test(x)) || (/·\s*(\d+\s*[a-zé.]+)\s*$/i.exec(lines.slice(1).join(' ')) || [])[1] || '', unread: /non lu|unread/i.test(a.innerText) };
      }));
      const byId = new Map(S.page.map(x => [x.id, x]));
      for (const x of seen) { const a = parseAge(x.age), ts = a != null ? Date.now() - a : null, o = byId.get(x.id); if (!o) { x.ts = ts; S.page.push(x); } else if (!o.ts && ts) { o.ts = ts; o.age = x.age; } }
      if (S.page.length === last) { if (++same >= 3) break; } else same = 0;
      last = S.page.length;
    }
    save(); log(`messenger : historique ${S.page.length} discussions dans la page`);
    await page.evaluate(() => { const a = document.querySelector('a[href*="/t/"]'); if (a) a.scrollIntoView({ block: 'start' }); }).catch(() => { });
  }

  async function start() {
    if (st.running) return; st.running = true;
    try {
      const c = await browser(); const page = st.page = await c.newPage();
      page.on('websocket', w => { if (!/lightspeed/.test(w.url())) return; w.on('framereceived', f => {
        st.frames++; const b = Buffer.isBuffer(f.payload) ? f.payload : Buffer.from(String(f.payload)); const i = b.indexOf(123); if (i < 0) return;
        try { const o = JSON.parse(b.slice(i).toString('utf8')); if (o.payload) ingest(JSON.parse(o.payload)); } catch { }
      }); });
      page.on('close', () => { st.page = null; st.running = false; });
      await login(page); await page.waitForTimeout(8000);
      const n = htmlPayloads(await page.content()); st.lastHtml = Date.now();
      await readDom(page);
      log(`messenger : ${n} charges initiales, ${Object.keys(S.threads).length} discussions, ${Object.keys(S.contacts).length} contacts, ${S.page.length} dans la page`);
      await loadMore(page, +process.env.MSG_HISTORY || 100);
      let dt = null; const kick = () => { clearTimeout(dt); dt = setTimeout(() => { if (st.page) readDom(st.page).catch(() => { }); }, 500); };
      await page.exposeFunction('__brChanged', kick).catch(() => { });
      await page.evaluate(() => { let t = null; new MutationObserver(() => { clearTimeout(t); t = setTimeout(() => window.__brChanged && window.__brChanged(), 300); }).observe(document.body, { childList: true, subtree: true, characterData: true }); });
      // la liste de la page bouge en direct (nouveaux messages des discussions chiffrées) : relue toutes les 20 s
      st.timer = setInterval(() => { if (st.page) readDom(st.page).catch(() => { }); }, 8e3);
    } catch (e) { st.error = e.message; st.running = false; log('messenger : ' + e.message); }
  }
  async function stop() { clearInterval(st.timer); if (st.page) await st.page.close().catch(() => { }); st.page = null; st.running = false; }

  // ---------- modèle pour l'app ----------
  const contact = id => S.contacts[id] || null;
  const nameOf = id => (contact(id) || {}).name || 'Facebook';
  function inbox(viewerId) {
    const me = String(viewerId || '');
    const byKey = new Map();
    for (const t of Object.values(S.threads)) if (!t.folder || t.folder === 'inbox') byKey.set(String(t.key), t);
    // discussions de la page absentes des données Lightspeed (chiffrées) : nom + aperçu de la page, participant retrouvé par le nom
    const known = new Set([...byKey.values()].flatMap(t => [String(t.key), t.alt].filter(Boolean)));
    const byName = new Map(Object.values(S.contacts).filter(x => x.name).map(x => [x.name.toLowerCase(), x.id]));
    // heure de repli par position dans la liste de messenger.com (jamais 0 : sinon « il y a 56 ans » dans l'app)
    { let prev = Date.now(); for (const p of S.page) { const t = S.threads[p.id]; const known = p.ts || (t && t.last) || null; p._fb = known || prev - 60e3; prev = Math.min(prev, p._fb); } }
    S.page.forEach((p, i) => {
      if (known.has(p.id)) { const t = [...byKey.values()].find(x => String(x.key) === p.id || x.alt === p.id); if (t) { t.page = p; if (p.ts && p.ts > (t.last || 0) + 120e3) t.last = p.ts; } return; }
      const other = byName.get((p.title || '').toLowerCase());
      byKey.set(p.id, { key: p.id, e2ee: p.e2ee, name: null, title: p.title, snippet: p.snippet, last: p.ts || p._fb || Date.now() - (i + 1) * 60e3, read: p.unread ? 0 : Date.now(), type: other ? (p.e2ee ? 15 : 1) : 2, pageOnly: true, other, page: p });
    });
    const list = [...byKey.values()].map(t => {
      let parts = (S.parts[t.key] || []).filter(Boolean);
      const ty = +t.type, oneToOne = ty === 1 || ty === 15 || ty === 201;
      if (oneToOne && !parts.length) parts = [t.other || (/^\d+$/.test(String(t.key)) ? String(t.key) : null), me].filter(Boolean);
      if (me && !parts.includes(me)) parts.push(me);
      const others = parts.filter(x => x !== me);
      const group = oneToOne ? false : (ty === 2 || others.length > 1);
      const title = t.name || t.title || (t.page && t.page.title) || others.map(x => (contact(x) || {}).first || nameOf(x)).slice(0, 4).join(', ') || 'Messenger';
      const snippet = (t.stale && t.page && t.page.snippet) || String(t.snippet || '') || (t.page && t.page.snippet) || '';
      const lastLs = Object.values(S.messages[t.key] || {}).sort((x, y) => y.ts - x.ts)[0];
      const lastMid = !t.stale && lastLs && Math.abs((lastLs.ts || 0) - (t.last || 0)) < 5e3 ? lastLs.mid : null;
      return { ...t, lastMid, parts, others, group, e2ee: ty === 15 || !!t.e2ee || !!(t.page && t.page.e2ee), snippet: snippet.replace(/^(Vous|You)\s*:\s*/, ''), titleText: title, unread: (t.page && t.page.unread) || (t.last > t.read && t.snippetSender !== me) };
    });
    // ordre de la page (= ordre réel de messenger.com) d'abord, puis par activité
    const rank = new Map(S.page.map((p, i) => [p.id, i]));
    const r = t => rank.has(String(t.key)) ? rank.get(String(t.key)) : (t.alt && rank.has(t.alt) ? rank.get(t.alt) : 1e6);
    const out = list.sort((a, b) => r(a) - r(b) || b.last - a.last);
    // l'app trie par heure : heures strictement décroissantes dans l'ordre de messenger.com (écart d'une seconde au besoin)
    let prev = Infinity; for (const t of out) { if (!(t.last < prev)) t.last = (prev === Infinity ? Date.now() : prev) - 1000; prev = t.last; }
    return out;
  }

  // Messages d'une discussion : Lightspeed si présents, sinon lecture de la page messenger.com (chiffrées), en cache 60 s
  const domCache = new Map(), domBusy = new Map();
  let readThread = null; // fourni par le serveur (harvester.messengerThread) — secours
  // cache des photos / vidéos (DATA/media/<aid>.<ext>) : blob: lu dans la page, https avec la session du navigateur
  const crypto = require('crypto'); const MEDIA = path.join(dataDir, 'media'); fs.mkdirSync(MEDIA, { recursive: true });
  const media = new Map(); // aid -> { file, mime, w, h, kind }
  try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(path.join(MEDIA, 'index.json'), 'utf8')))) media.set(k, v); } catch { }
  const saveIndex = () => fs.writeFile(path.join(MEDIA, 'index.json'), JSON.stringify(Object.fromEntries(media)), () => { });
  async function fetchBytes(page, src) {
    if (!src) return null;
    if (src.startsWith('blob:') || src.startsWith('data:')) {
      const b64 = await page.evaluate(async u => { const r = await fetch(u); const b = new Uint8Array(await r.arrayBuffer()); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)); return [r.headers.get('content-type') || '', btoa(s)]; }, src).catch(() => null);
      return b64 ? { type: b64[0], buf: Buffer.from(b64[1], 'base64') } : null;
    }
    const r = await page.context().request.get(src, { timeout: 30000 }).catch(() => null);
    return r && r.ok() ? { type: r.headers()['content-type'] || '', buf: await r.body() } : null;
  }
  async function saveMedia(page, m) {
    const out = [];
    for (const [i, x] of (m.media || []).entries()) {
      const aid = crypto.createHash('sha1').update(String(m.id) + ':' + i).digest('hex').slice(0, 16);
      if (media.has(aid) && fs.existsSync(path.join(MEDIA, media.get(aid).file))) { out.push({ aid, ...media.get(aid) }); continue; }
      const src = x.kind === 'video' ? (x.src && !x.src.startsWith('blob:') ? x.src : x.poster) : x.src;
      const got = await fetchBytes(page, src); if (!got || !got.buf.length) continue;
      const isVideo = x.kind === 'video' && /video/.test(got.type);
      const ext = isVideo ? 'mp4' : /png/.test(got.type) ? 'png' : /gif/.test(got.type) ? 'gif' : 'jpg';
      const rec = { file: aid + '.' + ext, mime: isVideo ? 'video/mp4' : (got.type.split(';')[0] || 'image/jpeg'), w: x.w || 0, h: x.h || 0, kind: isVideo ? 'video' : 'image', size: got.buf.length };
      fs.writeFileSync(path.join(MEDIA, rec.file), got.buf); media.set(aid, rec); out.push({ aid, ...rec });
    }
    if (out.length) saveIndex();
    return out;
  }
  function readFast(href, max = 30) {
    const job = sending.then(async () => {
      if (!st.page) throw new Error('page fermée');
      if (!st.aux || st.aux.isClosed()) st.aux = await st.page.context().newPage();
      const page = st.aux, url = new URL(href, 'https://www.messenger.com').href;
      if (page.url() !== url) await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForSelector('[aria-roledescription="message"]', { timeout: 15000 }).catch(() => { });
      await page.waitForTimeout(800);
      const read = () => page.evaluate(() => [...document.querySelectorAll('[aria-roledescription="message"][data-message-id]')].map(el => {
        const lab = (el.getAttribute('aria-label') || '').replace(/\u00a0/g, ' ');
        const m = /^(?:À|At) (.+), ([^,]+?) ?: (.*)$/s.exec(lab) || [];
        const bubble = [...el.querySelectorAll('div[dir="auto"]')].map(x => x.innerText).filter(Boolean);
        // photos : img sans texte alternatif, assez grandes, hors photos de profil / icônes ; vidéos : <video> (+ aperçu)
        const media = [...el.querySelectorAll('img')].filter(i => !i.alt && (i.naturalWidth >= 80 || i.width >= 80) && !/\/t39\.30808-1\/|\/v\/t1\.\d+-1\//.test(i.src))
          .map(i => ({ kind: 'image', src: i.src, w: i.naturalWidth || i.width, h: i.naturalHeight || i.height }))
          .concat([...el.querySelectorAll('video')].map(v => ({ kind: 'video', src: v.currentSrc || v.src || '', poster: v.poster || '', w: v.videoWidth || 320, h: v.videoHeight || 240 })));
        const lbl = m[3] || '';
        const text = bubble.length ? bubble[bubble.length - 1] : (media.length && /contenu multimédia|photo|vidéo|attachment|attached/i.test(lbl) ? '' : lbl);
        return { id: el.getAttribute('data-message-id'), when: m[1] || null, sender: m[2] || null, me: /^(Vous|You)$/.test(m[2] || ''), text, label: lbl, media };
      }));
      let msgs = await read(), tries = 0;
      while (msgs.length < max && tries++ < 4) {
        const before = msgs.length;
        await page.evaluate(() => { const f = document.querySelector('[aria-roledescription="message"]'); if (f) f.scrollIntoView({ block: 'start' }); });
        await page.waitForTimeout(1200); msgs = await read(); if (msgs.length === before) break;
      }
      msgs = msgs.slice(-max);
      for (const m of msgs) m.files = await saveMedia(page, m);
      return { messages: msgs };
    });
    sending = job.catch(() => { }); job.finally(auxIdle).catch(() => { });
    return job;
  }
  async function messages(t, me, max = 20, waitMs = 10e3) {
    const ls = Object.values(S.messages[t.key] || {}).sort((a, b) => a.ts - b.ts);
    const st0 = S.threads[t.key] || {};
    if (ls.length && !t.e2ee && !st0.stale) return ls.slice(-max);
    const href = (t.page && t.page.href) || (t.e2ee ? `/e2ee/t/${t.key}/` : `/t/${t.key}/`);
    const c = domCache.get(String(t.key)); if (c && Date.now() - c.at < 60e3) return c.list.slice(-max);
    if (!readThread) return ls.slice(-max);
    let job = domBusy.get(String(t.key));
    if (!job) {
      job = readFast(href, max).catch(() => readThread ? readThread(href, max) : { messages: [] }).then(r => {
        const byName = new Map(Object.values(S.contacts).filter(x => x.name).map(x => [x.name.toLowerCase(), x.id]));
        const base = t.last || Date.now(), n = r.messages.length; S.msgTs = S.msgTs || {};
        const tss = r.messages.map(m => S.msgTs[m.id] || parseWhen(m.when));
        for (let i = 0; i < n; i++) if (tss[i] == null) { // sans heure : entre ses voisins (même minute que le précédent connu)
          let j = i - 1; while (j >= 0 && tss[j] == null) j--; let k = i + 1; while (k < n && tss[k] == null) k++;
          tss[i] = j >= 0 ? tss[j] + 1000 * (i - j) : k < n ? tss[k] - 1000 * (k - i) : base - (n - 1 - i) * 60e3;
        }
        for (let i = 1; i < n; i++) if (tss[i] <= tss[i - 1]) tss[i] = tss[i - 1] + 1000; // ordre de la page = ordre réel
        r.messages.forEach((m, i) => { if (m.id) S.msgTs[m.id] = tss[i]; });
        const ids = Object.keys(S.msgTs); if (ids.length > 5000) for (const x of ids.slice(0, ids.length - 4000)) delete S.msgTs[x];
        save();
        const list = r.messages.map((m, i) => ({ mid: m.id, text: m.text || m.label || '', ts: tss[i],
          sender: m.me ? me : (t.group ? (byName.get(String(m.sender || '').toLowerCase()) || t.others[0] || '0') : (t.others[0] || '0')), senderName: m.sender, files: m.files || [] }));
        domCache.set(String(t.key), { at: Date.now(), list }); return list;
      }).finally(() => domBusy.delete(String(t.key)));
      domBusy.set(String(t.key), job);
    }
    const r = await Promise.race([job, new Promise(ok => setTimeout(() => ok(null), waitMs))]);
    return (r || ls).slice(-max);
  }
  // Envoi par la page messenger.com tenue ouverte (le client web chiffre les discussions /e2ee/) : renvoie l'id du message
  let sending = Promise.resolve();
  // page annexe (envoi / lecture) fermée après 45 s sans usage : ~200-300 Mo rendus au moteur
  let auxT = null;
  const auxIdle = () => { clearTimeout(auxT); auxT = setTimeout(() => { sending = sending.then(async () => { if (st.aux && !st.aux.isClosed()) { await st.aux.close().catch(() => { }); st.aux = null; } }); }, 45e3); };
  function send(t, text, mediaIds = []) {
    const href = t.href || (t.page && t.page.href) || (t.e2ee ? `/e2ee/t/${t.key}/` : `/t/${t.key}/`);
    const job = sending.then(async () => {
      if (!st.page) throw new Error('page messenger.com fermée');
      if (!st.aux || st.aux.isClosed()) st.aux = await st.page.context().newPage();
      const page = st.aux;
      const url = new URL(href, 'https://www.messenger.com').href;
      if (!page.url().startsWith(url)) { await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }); }
      const box = page.locator('[role="textbox"][contenteditable="true"]').last();
      await box.waitFor({ timeout: 20000 });
      const before = await page.evaluate(() => [...document.querySelectorAll('[aria-roledescription="message"][data-message-id]')].map(e => e.getAttribute('data-message-id')));
      const files = mediaIds.map(id => media.get(String(id))).filter(Boolean).map(r => path.join(MEDIA, r.file));
      if (files.length) { // photos : champ « joindre » de messenger.com, puis le texte éventuel
        const input = page.locator('input[type="file"]').first();
        await input.setInputFiles(files); await page.waitForTimeout(1500 + 700 * files.length);
      }
      // une fenêtre peut recouvrir la conversation (code PIN de restauration sur un nouvel appareil, bannières) :
      // on la ferme, puis on donne le focus au champ sans cliquer (le clavier marche même si le champ est recouvert)
      await page.keyboard.press('Escape').catch(() => { });
      for (const sel of ['[role="dialog"] [aria-label="Fermer"]', '[role="dialog"] [aria-label="Close"]', '[role="dialog"] [aria-label="Pas maintenant"]', '[role="dialog"] [aria-label="Not now"]']) {
        const x = page.locator(sel).first(); if (await x.count()) await x.click({ timeout: 2000, force: true }).catch(() => { });
      }
      await box.focus().catch(() => box.click({ force: true, timeout: 5000 }));
      if (text && text.trim()) await page.keyboard.type(text, { delay: 15 }); await page.keyboard.press('Enter');
      for (let i = 0; i < 40; i++) { // le nouveau message apparaît dans la page avec son identifiant
        await page.waitForTimeout(500);
        const now = await page.evaluate(() => [...document.querySelectorAll('[aria-roledescription="message"][data-message-id]')].map(e => e.getAttribute('data-message-id')));
        const fresh = now.filter(x => !before.includes(x)); if (fresh.length) { log(`messenger : message envoyé (${t.key})`); domCache.delete(String(t.key)); return fresh[fresh.length - 1]; }
      }
      throw new Error('message non confirmé par messenger.com');
    });
    sending = job.catch(() => { }); job.finally(auxIdle).catch(() => { });
    return job;
  }
  const byId = (me, id) => inbox(me).find(t => String(t.key) === String(id) || t.alt === String(id));

  // photo téléversée par l'app (me/photos) : gardée dans le cache, id renvoyé à l'app puis passé dans media=[…]
  function storeUpload(buf, type) { const aid = 'up' + crypto.randomBytes(7).toString('hex'); const ext = /png/.test(type) ? 'png' : 'jpg'; fs.writeFileSync(path.join(MEDIA, aid + '.' + ext), buf); media.set(aid, { file: aid + '.' + ext, mime: /png/.test(type) ? 'image/png' : 'image/jpeg', w: 0, h: 0, kind: 'image', size: buf.length }); saveIndex(); return aid; }
  return { storeUpload, mediaFile: aid => { const r = media.get(String(aid)); return r ? { ...r, path: path.join(MEDIA, r.file) } : null; }, emit, poll, setViewer: v => { viewerId = String(v); }, send, messages, byId, setReader: f => { readThread = f; }, start, stop, ingest, inbox, contact, nameOf, state: S, status: () => ({ running: st.running, frames: st.frames, procs: st.procs, threads: Object.keys(S.threads).length, contacts: Object.keys(S.contacts).length, page: S.page.length, at: S.at, error: st.error }), onMessage: f => listeners.add(f) };
};
