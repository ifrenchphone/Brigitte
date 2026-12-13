'use strict';
// Brigitte — dépôt Cydia servi à la racine du panel (http://iwayback.shop/brigitte/) — leo vza
// Les .deb posés dans repo/debs/ sont lus au démarrage (et quand le dossier change) : Packages, Packages.gz,
// Packages.bz2 et Release sont générés en mémoire. Seule la dernière version de chaque paquet est listée.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

module.exports = function repo({ PUBLIC_URL, BASE }) {
  const DIR = process.env.REPO_DIR || path.join(__dirname, 'repo');
  const DEBS = path.join(DIR, 'debs');
  fs.mkdirSync(DEBS, { recursive: true });
  let LOGO_PNG = null; try { LOGO_PNG = fs.readFileSync(path.join(DIR, 'CydiaIcon.png')); } catch { }
  let idx = { files: {}, Packages: Buffer.alloc(0), gz: Buffer.alloc(0), bz2: null, Release: Buffer.alloc(0) };

  // contrôle d'un .deb : ar → control.tar.(gz|xz) → ./control
  function control(buf) {
    if (buf.toString('latin1', 0, 8) !== '!<arch>\n') throw new Error('pas un .deb');
    let o = 8;
    while (o + 60 <= buf.length) {
      const name = buf.toString('latin1', o, o + 16).trim().replace(/\/$/, ''), size = parseInt(buf.toString('latin1', o + 48, o + 58), 10);
      const data = buf.subarray(o + 60, o + 60 + size); o += 60 + size + (size % 2);
      if (!name.startsWith('control.tar')) continue;
      const tar = name.endsWith('.gz') ? zlib.gunzipSync(data) : name.endsWith('.tar') ? data : null;
      if (!tar) throw new Error('control.tar compressé non pris en charge : ' + name);
      for (let p = 0; p + 512 <= tar.length;) {
        const fn = tar.toString('latin1', p, p + 100).replace(/\0.*$/s, ''), sz = parseInt(tar.toString('latin1', p + 124, p + 136).replace(/\0.*$/s, '').trim() || '0', 8);
        if (!fn) break;
        if (fn.replace(/^\.\//, '') === 'control') return tar.toString('utf8', p + 512, p + 512 + sz);
        p += 512 + Math.ceil(sz / 512) * 512;
      }
    }
    throw new Error('control introuvable');
  }
  const fields = txt => { const f = new Map(); let k = null; for (const l of txt.split('\n')) { if (/^\s/.test(l) && k) f.set(k, f.get(k) + '\n' + l); else { const m = l.match(/^([\w-]+):\s?(.*)$/); if (m) { k = m[1]; f.set(k, m[2]); } } } return f; };
  const vcmp = (a, b) => { const pa = String(a).split(/[.\-+~]/), pb = String(b).split(/[.\-+~]/); for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const x = pa[i] || '0', y = pb[i] || '0'; const nx = +x, ny = +y; if (!isNaN(nx) && !isNaN(ny)) { if (nx !== ny) return nx - ny; } else if (x !== y) return x < y ? -1 : 1; } return 0; };

  function build() {
    const latest = new Map();
    for (const fn of fs.readdirSync(DEBS).filter(f => f.endsWith('.deb'))) {
      try {
        const buf = fs.readFileSync(path.join(DEBS, fn)), c = fields(control(buf));
        const pkg = c.get('Package'); if (!pkg) continue;
        const cur = latest.get(pkg);
        if (!cur || vcmp(c.get('Version'), cur.c.get('Version')) > 0) latest.set(pkg, { fn, c, buf });
      } catch (e) { console.error('repo', fn, e.message); }
    }
    let out = ''; const files = {};
    for (const { fn, c, buf } of [...latest.values()].sort((a, b) => a.c.get('Package').localeCompare(b.c.get('Package')))) {
      c.set('Filename', 'debs/' + fn); c.set('Size', String(buf.length));
      c.set('MD5sum', crypto.createHash('md5').update(buf).digest('hex'));
      c.set('SHA1', crypto.createHash('sha1').update(buf).digest('hex'));
      c.set('SHA256', crypto.createHash('sha256').update(buf).digest('hex'));
      if (!c.has('Depiction')) c.set('Depiction', `${PUBLIC_URL}${BASE}/`);
      if (!c.has('Icon')) c.set('Icon', `${PUBLIC_URL}${BASE}/CydiaIcon.png`);
      for (const [k, v] of c) out += `${k}: ${v}\n`;
      out += '\n'; files[fn] = true;
    }
    const P = Buffer.from(out), gz = zlib.gzipSync(P, { level: 9 });
    let bz2 = null; try { bz2 = execFileSync('bzip2', ['-9', '-c'], { input: P }); } catch { }
    const sums = (algo, label) => `${label}:\n` + [['Packages', P], ['Packages.gz', gz], ...(bz2 ? [['Packages.bz2', bz2]] : [])].map(([n, b]) => ` ${crypto.createHash(algo).update(b).digest('hex')} ${String(b.length).padStart(8)} ${n}`).join('\n') + '\n';
    const rel = `Origin: Brigitte\nLabel: Brigitte\nSuite: stable\nVersion: 1.0\nCodename: ios\nArchitectures: iphoneos-arm\nComponents: main\nDescription: Brigitte — bridges for iOS 6 apps (leo vza)\nDate: ${new Date().toUTCString()}\n` + sums('md5', 'MD5Sum') + sums('sha256', 'SHA256');
    idx = { files, Packages: P, gz, bz2, Release: Buffer.from(rel) };
    console.log(`repo : ${latest.size} paquet(s)`);
  }
  build();
  let t = null; try { fs.watch(DEBS, () => { clearTimeout(t); t = setTimeout(build, 1500); }); } catch { }

  // réponse aux chemins du dépôt ; renvoie true si la requête a été servie
  return function serve(p, res) {
    const plain = (b, type) => { res.writeHead(200, { 'Content-Type': type, 'Content-Length': b.length, 'Cache-Control': 'no-cache' }); res.end(b); return true; };
    if (p === '/Release') return plain(idx.Release, 'text/plain; charset=utf-8');
    if (p === '/Packages') return plain(idx.Packages, 'text/plain; charset=utf-8');
    if (p === '/Packages.gz') return plain(idx.gz, 'application/gzip');
    if (p === '/Packages.bz2') { if (!idx.bz2) { res.writeHead(404); res.end(); return true; } return plain(idx.bz2, 'application/x-bzip2'); }
    if (p === '/CydiaIcon.png' && LOGO_PNG) { res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' }); res.end(LOGO_PNG); return true; }
    const m = p.match(/^\/debs\/([A-Za-z0-9._+~-]+\.deb)$/);
    if (m && idx.files[m[1]]) {
      const f = path.join(DEBS, m[1]), st = fs.statSync(f);
      res.writeHead(200, { 'Content-Type': 'application/vnd.debian.binary-package', 'Content-Length': st.size, 'Cache-Control': 'no-cache' });
      fs.createReadStream(f).pipe(res); return true;
    }
    return false;
  };
};
