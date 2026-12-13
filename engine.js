'use strict';
// Brigitte — moteurs des bridges — leo vza
// Un XBridge (engine/) par bridge Twitter connecté, lancé à la demande sur 127.0.0.1:(19000 + id du bridge),
// mis en veille après ENGINE_IDLE_H heures sans requête, relancé s'il plante. La passerelle /brigitte/client/<id>/…
// vérifie le jeton du client puis relaie vers son moteur ; l'iPhone ne voit jamais les cookies X.
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

module.exports = function engines({ db, unseal, KEY, DATA_DIR, PUBLIC_URL, FBQ_DIR = '', BASE, vip = () => false }) {
  const pub = () => typeof PUBLIC_URL === 'function' ? PUBLIC_URL() : PUBLIC_URL; // adresse publique (peut changer en auto-hébergé)
  // vip(cid) : moteur d'un admin, jamais mis en veille ni évincé (13 déc. 2026)
  const DIR = process.env.ENGINE_DIR || path.join(__dirname, 'engine');
  const BIN = path.join(DIR, 'bin', 'xbridge.js');
  // Facebook 11.0 : moteur FBBridge (fbengine/), même Playwright/Chromium que XBridge (NODE_PATH) — 12 déc. 2026, leo vza
  const FB_DIR = process.env.FB_ENGINE_DIR || path.join(__dirname, 'fbengine');
  const FB_BIN = path.join(FB_DIR, 'server.js');
  // Facebook 11.0 et Messenger 2.7.2 : même moteur FBBridge (Messenger : BRIGITTE_APP=messenger, page messenger.com seule)
  const FBAPPS = new Set(['facebook', 'messenger']);
  const fbQueries = () => !FBQ_DIR || (fs.existsSync(path.join(FBQ_DIR, 'GraphQLQueries.data')) && fs.existsSync(path.join(FBQ_DIR, 'queryids.json')));
  const fbAvailable = (app = 'messenger') => (app !== 'facebook' || fbQueries()) && !!KEY && fs.existsSync(FB_BIN) && fs.existsSync(path.join(DIR, 'node_modules', 'playwright'));
  const ROOT = path.join(DATA_DIR, 'engines');
  const LOGS = require('./logs')({ DATA_DIR }); // journal des requêtes de l'app (Admin ▸ Journaux)
  const IDLE = (+process.env.ENGINE_IDLE_H || 6) * 3600e3;
  const MAX = +process.env.ENGINE_MAX || 6; // moteurs simultanés (un Chromium chacun)
  const INTERNAL = crypto.randomBytes(24).toString('hex'); // secret partagé avec les moteurs, change à chaque démarrage
  const available = () => !!KEY && fs.existsSync(BIN) && fs.existsSync(path.join(DIR, 'node_modules', 'playwright'));
  const run = new Map(); // client_id -> { proc, port, state, since, lastUse, restarts, statusAt, status }
  fs.mkdirSync(ROOT, { recursive: true });

  // (13 déc. 2026) plafond mémoire PAR moteur : chaque moteur (node + son Chromium) va dans son propre cgroup
  // sous celui du service (systemd Delegate=yes). ENGINE_MEM_MB par moteur (800 par défaut). Sans délégation : rien.
  const ENGINE_MEM = (process.env.ENGINE_MEM_MB === '0' ? 0 : (+process.env.ENGINE_MEM_MB || 800)) * 1048576;
  const CG = (() => {
    try {
      const rel = (/^0::(.*)$/m.exec(fs.readFileSync('/proc/self/cgroup', 'utf8')) || [])[1]; if (!rel) return null;
      let root = '/sys/fs/cgroup' + rel.replace(/\/main$/, '');
      if (!rel.endsWith('/main')) { fs.mkdirSync(root + '/main', { recursive: true }); fs.writeFileSync(root + '/main/cgroup.procs', String(process.pid)); }
      fs.writeFileSync(root + '/cgroup.subtree_control', '+memory +pids');
      console.log('moteurs : cgroup', root, '—', ENGINE_MEM / 1048576, 'Mo par moteur');
      return root;
    } catch (e) { console.error('moteurs : pas de cgroup par moteur (' + e.message + ')'); return null; }
  })();
  const cgName = cid => 'eng-' + cid.replace(/[^A-Za-z0-9]/g, '');
  // Messenger : page messenger.com (~700 Mo) + page annexe -> plafond plus haut
  const memFor = app => !ENGINE_MEM ? 0 : app === 'messenger' ? (+process.env.ENGINE_MEM_MB_MESSENGER || 1100) * 1048576 : app === 'twitter' ? (+process.env.ENGINE_MEM_MB_TWITTER || 1000) * 1048576 : ENGINE_MEM;
  function cgPut(cid, pid, lim = ENGINE_MEM) {
    if (!CG) return;
    const d = CG + '/' + cgName(cid);
    try {
      fs.mkdirSync(d, { recursive: true });
      // ENGINE_MEM_MB=0 : pas de plafond (le moteur est seulement suivi, pour la page Mémoire)
      fs.writeFileSync(d + '/memory.high', lim > 0 ? String(Math.floor(lim * 0.9)) : 'max');
      fs.writeFileSync(d + '/memory.max', lim > 0 ? String(lim) : 'max');
      try { fs.writeFileSync(d + '/memory.swap.max', String(128 * 1048576)); } catch { }
      try { fs.writeFileSync(d + '/memory.oom.group', '1'); } catch { }
      fs.writeFileSync(d + '/cgroup.procs', String(pid));
    } catch (e) { console.error('cgroup moteur', cid, e.message); }
  }
  function cgDrop(cid, tries = 6) {
    if (!CG) return;
    const d = CG + '/' + cgName(cid);
    try { fs.rmdirSync(d); } catch (e) { if (e.code === 'EBUSY' && tries > 0) setTimeout(() => cgDrop(cid, tries - 1), 5e3).unref(); }
  }
  // mémoire en direct (Admin ▸ Mémoire) : service entier, panel, et chaque moteur (node + Chromium)
  function mem() {
    if (!CG) return null;
    const rd = f => { try { const v = fs.readFileSync(f, 'utf8').trim(); return v === 'max' ? null : +v; } catch { return null; } };
    const out = { total: rd(CG + '/memory.current'), high: rd(CG + '/memory.high'), max: rd(CG + '/memory.max'), peak: rd(CG + '/memory.peak'),
      swap: rd(CG + '/memory.swap.current'), panel: rd(CG + '/main/memory.current'), engineMax: ENGINE_MEM, engines: [] };
    let dirs = []; try { dirs = fs.readdirSync(CG).filter(d => d.startsWith('eng-')); } catch { }
    for (const d of dirs) {
      const cid = d.slice(4), e = run.get(cid);
      let ev = {}; try { ev = Object.fromEntries(fs.readFileSync(CG + '/' + d + '/memory.events', 'utf8').trim().split('\n').map(l => l.split(' '))); } catch { }
      out.engines.push({ cid, cur: rd(CG + '/' + d + '/memory.current'), peak: rd(CG + '/' + d + '/memory.peak'), max: rd(CG + '/' + d + '/memory.max'),
        swap: rd(CG + '/' + d + '/memory.swap.current'), throttled: +(ev.high || 0), oom: +(ev.oom_kill || 0), state: e ? e.state : 'orphelin', since: e ? e.since : null, lastUse: e ? e.lastUse : null });
    }
    return out;
  }
  const cgMem = cid => { if (!CG) return null; try { return +fs.readFileSync(CG + '/' + cgName(cid) + '/memory.current', 'utf8'); } catch { return null; } };

  const KA = 'abcdefghjkmnpqrstuvwxyz23456789';
  const engineKey = cid => { const h = crypto.createHmac('sha256', KEY || 'x').update('xb:' + cid).digest(); let s = 'xb_'; for (let i = 0; i < 28; i++) s += KA[h[i] % KA.length]; return s; };
  const portOf = b => 19000 + b.id;
  const dirOf = cid => path.join(ROOT, cid.replace(/[^A-Z0-9]/g, ''));
  const logOf = cid => path.join(dirOf(cid), 'engine.log');
  const publicOf = cid => `${pub()}${BASE}/client/${cid}`;

  function start(b) {
    const cur = run.get(b.client_id);
    if (cur && (cur.state === 'up' || cur.state === 'starting')) return cur;
    if (cur && cur.wipeUntil && Date.now() < cur.wipeUntil) return null; // effacement en cours : pas de démarrage
    if (!b.secret || !(FBAPPS.has(b.app) ? fbAvailable(b.app) : available())) return null;
    // (13 déc. 2026) un seul moteur à la fois par testeur : Twitter OU Facebook. Démarrer l'un arrête l'autre.
    if (b.user_id && !vip(b.client_id)) for (const o of db.prepare('SELECT client_id FROM bridges WHERE user_id=? AND client_id!=?').all(b.user_id, b.client_id)) { // admin : autant de moteurs qu'il veut
      const oe = run.get(o.client_id); if (oe && (oe.state === 'up' || oe.state === 'starting')) { console.log('moteur', o.client_id, 'arrêté : le testeur passe à', b.app); stop(o.client_id, 'switch'); }
    }
    const live = [...run.values()].filter(e => e.state === 'up' || e.state === 'starting');
    if (live.length >= MAX) { // place au moteur le moins récemment utilisé
      const lru = live.filter(x => !vip(x.cid)).sort((x, y) => x.lastUse - y.lastUse)[0]; if (lru) stop(lru.cid, 'lru');
    }
    let sec; try { sec = unseal(b.secret); } catch (e) { console.error('engine unseal', b.client_id, e.message); return null; }
    const dir = dirOf(b.client_id); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { if (fs.statSync(logOf(b.client_id)).size > 5e6) fs.truncateSync(logOf(b.client_id), 0); } catch { }
    const fd = fs.openSync(logOf(b.client_id), 'a', 0o600);
    const fb = FBAPPS.has(b.app);
    const env = fb ? {
      PATH: process.env.PATH, HOME: dir, NODE_ENV: 'production', DATA_DIR: dir, HOST: '127.0.0.1', PORT: String(portOf(b)), NODE_PATH: path.join(DIR, 'node_modules'),
      ...(FBQ_DIR ? { FB_QUERIES_DIR: FBQ_DIR } : {}), FB_C_USER: sec.c_user, FB_XS: sec.xs, FB_DATR: sec.datr || '', FB_NAME: b.account || '', BRIGITTE_INTERNAL: INTERNAL,
      FB_POLL_MS: process.env.ENGINE_POLL_MS || '180000',
      ...(b.app === 'messenger' ? { BRIGITTE_APP: 'messenger', MSG_SEND: '1', MSG_HISTORY: process.env.MSG_HISTORY || '60' } : {}),
    } : {
      PATH: process.env.PATH, HOME: dir, NODE_ENV: 'production', DATA_DIR: dir, HOST: '127.0.0.1', PORT: String(portOf(b)),
      PUBLIC_URL: publicOf(b.client_id), X_SCREEN_NAME: b.account || '', X_AUTH_TOKEN: sec.auth_token, X_CT0: sec.ct0,
      HEADLESS: 'true', OPEN_READ: 'true', STRICT_AUTH: 'false', MEDIA_PROXY: 'true', ALLOW_WRITES: 'true',
      POLL_INTERVAL_MS: process.env.ENGINE_POLL_MS || '120000', LOG_LEVEL: 'info',
      BRIGITTE_INTERNAL: INTERNAL, XB_FIXED_KEY: engineKey(b.client_id),
    };
    if (process.env.PLAYWRIGHT_BROWSERS_PATH) env.PLAYWRIGHT_BROWSERS_PATH = process.env.PLAYWRIGHT_BROWSERS_PATH;
    if (process.env.CHROMIUM_PATH) env.CHROMIUM_PATH = process.env.CHROMIUM_PATH;
    fs.writeSync(fd, `\n=== ${new Date().toISOString()} démarrage (Brigitte) ===\n`);
    const proc = fb
      ? spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--max-old-space-size=160', FB_BIN], { cwd: FB_DIR, env, stdio: ['ignore', fd, fd] })
      : spawn(process.execPath, ['--disable-warning=ExperimentalWarning', BIN, 'serve'], { cwd: DIR, env, stdio: ['ignore', fd, fd] });
    fs.closeSync(fd);
    if (proc.pid) cgPut(b.client_id, proc.pid, memFor(b.app));
    const e = { cid: b.client_id, id: b.id, proc, port: portOf(b), state: 'starting', since: Date.now(), lastUse: Date.now(), restarts: cur ? cur.restarts : 0, status: null, statusAt: 0, wanted: true };
    run.set(b.client_id, e);
    proc.on('exit', (code, sig) => {
      setTimeout(() => cgDrop(b.client_id), 3e3).unref();
      if (run.get(b.client_id) !== e) return;
      e.state = e.wanted ? 'crashed' : 'stopped'; e.exit = sig || code;
      if (e.wanted && e.restarts < 3) { // plantage : relance (3 fois max par heure)
        e.restarts++; setTimeout(() => { const nb = db.prepare('SELECT * FROM bridges WHERE client_id=?').get(b.client_id); if (nb && nb.secret && run.get(b.client_id) === e) start(nb); }, 15e3).unref();
      }
    });
    return e;
  }

  function stop(cid, why = 'stop') {
    const e = run.get(cid); if (!e) return;
    e.wanted = false; e.state = 'stopped'; e.why = why;
    try { e.proc.kill('SIGTERM'); } catch { }
    setTimeout(() => { try { if (e.proc.exitCode === null) e.proc.kill('SIGKILL'); } catch { } }, 8e3).unref();
  }

  // Supprime l'état du moteur (profil Chromium avec la session X, cache) : à la déconnexion du compte ou à la suppression du bridge.
  // (12 déc. 2026) l'effacement différé ne doit toucher que CE moteur : s'il a été relancé entre-temps, on n'efface rien
  // (sinon le nouveau moteur est perdu de vue et Brigitte en relance en boucle sur un port occupé)
  function wipe(cid) {
    stop(cid, 'wipe'); const e = run.get(cid); if (e) e.wipeUntil = Date.now() + 10e3;
    setTimeout(() => { if (run.get(cid) !== e) return; try { fs.rmSync(dirOf(cid), { recursive: true, force: true }); } catch { } run.delete(cid); }, 9e3).unref();
  }

  function post(cid, p, obj, ms = 120e3) {
    const e = run.get(cid); if (!e || e.state !== 'up') return Promise.resolve(null);
    const body = Buffer.from(JSON.stringify(obj || {}));
    return new Promise(res => {
      const r = http.request({ host: '127.0.0.1', port: e.port, path: p, method: 'POST', timeout: ms, headers: { 'x-brigitte-internal': INTERNAL, 'content-type': 'application/json', 'content-length': body.length } }, rs => {
        let d = ''; rs.setEncoding('utf8'); rs.on('data', c => { if (d.length < 1e5) d += c; }); rs.on('end', () => { try { res(JSON.parse(d)); } catch { res(null); } });
      });
      r.on('timeout', () => r.destroy()); r.on('error', () => res(null)); r.end(body);
    });
  }
  function get(port, p, ms = 3000) {
    return new Promise(res => {
      const r = http.get({ host: '127.0.0.1', port, path: p, timeout: ms, headers: { 'x-brigitte-internal': INTERNAL } }, rs => {
        let d = ''; rs.setEncoding('utf8'); rs.on('data', c => { if (d.length < 1e6) d += c; }); rs.on('end', () => { try { res({ code: rs.statusCode, json: JSON.parse(d) }); } catch { res({ code: rs.statusCode, json: null }); } });
      });
      r.on('timeout', () => r.destroy()); r.on('error', () => res(null));
    });
  }

  async function waitUp(e, ms = 30e3) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (e.state !== 'starting' && e.state !== 'up') return false;
      const r = await get(e.port, '/_xbridge/status', 1500);
      if (r && r.code === 200) { e.state = 'up'; return true; }
      await new Promise(r => setTimeout(r, 700));
    }
    return false;
  }

  async function status(b) {
    const e = run.get(b.client_id);
    if (!e) return { state: 'idle' };
    if ((e.state === 'up' || e.state === 'starting') && Date.now() - e.statusAt > 8e3) {
      const r = await get(e.port, '/_xbridge/status', 2500);
      if (r && r.code === 200) { e.state = 'up'; e.status = r.json; e.statusAt = Date.now(); }
    }
    const s = e.status || {}; const h = s.harvester || s.state || s;
    return { state: e.state, since: e.since, lastUse: e.lastUse, restarts: e.restarts, why: e.why || null, exit: e.exit ?? null,
      loggedIn: h.loggedIn ?? null, lastRun: h.lastRun ?? null, passes: h.passes ?? null, collected: h.collected ?? null, lastError: h.lastError ?? null, mem: cgMem(b.client_id), memMax: CG ? ENGINE_MEM : null };
  }

  function logTail(cid, n = 60) {
    try {
      const st = fs.statSync(logOf(cid)), len = Math.min(st.size, 64e3), buf = Buffer.alloc(len), fd = fs.openSync(logOf(cid), 'r');
      fs.readSync(fd, buf, 0, len, st.size - len); fs.closeSync(fd);
      return buf.toString('utf8').split('\n').slice(-n).join('\n')
        .replace(/(auth_token|ct0|X_AUTH_TOKEN|X_CT0)([=:"\s]+)[A-Za-z0-9%_-]{8,}/g, '$1$2•••');
    } catch { return ''; }
  }

  // Relais d'une requête de l'app vers le moteur du client.
  async function proxy(req, res, b, rest, search) {
    let e = run.get(b.client_id);
    if (!e || (e.state !== 'up' && e.state !== 'starting')) e = start(b);
    if (!e) { res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '30' }); return res.end('{"errors":[{"code":130,"message":"Bridge engine unavailable"}]}'); }
    e.lastUse = Date.now();
    { // une ligne par requête : heure, méthode, chemin (+ nom de requête Facebook), code, durée, taille
      const t0 = Date.now(), q = new URLSearchParams(search || '');
      const nm = q.get('fb_api_req_friendly_name') || q.get('method') || q.get('query_id') || '';
      res.on('finish', () => LOGS.access(b.client_id, `${new Date().toISOString().slice(5, 19).replace('T', ' ')} ${req.method} ${rest.slice(0, 120)}${nm ? ' [' + nm.slice(0, 80) + ']' : ''}${res._brName ? ' {' + (() => { try { return decodeURIComponent(res._brName); } catch { return ''; } })() + '}' : ''} → ${res.statusCode} ${Date.now() - t0} ms ${res.getHeader('content-length') || ''}`));
      res.on('close', () => { if (!res.writableFinished) LOGS.access(b.client_id, `${new Date().toISOString().slice(5, 19).replace('T', ' ')} ${req.method} ${rest.slice(0, 120)}${nm ? ' [' + nm.slice(0, 80) + ']' : ''} → coupée par l'iPhone après ${Date.now() - t0} ms`); });
    }
    if (e.state !== 'up' && !(await waitUp(e))) { res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '20' }); return res.end('{"errors":[{"code":130,"message":"Bridge engine starting"}]}'); }
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!/^(host|connection|keep-alive|x-brigitte-.*|x-forwarded-.*|x-real-ip|cf-.*|cdn-loop|true-client-ip|content-length|transfer-encoding)$/i.test(k)) headers[k] = v;
    headers['x-brigitte-internal'] = INTERNAL; headers['x-brigitte-base'] = publicOf(b.client_id); headers['x-forwarded-proto'] = 'http';
    let body = null;
    if (req.method === 'POST' && /^\/oauth\/access_token\/?$/.test(rest)) { // xAuth : l'app se connecte avec la clé du moteur, quel que soit le mot de passe tapé
      const raw = await new Promise((ok, ko) => { const ch = []; let n = 0; req.on('data', c => { n += c.length; if (n > 65536) { ko(new Error('too big')); req.destroy(); } else ch.push(c); }); req.on('end', () => ok(Buffer.concat(ch).toString('utf8'))); req.on('error', ko); });
      const f = new URLSearchParams(raw); f.set('x_auth_password', engineKey(b.client_id)); if (!f.get('x_auth_username') && b.account) f.set('x_auth_username', b.account);
      body = Buffer.from(f.toString()); headers['content-type'] = 'application/x-www-form-urlencoded';
    }
    if (body) headers['content-length'] = String(body.length);
    else if (req.headers['content-length']) headers['content-length'] = req.headers['content-length'];
    else if (req.headers['transfer-encoding']) headers['transfer-encoding'] = req.headers['transfer-encoding'];
    const up = http.request({ host: '127.0.0.1', port: e.port, method: req.method, path: rest + (search || ''), headers, timeout: 180e3 }, rs => {
      const h = { ...rs.headers }; delete h.connection; delete h['keep-alive']; res._brName = h['x-br-name']; delete h['x-br-name'];
      res.writeHead(rs.statusCode || 502, h); rs.pipe(res);
    });
    up.on('timeout', () => up.destroy(new Error('timeout')));
    up.on('error', err => { if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end('{"errors":[{"code":131,"message":"Bridge engine error"}]}'); } else res.destroy(); console.error('engine proxy', b.client_id, err.message); });
    if (body) up.end(body); else req.pipe(up);
  }

  // veille : arrête les moteurs inutilisés ; remet à zéro le compteur de relances chaque heure
  setInterval(() => { const t = Date.now(); for (const e of run.values()) { if ((e.state === 'up' || e.state === 'starting') && t - e.lastUse > IDLE && !vip(e.cid)) stop(e.cid, 'idle'); if (t - e.since > 3600e3) e.restarts = 0; } }, 300e3).unref();
  const shutdown = () => { for (const e of run.values()) try { e.wanted = false; e.proc.kill('SIGTERM'); } catch { } };
  process.on('exit', shutdown);

  return { post, waitUp, mem, available: app => FBAPPS.has(app) ? fbAvailable(app) : available(), start, stop, wipe, status, proxy, logTail, running: () => [...run.values()], isRunning: cid => { const e = run.get(cid); return !!e && (e.state === 'up' || e.state === 'starting'); } };
};
