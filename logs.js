'use strict';
// Brigitte — journaux par bridge (13 déc. 2026) — leo vza
// <DATA_DIR>/logs/<client_id>/ : device.json (dernier appareil vu), tweak.log (journal envoyé par le tweak),
// crash-*.txt (plantages et rapports d'erreur de l'app), access.log (requêtes relayées vers le moteur).
// Gardés après la suppression d'un bridge (le dossier du moteur, lui, est effacé), lisibles dans Admin ▸ Journaux.
const fs = require('node:fs');
const path = require('node:path');

module.exports = function logs({ DATA_DIR }) {
  const ROOT = path.join(DATA_DIR, 'logs');
  fs.mkdirSync(ROOT, { recursive: true, mode: 0o700 });
  const clean = cid => String(cid).replace(/[^A-Z0-9]/g, '');
  const dirOf = cid => path.join(ROOT, clean(cid));
  const redact = s => String(s)
    .replace(/((?:access_)?token|xs|c_user|datr|auth_token|ct0|session_key|secret)([=:"'\s]+)[A-Za-z0-9%._|:-]{6,}/gi, '$1$2•••');
  const MAXF = 3 << 20;

  function append(file, text) {
    try { const st = fs.statSync(file); if (st.size > MAXF) { const buf = fs.readFileSync(file); fs.writeFileSync(file, buf.subarray(buf.length - (MAXF >> 1))); } } catch { }
    fs.appendFileSync(file, text, { mode: 0o600 });
  }
  const str = (v, n) => typeof v === 'string' ? v.slice(0, n) : (typeof v === 'number' || typeof v === 'boolean') ? String(v) : '';

  function save(b, j) {
    const d = dirOf(b.client_id); fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    const now = new Date(), stamp = now.toISOString().replace(/[:.]/g, '-');
    const device = { app: str(j.app, 80), appVersion: str(j.appVersion, 40), tweak: str(j.tweak, 20), ios: str(j.ios, 20), model: str(j.model, 40),
      slide: str(j.slide, 40), launches: str(j.launches, 12), reason: str(j.reason, 40) };
    let crashes = 0;
    const list = Array.isArray(j.crashes) ? j.crashes.slice(0, 20) : [];
    if (j.files && typeof j.files === 'object') for (const [k, v] of Object.entries(j.files).slice(0, 10)) list.push({ name: 'app-' + k, text: v });
    list.forEach((c, i) => {
      const text = str(c && c.text, 400000); if (!text.trim()) return;
      const name = str(c.name, 60).replace(/\.txt$/, '').replace(/[^A-Za-z0-9._-]/g, '_') || 'crash';
      fs.writeFileSync(path.join(d, `crash-${stamp}-${i}-${name}.txt`), redact(`${device.app} ${device.appVersion} · tweak ${device.tweak} · iOS ${device.ios} · ${device.model} · slide ${device.slide}\nreçu ${now.toISOString()}\n\n${text}`), { mode: 0o600 });
      crashes++;
    });
    // garde les 40 plus récents
    const all = fs.readdirSync(d).filter(f => f.startsWith('crash-')).sort();
    for (const f of all.slice(0, Math.max(0, all.length - 40))) try { fs.unlinkSync(path.join(d, f)); } catch { }
    const log = str(j.log, 2 << 20);
    append(path.join(d, 'tweak.log'), `\n===== envoi ${now.toISOString()} · ${device.app} ${device.appVersion} · tweak ${device.tweak} · iOS ${device.ios} · ${device.model}${crashes ? ` · ${crashes} rapport(s) de plantage` : ''} =====\n` + redact(log));
    fs.writeFileSync(path.join(d, 'device.json'), JSON.stringify({ device, last: now.getTime() }), { mode: 0o600 });
    return crashes;
  }

  function access(cid, line) { try { const d = dirOf(cid); fs.mkdirSync(d, { recursive: true, mode: 0o700 }); append(path.join(d, 'access.log'), redact(line) + '\n'); } catch { } }

  function info(cid) {
    let dev = null; try { dev = JSON.parse(fs.readFileSync(path.join(dirOf(cid), 'device.json'), 'utf8')); } catch { }
    let n = 0; try { n = fs.readdirSync(dirOf(cid)).filter(f => f.startsWith('crash-')).length; } catch { }
    return { device: dev && dev.device, last: dev && dev.last, crashes: n };
  }
  function tail(cid, file, n = 200) {
    try {
      const f = path.join(dirOf(cid), file), st = fs.statSync(f), len = Math.min(st.size, 256e3), buf = Buffer.alloc(len), fd = fs.openSync(f, 'r');
      fs.readSync(fd, buf, 0, len, st.size - len); fs.closeSync(fd);
      return buf.toString('utf8').split('\n').slice(-n).join('\n');
    } catch { return ''; }
  }
  function crashes(cid, n = 6) {
    try {
      return fs.readdirSync(dirOf(cid)).filter(f => f.startsWith('crash-')).sort().reverse().slice(0, n)
        .map(f => ({ name: f, text: fs.readFileSync(path.join(dirOf(cid), f), 'utf8').slice(0, 200000) }));
    } catch { return []; }
  }
  const list = () => { try { return fs.readdirSync(ROOT).filter(f => /^[A-Z0-9]{8}$/.test(f)); } catch { return []; } };
  function bundle(cid, engineLog) {
    const i = info(cid);
    return [`Brigitte — journaux du bridge ${clean(cid)} — ${new Date().toISOString()}`, '', '## Appareil', JSON.stringify(i, null, 2), '',
      ...crashes(cid, 40).flatMap(c => ['## ' + c.name, c.text, '']),
      '## Journal du tweak', tail(cid, 'tweak.log', 5000), '', '## Requêtes de l’app', tail(cid, 'access.log', 5000), '', '## Journal du moteur', engineLog || ''].join('\n');
  }
  return { save, access, info, tail, crashes, list, bundle };
};
