'use strict';
// Brigitte — Facebook 11.0 sur une installation Docker : l'utilisateur dépose SA propre IPA Facebook 11.0 déchiffrée,
// Brigitte en extrait GraphQLQueries.data et reconstruit la table query_id -> nom de requête (comme tools/extract_ids.py).
// Ces fichiers appartiennent à Meta : ils restent sur la machine de l'utilisateur, jamais publiés. — leo vza, 13 déc. 2026
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

// lecteur zip minimal (répertoire central) : renvoie les entrées voulues, décompressées
function unzipEntries(buf, want) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 70000); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('ce fichier n\'est pas une IPA (zip) valide');
  const n = buf.readUInt16LE(eocd + 10); let off = buf.readUInt32LE(eocd + 16); const out = {};
  for (let k = 0; k < n; k++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('IPA abîmée');
    const method = buf.readUInt16LE(off + 10), csize = buf.readUInt32LE(off + 20), nlen = buf.readUInt16LE(off + 28), elen = buf.readUInt16LE(off + 30), clen = buf.readUInt16LE(off + 32), lho = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nlen);
    const key = want(name);
    if (key) {
      const lnlen = buf.readUInt16LE(lho + 26), lelen = buf.readUInt16LE(lho + 28), start = lho + 30 + lnlen + lelen, data = buf.subarray(start, start + csize);
      out[key] = method === 0 ? Buffer.from(data) : method === 8 ? zlib.inflateRawSync(data) : null;
      if (!out[key]) throw new Error('compression non gérée dans l\'IPA');
    }
    off += 46 + nlen + elen + clen;
  }
  return out;
}
// équivalent de `strings -a` : suites de caractères imprimables (>= 4)
function strings(buf) { const out = []; let s = ''; for (let i = 0; i < buf.length; i++) { const c = buf[i]; if (c >= 0x20 && c < 0x7f) s += String.fromCharCode(c); else { if (s.length >= 4) out.push(s); s = ''; } } if (s.length >= 4) out.push(s); return out; }
function cryptid(bin) { // LC_ENCRYPTION_INFO (0x21) : 1 = chiffré (IPA de l'App Store)
  try { const ncmds = bin.readUInt32LE(16); let o = 28; for (let i = 0; i < ncmds; i++) { const cmd = bin.readUInt32LE(o), size = bin.readUInt32LE(o + 4); if (cmd === 0x21 || cmd === 0x2c) return bin.readUInt32LE(o + 16); o += size; } } catch { }
  return 0;
}

function install(ipaBuf, outDir) {
  const got = unzipEntries(ipaBuf, n => /^Payload\/[^/]+\.app\/GraphQLQueries\.data$/.test(n) ? 'data' : /^Payload\/Facebook\.app\/Facebook$/.test(n) ? 'bin' : /^Payload\/[^/]+\.app\/Info\.plist$/.test(n) ? 'info' : null);
  if (!got.data || !got.bin) throw new Error('ce n\'est pas l\'IPA de Facebook pour iOS (Facebook.app/GraphQLQueries.data introuvable)');
  let bin = got.bin;
  if (bin.readUInt32BE(0) === 0xcafebabe) { // binaire « fat » : première tranche armv7
    const narch = bin.readUInt32BE(4); for (let i = 0; i < narch; i++) { const o = 8 + i * 20, off = bin.readUInt32BE(o + 8), size = bin.readUInt32BE(o + 12); bin = got.bin.subarray(off, off + size); break; }
  }
  if (cryptid(bin) === 1) throw new Error('IPA chiffrée (téléchargée depuis l\'App Store) : il faut une IPA déchiffrée, par exemple avec Clutch sur ton iPhone jailbreaké');
  const text = got.data.toString('utf8'), names = new Set([...text.matchAll(/(?:Query|Mutation) (\w+)/g)].map(m => m[1]));
  const lines = strings(bin), ids = {};
  for (let i = 0; i < lines.length - 1; i++) if (/^\d{15,18}$/.test(lines[i]) && names.has(lines[i + 1])) ids[lines[i]] = lines[i + 1];
  if (Object.keys(ids).length < 50) throw new Error('version de Facebook non reconnue (il faut Facebook 11.0)');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'GraphQLQueries.data'), got.data);
  fs.writeFileSync(path.join(outDir, 'queryids.json'), JSON.stringify(ids));
  const ver = got.info ? (/CFBundleShortVersionString<\/key>\s*<string>([^<]+)/.exec(got.info.toString('utf8')) || [])[1] : null;
  return { queries: names.size, ids: Object.keys(ids).length, version: ver || '?' };
}
const ready = outDir => fs.existsSync(path.join(outDir, 'GraphQLQueries.data')) && fs.existsSync(path.join(outDir, 'queryids.json'));

module.exports = { install, ready, unzipEntries };
