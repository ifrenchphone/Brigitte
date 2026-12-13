'use strict';
// FBBridge — moteur : un Chromium sans écran avec la session du panneau lit le fil de facebook.com et garde les
// publications en cache (data/feed.json). Les réponses GraphQL de la page sont lues, pas le HTML — leo vza
const fs = require('fs');
const path = require('path');
const E = require('./extract');

// Chromium économe (Brigitte : 1 Go pour tous les moteurs) : pas d'images, un seul rendu, pas d'isolation par site
const LOWMEM = ['--disable-dev-shm-usage', '--disable-gpu', '--renderer-process-limit=1', '--disable-features=site-per-process,IsolateOrigins,Translate,MediaRouter,OptimizationHints,AutofillServerCommunication', '--js-flags=--max-old-space-size=320', '--disable-extensions', '--mute-audio', '--blink-settings=imagesEnabled=false', '--disable-background-networking'];
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

module.exports = function harvester({ dataDir, pollMs = 180e3, keep = 60, log = console.log, cookies = () => null }) {
  const FEED = path.join(dataDir, 'feed.json');
  let feed = []; try { feed = JSON.parse(fs.readFileSync(FEED, 'utf8')); } catch { }
  const NOTIFS = path.join(dataDir, 'notifs.json');
  let notifs = { list: [], at: 0, local: {} }; try { notifs = { local: {}, ...JSON.parse(fs.readFileSync(NOTIFS, 'utf8')) }; } catch { }
  const saveNotifs = () => fs.writeFileSync(NOTIFS, JSON.stringify(notifs), { mode: 0o600 });
  setImmediate(() => { try { merge([]); } catch { } }); // nettoie les doublons du cache existant
  const st = { running: false, busy: false, lastRun: 0, lastOk: 0, lastError: null, passes: 0, loggedIn: null };
  let ctx = null, timer = null, stopping = false;

  async function browser() {
    if (ctx) return ctx;
    const { chromium } = require('playwright');
    ctx = await chromium.launchPersistentContext(path.join(dataDir, 'chromium'), { headless: true, locale: 'fr-FR', userAgent: UA, viewport: { width: 1280, height: 1000 }, args: LOWMEM });
    ctx.on('close', () => { ctx = null; });
    // cookies de la session à chaque lancement, avec une date d'expiration (sans, Chromium les oublie à sa fermeture)
    const ck = cookies();
    if (ck) await ctx.addCookies(['c_user', 'xs', 'datr', 'fr'].filter(k => ck[k]).map(k => ({ name: k, value: String(ck[k]).trim(), domain: '.facebook.com', path: '/', secure: true, httpOnly: k !== 'c_user', sameSite: 'None', expires: Math.floor(Date.now() / 1000) + 365 * 86400 })));
    return ctx;
  }

  function merge(stories) {
    // une même publication peut revenir sous plusieurs id (unité du fil / story) : clé = post_id, sinon auteur + texte + date
    const keyOf = s => s.post_id || [s.actor && s.actor.id, (s.text || '').slice(0, 200), s.time].join('|');
    const by = new Map();
    for (const s of feed) if (!by.has(keyOf(s))) by.set(keyOf(s), s);
    const sig = new Set([...by.values()].map(s => [s.actor && s.actor.id, (s.text || '').slice(0, 200), s.time].join('|')));
    let added = 0;
    for (const s of stories) {
      if (s.sponsored || !s.actor || !s.id) continue;
      const k = keyOf(s), alt = [s.actor.id, (s.text || '').slice(0, 200), s.time].join('|');
      if (!by.has(k) && sig.has(alt)) continue;
      if (!by.has(k)) { added++; sig.add(alt); }
      by.set(k, { ...by.get(k), ...s, seen: (by.get(k) || {}).seen || Date.now() });
    }
    // ordre du fil : les plus récentes d'abord (date de publication, sinon date où on l'a vue)
    feed = [...by.values()].sort((a, b) => (b.time || b.seen / 1000) - (a.time || a.seen / 1000)).slice(0, keep);
    fs.writeFileSync(FEED, JSON.stringify(feed), { mode: 0o600 });
    return added;
  }

  async function run(scrolls = 3, withNotifs = true) {
    if (st.busy) return false;
    st.busy = true; st.lastRun = Date.now();
    let page = null;
    try {
      const c = await browser();
      page = await c.newPage();
      const got = [];
      page.on('response', async r => {
        try {
          if (!/\/api\/graphql\/?$/.test(new URL(r.url()).pathname)) return;
          if (!/NewsFeed/.test(r.request().postData() || '')) return;
          got.push(...E.storiesFrom(E.parseChunks(await r.text())));
        } catch { }
      });
      await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
      if (/login|checkpoint/.test(page.url()) || await page.$('input[name="pass"]')) { st.loggedIn = false; throw new Error(/checkpoint/.test(page.url()) ? 'checkpoint' : 'session expirée'); }
      // session : sans cookie c_user, facebook.com montre la page de connexion (la page d'accueil ne contient pas toujours le champ mot de passe)
      if (!(await c.cookies('https://www.facebook.com')).some(k => k.name === 'c_user' && k.value)) { st.loggedIn = false; throw new Error('session expirée'); }
      st.loggedIn = true;
      await page.waitForTimeout(4000);
      // la première page du fil est intégrée au HTML : on la lit aussi
      try { const html = await page.content(); for (const m of html.matchAll(/<script type="application\/json"[^>]*>([\s\S]*?)<\/script>/g)) if (m[1].includes('"Story"')) got.push(...E.storiesFrom(E.parseChunks(m[1]))); } catch { }
      for (let i = 0; i < scrolls; i++) { await page.mouse.wheel(0, 2600); await page.waitForTimeout(2200); }
      const added = merge(got);
      await page.close().catch(() => { }); page = null; // une seule page à la fois (Chromium économe : un seul rendu)
      if (withNotifs) await readNotifications(); else readNotifications().catch(() => { });
      st.passes++; st.lastOk = Date.now(); st.lastError = null;
      log(`fil : ${got.length} lues, ${added} nouvelles, ${feed.length} en cache`);
      return true;
    } catch (e) {
      st.lastError = e.message; log('fil : erreur ' + e.message); return false;
    } finally {
      if (page) await page.close().catch(() => { });
      st.busy = false;
    }
  }

  // Commentaires d'une publication : la page de la publication est ouverte et ses réponses GraphQL lues (cache 2 min)
  const CMT = new Map(), CMT_PENDING = new Map();
  async function comments(st, maxMs = 20000) {
    const key = st.id, c = CMT.get(key);
    if (c && Date.now() - c.at < 120e3) return c.list;
    if (CMT_PENDING.has(key)) return CMT_PENDING.get(key);
    const job = (async () => {
      const url = st.url || (st.post_id && st.actor ? `https://www.facebook.com/${st.actor.id}/posts/${st.post_id}` : null);
      if (!url) return [];
      let page = null; const got = [];
      try {
        const ctxx = await browser(); page = await ctxx.newPage();
        page.on('response', async r => { try { if (/\/api\/graphql\/?$/.test(new URL(r.url()).pathname)) got.push(...E.parseChunks(await r.text())); } catch { } });
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.waitForTimeout(3500);
        try { const html = await page.content(); for (const m of html.matchAll(/<script type="application\/json"[^>]*>([\s\S]*?)<\/script>/g)) if (m[1].includes('"Comment"')) got.push(...E.parseChunks(m[1])); } catch { }
        const list = E.commentsFrom(got);
        CMT.set(key, { at: Date.now(), list });
        log(`commentaires : ${list.length} pour une publication`);
        return list;
      } catch (e) { log('commentaires : erreur ' + e.message); return (CMT.get(key) || {}).list || []; }
      finally { if (page) await page.close().catch(() => { }); CMT_PENDING.delete(key); }
    })();
    CMT_PENDING.set(key, job);
    return Promise.race([job, new Promise(r => setTimeout(() => r((CMT.get(key) || {}).list || []), maxMs))]);
  }

  // J'aime / Je n'aime plus sur facebook.com : bouton « J’aime » de la publication (premier bouton de la page de la publication)
  async function like(st, on) {
    const url = st.url || (st.post_id && st.actor ? `https://www.facebook.com/${st.actor.id}/posts/${st.post_id}` : null);
    if (!url) return { ok: false, why: 'pas d’adresse' };
    let page = null;
    try {
      const c = await browser(); page = await c.newPage();
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(3000);
      const btn = page.locator('div[role="button"][aria-label="J’aime"], div[role="button"][aria-label="J\'aime"], div[role="button"][aria-label="Like"], div[role="button"][aria-label="Retirer J’aime"], div[role="button"][aria-label="Remove Like"]').first();
      if (!(await btn.count())) return { ok: false, why: 'bouton introuvable' };
      const label = (await btn.getAttribute('aria-label')) || '', pressed = await btn.getAttribute('aria-pressed');
      const isOn = /retirer|remove/i.test(label) || pressed === 'true';
      if (isOn !== on) { await btn.click({ timeout: 8000 }); await page.waitForTimeout(2000); }
      const i = feed.findIndex(x => x.id === st.id);
      if (i >= 0 && feed[i].liked !== on) { feed[i] = { ...feed[i], liked: on, likes: Math.max(0, (feed[i].likes || 0) + (on ? 1 : -1)) }; fs.writeFileSync(FEED, JSON.stringify(feed), { mode: 0o600 }); }
      log(`j'aime : ${on ? 'ajouté' : 'retiré'} (${isOn === on ? 'déjà fait' : 'cliqué'})`);
      return { ok: true };
    } catch (e) { log('j\'aime : erreur ' + e.message); return { ok: false, why: e.message }; }
    finally { if (page) await page.close().catch(() => { }); }
  }

  // Sonde : enregistre les réponses GraphQL d'une page (analyse du format) dans data/probe/<nom>-NNN.txt
  async function probe(url, nameTag) {
    let page = null; const files = [];
    try {
      const c = await browser(); page = await c.newPage(); let n = 0;
      const dir = path.join(dataDir, 'probe'); fs.mkdirSync(dir, { recursive: true });
      page.on('response', async r => { try { if (!/\/api\/graphql\/?$/.test(new URL(r.url()).pathname)) return; const f = new URLSearchParams(r.request().postData() || '').get('fb_api_req_friendly_name') || 'x'; const fn = path.join(dir, `${nameTag}-${String(++n).padStart(3, '0')}-${f}.txt`); fs.writeFileSync(fn, await r.text()); files.push(fn); } catch { } });
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(5000);
      const html = await page.content(); const fn = path.join(dir, `${nameTag}-000-page.html`); fs.writeFileSync(fn, html); files.push(fn);
      await page.mouse.wheel(0, 2000); await page.waitForTimeout(2500);
      return files.map(f => path.basename(f));
    } finally { if (page) await page.close().catch(() => { }); }
  }

  // messenger.com avec la session facebook.com : bannière de cookies refusée, puis « Continuer en tant que … » si demandé
  async function messengerLogin(page) {
    await page.goto('https://www.messenger.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(3000);
    for (const t of ['Refuser les cookies optionnels', 'Decline optional cookies', 'Autoriser tous les cookies', 'Allow all cookies']) {
      const b = page.getByRole('button', { name: t }); if (await b.count()) { await b.first().click({ timeout: 5000 }).catch(() => { }); await page.waitForTimeout(1500); break; }
    }
    const cont = page.getByText(/Continuer en tant que|Continue as/).first();
    if (await cont.count()) { await cont.click({ force: true }); await page.waitForLoadState('domcontentloaded').catch(() => { }); }
  }

  // Lit une discussion messenger.com dans la page (marche aussi pour les discussions chiffrées une fois l'historique restauré).
  // max : nombre de messages voulus (défilement vers le haut tant qu'il en manque).
  async function messengerThread(href, max = 40) {
    let page = null;
    try {
      const c = await browser(); page = await c.newPage();
      await messengerLogin(page);
      await page.goto(new URL(href, 'https://www.messenger.com').href, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForSelector('[aria-roledescription="message"]', { timeout: 20000 }).catch(() => { });
      await page.waitForTimeout(2500);
      const read = () => page.evaluate(() => [...document.querySelectorAll('[aria-roledescription="message"][data-message-id]')].map(el => {
        const lab = (el.getAttribute('aria-label') || '').replace(/ /g, ' ');
        const m = /^(?:À|At) (.+), ([^,]+?) ?: (.*)$/s.exec(lab) || [];
        const bubble = [...el.querySelectorAll('div[dir="auto"], span[dir="auto"]')].map(x => x.innerText).filter(Boolean);
        const imgs = [...el.querySelectorAll('img')].map(i => i.src).filter(u => /scontent|fbcdn|blob:/.test(u) && !/\/v\/t1\.\d+-1\//.test(u));
        return { id: el.getAttribute('data-message-id'), when: m[1] || null, sender: m[2] || null, me: /^(Vous|You)$/.test(m[2] || ''), text: bubble.length ? bubble.join('\n') : (m[3] || ''), label: m[3] || '', imgs };
      }));
      let msgs = await read(), tries = 0;
      while (msgs.length < max && tries++ < 8) {
        const before = msgs.length;
        await page.evaluate(() => { const f = document.querySelector('[aria-roledescription="message"]'); if (f) f.scrollIntoView({ block: 'start' }); });
        await page.keyboard.press('PageUp').catch(() => { }); await page.waitForTimeout(1800);
        msgs = await read(); if (msgs.length === before) break;
      }
      const head = await page.evaluate(() => { const h = document.querySelector('[role="main"] h1, [role="main"] h2, h2'); return h ? h.innerText : null; });
      return { url: page.url(), title: head, count: msgs.length, messages: msgs.slice(-max) };
    } finally { if (page) await page.close().catch(() => { }); }
  }

  // Restauration de l'historique chiffré (code PIN Messenger, tapé une fois, jamais enregistré ni journalisé)
  async function messengerPin(pin) {
    if (!/^\d{6}$/.test(String(pin || ''))) return { ok: false, reason: 'format' };
    let page = null;
    try {
      const c = await browser(); page = await c.newPage();
      await messengerLogin(page); await page.waitForTimeout(8000);
      const href = await page.evaluate(() => { const a = [...document.querySelectorAll('a[href*="/e2ee/t/"]')][0]; return a && a.getAttribute('href'); });
      if (href) await page.goto(new URL(href, 'https://www.messenger.com').href, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(6000);
      const count = () => page.evaluate(() => (document.body.innerText.match(/Message non restauré|Message not restored/g) || []).length);
      const before = await count();
      let box = page.locator('input[inputmode="numeric"], input[autocomplete="one-time-code"], input[maxlength="1"]');
      if (!(await box.count())) { const b = page.getByRole('button', { name: /Restaurer maintenant|Restore now/ }); if (await b.count()) { await b.first().click({ force: true }); await page.waitForTimeout(3000); } }
      box = page.locator('input[inputmode="numeric"], input[autocomplete="one-time-code"], input[maxlength="1"]');
      const n = await box.count(); if (!n) return { ok: false, reason: 'no-pin-dialog', before };
      await box.first().click(); await page.keyboard.type(String(pin), { delay: 120 });
      await page.waitForTimeout(20000);
      const after = await count(); const still = await page.locator('input[maxlength="1"], input[inputmode="numeric"]').count();
      const err = await page.evaluate(() => /incorrect|Code PIN erroné|Wrong PIN|réessayer/i.test(document.body.innerText));
      return { ok: !err && still === 0 && (after < before || before === 0), before, after, dialogStill: still > 0, error: err };
    } finally { if (page) await page.close().catch(() => { }); }
  }

  // Messenger (13 déc. 2026) : sonde de facebook.com/messages — trames WebSocket (Lightspeed / MQTT), réponses GraphQL,
  // discussions et messages lus dans la page (seul moyen pour les discussions chiffrées de bout en bout).
  async function probeMessenger(tag = 'msgr') {
    let page = null;
    const dir = path.join(dataDir, 'probe-msgr', tag + '-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '')); fs.mkdirSync(dir, { recursive: true });
    const ws = fs.createWriteStream(path.join(dir, 'ws.jsonl')); let nWs = 0, nGql = 0;
    const frame = (dir_, url, p) => { nWs++; const b = Buffer.isBuffer(p) ? p : Buffer.from(String(p)); ws.write(JSON.stringify({ t: Date.now(), dir: dir_, url: url.slice(0, 120), len: b.length, b64: b.toString('base64') }) + '\n'); };
    try {
      const c = await browser(); page = await c.newPage();
      page.on('websocket', w => { w.on('framereceived', f => frame('in', w.url(), f.payload)); w.on('framesent', f => frame('out', w.url(), f.payload)); });
      page.on('response', async r => { try { const u = new URL(r.url()); if (!/\/api\/graphql\/?$|\/ajax\/|\/messages/.test(u.pathname)) return; const f = new URLSearchParams(r.request().postData() || '').get('fb_api_req_friendly_name') || u.pathname.replace(/\W+/g, '_'); fs.writeFileSync(path.join(dir, `${String(++nGql).padStart(3, '0')}-${f.slice(0, 80)}.txt`), await r.text()); } catch { } });
      await messengerLogin(page);
      await page.waitForTimeout(12000);
      fs.writeFileSync(path.join(dir, 'page.html'), await page.content());
      const threads = await page.evaluate(() => [...document.querySelectorAll('a[href*="/t/"]')].filter(a => /\/t\/\d+/.test(a.getAttribute('href'))).map(a => ({ href: a.getAttribute('href'), text: a.innerText.split('\n').map(x => x.trim()).filter(Boolean).slice(0, 6), img: (a.querySelector('img,image') || {}).src || (a.querySelector('image') && a.querySelector('image').getAttribute('xlink:href')) || null })));
      fs.writeFileSync(path.join(dir, 'threads.json'), JSON.stringify(threads, null, 1));
      fs.writeFileSync(path.join(dir, 'url.txt'), page.url());
      let msgs = [];
      if (threads[0]) {
        await page.goto(new URL(threads[0].href, 'https://www.messenger.com').href, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.waitForTimeout(10000);
        msgs = await page.evaluate(() => [...document.querySelectorAll('[role="main"] [role="row"], [role="main"] [data-testid*="message"]')].map(r => ({ text: r.innerText.slice(0, 500), aria: r.getAttribute('aria-label'), html: r.outerHTML.length })));
        fs.writeFileSync(path.join(dir, 'messages.json'), JSON.stringify(msgs, null, 1));
        fs.writeFileSync(path.join(dir, 'thread.html'), await page.content());
        await page.screenshot({ path: path.join(dir, 'thread.png') }).catch(() => { });
      }
      return { dir, url: page.url(), ws: nWs, gql: nGql, threads: threads.length, messages: msgs.length, sample: threads.slice(0, 8).map(t => t.text.slice(0, 2).join(' — ')) };
    } finally { if (page) await page.close().catch(() => { }); ws.end(); }
  }

  // Notifications : page /notifications ; les requêtes qui marquent « vu » sur facebook.com sont bloquées (le badge reste intact)
  async function readNotifications() {
    let page = null;
    try {
      const c = await browser(); page = await c.newPage(); const got = [];
      await page.route('**/api/graphql/**', route => {
        const b = route.request().postData() || '';
        if (/UpdateSeenState|BadgeCountClear|MarkRead|MarkSeen|SeenStateMutation/i.test(b)) return route.abort();
        return route.continue();
      });
      page.on('response', async r => { try { if (/\/api\/graphql\/?$/.test(new URL(r.url()).pathname)) got.push(...E.parseChunks(await r.text())); } catch { } });
      await page.goto('https://www.facebook.com/notifications', { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(3500);
      try { const html = await page.content(); for (const m of html.matchAll(/<script type="application\/json"[^>]*>([\s\S]*?)<\/script>/g)) if (m[1].includes('NotifPageNotificationRow')) got.push(...E.parseChunks(m[1])); } catch { }
      const list = E.notificationsFrom(got);
      if (list.length) { notifs.list = list.slice(0, 50); notifs.at = Date.now(); saveNotifs(); }
      log(`notifications : ${list.length} lues, ${list.filter(n => !n.seen).length} non vues`);
    } catch (e) { log('notifications : erreur ' + e.message); }
    finally { if (page) await page.close().catch(() => { }); }
  }
  // état vu/lu côté app (local : facebook.com n'est pas modifié)
  function notifications() {
    const L = notifs.local || {};
    const force = new Set(L.forceUnseen || []);
    return notifs.list.map(n => force.has(n.id) ? { ...n, seen: false, read: false } : ({ ...n, seen: n.seen || !!L.allSeenAt && (n.time || 0) * 1000 <= L.allSeenAt || !!(L.seen || {})[n.id], read: n.read || !!(L.read || {})[n.id] }));
  }
  // test du badge : les n plus récentes redeviennent non vues (dans le bridge seulement)
  function simulateUnseen(n = 3) { notifs.local = notifs.local || {}; notifs.local.forceUnseen = notifs.list.slice(0, n).map(x => x.id); if (notifs.local.read) for (const id of notifs.local.forceUnseen) delete notifs.local.read[id]; saveNotifs(); }
  function markNotifs({ allSeen, read }) {
    notifs.local = notifs.local || {};
    if (allSeen) { notifs.local.allSeenAt = Date.now(); notifs.local.forceUnseen = []; }
    if (read) { notifs.local.read = notifs.local.read || {}; for (const id of [].concat(read)) notifs.local.read[id] = 1; }
    saveNotifs();
  }

  // Recherche de personnes : page /search/people/?q= dans un onglet dédié, résultats en cache 10 min
  const SEARCH = new Map(); let searchPage = null, searchChain = Promise.resolve();
  function searchPeople(q, maxMs = 12000) {
    q = String(q || '').trim().toLowerCase().slice(0, 60);
    if (q.length < 2) return Promise.resolve([]);
    const c = SEARCH.get(q); if (c && Date.now() - c.at < 600e3) return Promise.resolve(c.list);
    const job = searchChain = searchChain.then(async () => {
      const again = SEARCH.get(q); if (again && Date.now() - again.at < 600e3) return again.list;
      const got = [];
      try {
        const ctxx = await browser();
        if (!searchPage || searchPage.isClosed()) searchPage = await ctxx.newPage();
        const onResp = async r => { try { if (/\/api\/graphql\/?$/.test(new URL(r.url()).pathname)) got.push(...E.parseChunks(await r.text())); } catch { } };
        searchPage.on('response', onResp);
        // recherche « Tout » : personnes, groupes et pages en une seule page
        await searchPage.goto('https://www.facebook.com/search/top/?q=' + encodeURIComponent(q), { waitUntil: 'domcontentloaded', timeout: 25000 });
        await searchPage.waitForTimeout(2500);
        try { const html = await searchPage.content(); for (const m of html.matchAll(/<script type="application\/json"[^>]*>([\s\S]*?)<\/script>/g)) if (/"(User|Group|Page)"/.test(m[1])) got.push(...E.parseChunks(m[1])); } catch { }
        searchPage.off('response', onResp);
        const me = (feed[0] && null); // (pas d'exclusion pour l'instant)
        const norm = t => t.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        const nq = norm(q), w0 = nq.split(/\s+/)[0];
        const list = E.entitiesFrom(got).filter(p => norm(p.name).includes(nq) || norm(p.name).split(/\s+/).some(w => w.startsWith(w0))).slice(0, 25);
        SEARCH.set(q, { at: Date.now(), list });
        log(`recherche « ${q} » : ${list.filter(x => x.type === 'User').length} personnes, ${list.filter(x => x.type === 'Group').length} groupes, ${list.filter(x => x.type === 'Page').length} pages`);
        return list;
      } catch (e) { log('recherche : erreur ' + e.message); return []; }
    });
    return Promise.race([job, new Promise(r => setTimeout(() => r((SEARCH.get(q) || {}).list || []), maxMs))]);
  }
  // Personnes déjà connues (auteurs du fil, commentaires, expéditeurs de notifications) : suggestions immédiates
  function knownPeople() {
    const m = new Map();
    for (const s of feed) if (s.actor && /^\d+$/.test(String(s.actor.id))) m.set(String(s.actor.id), { id: String(s.actor.id), name: s.actor.name, pic: s.actor.pic, type: s.actor.type || 'User' });
    for (const n of notifs.list || []) if (n.sender && /^\d+$/.test(n.sender.id) && !m.has(n.sender.id)) m.set(n.sender.id, { id: n.sender.id, name: n.sender.name, pic: n.img, type: n.sender.type || 'User' });
    for (const c of CMT.values()) for (const x of c.list || []) if (x.author && /^\d+$/.test(String(x.author.id)) && !m.has(String(x.author.id))) m.set(String(x.author.id), { id: String(x.author.id), name: x.author.name, pic: x.author.pic, type: x.author.type || 'User' });
    return [...m.values()].filter(p => p.name);
  }

  // Fil frais pour l'app (haut du fil) : si le cache a plus de maxAge, lecture rapide (1 défilement, notifications ensuite),
  // ou attente de la lecture en cours ; au plus timeoutMs.
  async function fresh(maxAge = 45e3, timeoutMs = 25e3) {
    if (Date.now() - st.lastOk < maxAge) return false;
    const t0 = Date.now();
    while (st.busy && Date.now() - t0 < timeoutMs) await new Promise(r => setTimeout(r, 300));
    if (Date.now() - st.lastOk < maxAge) return true;
    return Promise.race([run(1, false).then(r => (schedule(), r)), new Promise(r => setTimeout(() => r(false), Math.max(1000, timeoutMs - (Date.now() - t0))))]);
  }

  function schedule() { clearTimeout(timer); if (!stopping && st.running) timer = setTimeout(async () => { await run(); schedule(); }, pollMs); }
  async function start() { if (st.running) return; stopping = false; st.running = true; await run(); schedule(); }
  async function stop() { stopping = true; st.running = false; clearTimeout(timer); while (st.busy) await new Promise(r => setTimeout(r, 300)); if (ctx) { await ctx.close().catch(() => { }); ctx = null; } }
  // Rafraîchit en arrière-plan si le cache a plus de maxAge (appelé quand l'app demande le fil)
  function touch(maxAge = 120e3) { if (st.running && !st.busy && Date.now() - st.lastRun > maxAge) run().then(schedule); }

  return { browser, messengerLogin, messengerThread, messengerPin, probeMessenger, fresh, searchPeople, knownPeople, notifications, markNotifs, simulateUnseen, readNotifications, probe, comments, like, start, stop, run: () => run().then(r => (schedule(), r)), touch, feed: () => feed, status: () => ({ ...st, count: feed.length }), clear: () => { feed = []; try { fs.unlinkSync(FEED); } catch { } } };
};
