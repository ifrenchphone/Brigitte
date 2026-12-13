'use strict';
// Brigitte — mises à jour signées (13 déc. 2026, leo vza)
//  - Serveur officiel (iwayback.shop, UPDATE_PUBLISH=1) : l'admin publie la version en cours. Le code est emballé (tar.gz),
//    signé avec une clé Ed25519 qui ne quitte jamais le VPS (DATA_DIR/update-signing.pem), et listé dans
//    /brigitte/update/manifest.json.
//  - Installations Docker (BRIGITTE_SELFHOST=1) : vérifient le manifeste, téléchargent l'archive, contrôlent la taille,
//    le SHA-256 et la signature avec la clé publique intégrée ci-dessous, puis installent la version dans
//    DATA_DIR/app/<version> et redémarrent (le conteneur repart sur la nouvelle version, l'ancienne reste en secours).
// Jamais publié : GraphQLQueries.data / queryids.json (fichiers de Meta), données, clés, bases.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

// clé publique des mises à jour officielles (la clé privée correspondante est sur le VPS)
const PUBKEY = process.env.BRIGITTE_UPDATE_PUBKEY || `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAcWf9ztW7URZcYvlVncpvUGQia4hc2s8dYhpfwKnfRBg=
-----END PUBLIC KEY-----`;
const UPDATE_URL = process.env.BRIGITTE_UPDATE_URL || 'https://iwayback.shop/brigitte/update/manifest.json';

const vcmp = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d; } return 0; };
const signedText = m => `brigitte-update\n${m.version}\n${m.file}\n${m.size}\n${m.sha256}`;

// Fichiers emballés (relatifs au dossier de Brigitte) ; les moteurs sont dans engine/ (XBridge) et fbengine/ (FBBridge)
const CODE = ['server.js', 'engine.js', 'i18n.js', 'logs.js', 'mail.js', 'mem.js', 'repo.js', 'update.js', 'fbsetup.js', 'VERSION', 'icons', 'repo/CydiaIcon.png',
  'engine/bin', 'engine/src', 'engine/package.json', 'engine/LICENSE', 'engine/README.md',
  'fbengine/server.js', 'fbengine/lib', 'fbengine/package.json'];

module.exports = function updates({ dir, DATA_DIR, log = console.log }) {
  const VERSION = (() => { try { return fs.readFileSync(path.join(dir, 'VERSION'), 'utf8').trim(); } catch { return '0.0.0'; } })();
  const PUB = path.join(DATA_DIR, 'updates');

  // ---------- serveur officiel : publication ----------
  function signingKey() {
    const f = path.join(DATA_DIR, 'update-signing.pem');
    if (!fs.existsSync(f)) { const { privateKey } = crypto.generateKeyPairSync('ed25519'); fs.writeFileSync(f, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 }); }
    return crypto.createPrivateKey(fs.readFileSync(f));
  }
  const publicKeyPem = () => crypto.createPublicKey(signingKey()).export({ type: 'spki', format: 'pem' }).toString();
  function published() { try { return JSON.parse(fs.readFileSync(path.join(PUB, 'history.json'), 'utf8')); } catch { return []; } }
  function publish(version, notes) {
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('version au format 1.2.3');
    const hist = published(); if (hist.some(h => vcmp(h.version, version) >= 0)) throw new Error('la version doit être plus récente que ' + hist[0].version);
    fs.mkdirSync(PUB, { recursive: true });
    // copie de travail : le code du serveur + VERSION, sans les fichiers de Meta
    const tmp = fs.mkdtempSync(path.join(DATA_DIR, 'pub-')); const root = path.join(tmp, 'brigitte');
    try {
      fs.mkdirSync(root);
      for (const rel of CODE) {
        const src = path.join(dir, rel); if (!fs.existsSync(src)) continue;
        fs.cpSync(src, path.join(root, rel), { recursive: true, filter: s => !/\.bak|GraphQLQueries\.data$|queryids\.json$|node_modules|\.db$|\.pem$/.test(s) });
      }
      // le tweak le plus récent, pour la source Cydia de chaque installation
      const debs = fs.existsSync(path.join(dir, 'repo/debs')) ? fs.readdirSync(path.join(dir, 'repo/debs')).filter(f => /^fr\.leovza\.brigitte_[\d.]+_iphoneos-arm\.deb$/.test(f)).sort((a, b) => vcmp(a.split('_')[1], b.split('_')[1])) : [];
      if (debs.length) { fs.mkdirSync(path.join(root, 'repo/debs'), { recursive: true }); fs.copyFileSync(path.join(dir, 'repo/debs', debs.at(-1)), path.join(root, 'repo/debs', debs.at(-1))); }
      fs.writeFileSync(path.join(root, 'VERSION'), version + '\n');
      const file = `brigitte-${version}.tgz`, out = path.join(PUB, file);
      execFileSync('tar', ['-czf', out, '-C', tmp, 'brigitte']);
      const buf = fs.readFileSync(out), sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      const m = { version, file, size: buf.length, sha256, notes: String(notes || '').slice(0, 2000), date: Date.now() };
      m.sig = crypto.sign(null, Buffer.from(signedText(m)), signingKey()).toString('base64');
      hist.unshift(m); fs.writeFileSync(path.join(PUB, 'history.json'), JSON.stringify(hist, null, 1));
      fs.writeFileSync(path.join(PUB, 'manifest.json'), JSON.stringify({ latest: m, history: hist.slice(0, 20).map(({ version, notes, date }) => ({ version, notes, date })) }));
      log(`mise à jour ${version} publiée (${Math.round(buf.length / 1024)} Ko)`);
      return m;
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }
  function serve(p, res) { // GET /update/manifest.json, /update/files/<fichier>
    if (p === '/update/manifest.json') { const f = path.join(PUB, 'manifest.json'); if (!fs.existsSync(f)) { res.writeHead(404); res.end(); return true; } res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache', 'Access-Control-Allow-Origin': '*' }); res.end(fs.readFileSync(f)); return true; }
    const m = /^\/update\/files\/(brigitte-[\d.]+\.tgz)$/.exec(p);
    if (m && fs.existsSync(path.join(PUB, m[1]))) { const f = path.join(PUB, m[1]); res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': fs.statSync(f).size }); fs.createReadStream(f).pipe(res); return true; }
    return false;
  }

  // ---------- installation Docker : vérification et installation ----------
  function get(url, max = 200 << 20) {
    return new Promise((ok, ko) => {
      const lib = url.startsWith('https:') ? https : http;
      lib.get(url, { headers: { 'User-Agent': 'Brigitte/' + VERSION }, timeout: 60000 }, r => {
        if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) return get(new URL(r.headers.location, url).href, max).then(ok, ko);
        if (r.statusCode !== 200) { r.resume(); return ko(new Error('HTTP ' + r.statusCode)); }
        const ch = []; let n = 0; r.on('data', c => { n += c.length; if (n > max) { r.destroy(); ko(new Error('trop gros')); } else ch.push(c); }); r.on('end', () => ok(Buffer.concat(ch))); r.on('error', ko);
      }).on('error', ko).on('timeout', function () { this.destroy(new Error('délai dépassé')); });
    });
  }
  let last = { checked: 0, latest: null, error: null };
  async function check() {
    if (UPDATE_URL === 'off') { last = { ...last, checked: Date.now(), error: 'mises à jour désactivées (BRIGITTE_UPDATE_URL=off)' }; return status(); }
    try { const j = JSON.parse((await get(UPDATE_URL, 1 << 20)).toString('utf8')); last = { checked: Date.now(), latest: j.latest || null, history: j.history || [], error: null }; }
    catch (e) { last = { ...last, checked: Date.now(), error: e.message }; }
    return status();
  }
  const status = () => ({ current: VERSION, latest: last.latest && last.latest.version, newer: !!(last.latest && vcmp(last.latest.version, VERSION) > 0), notes: last.latest && last.latest.notes, history: last.history || [], checked: last.checked, error: last.error });
  async function install() {
    if (!last.latest) await check();
    const m = last.latest; if (!m || vcmp(m.version, VERSION) <= 0) throw new Error('déjà à jour');
    if (!/^\d+\.\d+\.\d+$/.test(m.version) || !/^brigitte-[\d.]+\.tgz$/.test(m.file)) throw new Error('manifeste invalide');
    const okSig = crypto.verify(null, Buffer.from(signedText(m)), crypto.createPublicKey(PUBKEY), Buffer.from(String(m.sig || ''), 'base64'));
    if (!okSig) throw new Error('signature invalide : mise à jour refusée');
    const buf = await get(new URL('files/' + m.file, UPDATE_URL).href);
    if (buf.length !== m.size || crypto.createHash('sha256').update(buf).digest('hex') !== m.sha256) throw new Error('archive altérée : mise à jour refusée');
    const APP = path.join(DATA_DIR, 'app'), dest = path.join(APP, m.version), tmp = path.join(APP, '.tmp-' + m.version);
    fs.rmSync(tmp, { recursive: true, force: true }); fs.mkdirSync(tmp, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'pkg.tgz'), buf);
    // contrôle des chemins avant extraction : rien hors du dossier, pas de lien
    const names = execFileSync('tar', ['-tzf', path.join(tmp, 'pkg.tgz')]).toString().split('\n').filter(Boolean);
    const kinds = execFileSync('tar', ['-tzvf', path.join(tmp, 'pkg.tgz')]).toString().split('\n').filter(Boolean); // 1er caractère : type (GNU tar et bsdtar)
    if (names.length !== kinds.length) throw new Error('archive illisible');
    names.forEach((name, i) => {
      if (/^[lh]/.test(kinds[i])) throw new Error('lien interdit dans l\'archive');
      if (!name.startsWith('brigitte/') || name.split('/').includes('..') || name.startsWith('/')) throw new Error('chemin interdit : ' + name);
    });
    execFileSync('tar', ['-xzf', path.join(tmp, 'pkg.tgz'), '-C', tmp, '--no-same-owner']);
    // dépendances : celles de l'image (node_modules ne voyagent pas)
    for (const sub of ['engine', 'fbengine']) { const nm = path.join(dir, sub, 'node_modules'); if (fs.existsSync(nm) && !fs.existsSync(path.join(tmp, 'brigitte', sub, 'node_modules'))) fs.symlinkSync(fs.realpathSync(nm), path.join(tmp, 'brigitte', sub, 'node_modules')); }
    fs.rmSync(dest, { recursive: true, force: true }); fs.renameSync(path.join(tmp, 'brigitte'), dest); fs.rmSync(tmp, { recursive: true, force: true });
    // version de secours : celle qui tourne maintenant, si elle vient elle-même d'une mise à jour
    const prev = path.relative(APP, dir); if (/^\d+\.\d+\.\d+$/.test(prev)) fs.writeFileSync(path.join(APP, 'previous'), prev + '\n'); else fs.rmSync(path.join(APP, 'previous'), { force: true });
    fs.writeFileSync(path.join(APP, 'current'), m.version + '\n');
    log(`mise à jour ${m.version} installée, redémarrage`);
    return m.version;
  }
  // démarrage réussi : la version en cours est validée (le lanceur revient à l'image si elle n'a pas démarré)
  function markHealthy() { try { fs.rmSync(path.join(DATA_DIR, 'app', 'booting'), { force: true }); } catch { } }

  return { VERSION, publish, published, publicKeyPem, serve, check, status, install, markHealthy, vcmp, UPDATE_URL };
};
