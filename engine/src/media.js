import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { cfg } from './config.js';
import { logger } from './log.js';

const log = logger('media');
export const mediaRouter = express.Router();

const CACHE = path.join(cfg.dataDir, 'media-cache');
fs.mkdirSync(CACHE, { recursive: true });

// On proxifie tout le CDN Twitter/X. La liste figée d'avant ratait les
// avatars servis par l'ancien CDN (a0..a3.twimg.com, si0.twimg.com…), que
// les vieux clients — dont Twitter 5.0.3 — utilisent encore. Règle : tout
// hôte se terminant par .twimg.com (ou twimg.com), et le domaine média de X.
function hostAllowed(hostname) {
  const h = hostname.toLowerCase();
  return h === 'twimg.com' || h.endsWith('.twimg.com')
    || h === 'twdn.net' || h.endsWith('.twdn.net');
}

// PNG 1x1 transparent — sert de fond de profil et de repli.
const BLANK = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

mediaRouter.get('/static/bg.png', (req, res) => {
  res.set('Content-Type', 'image/png').set('Cache-Control', 'public, max-age=31536000').send(BLANK);
});

const SIZE_VARIANT = /^(thumb|small|medium|large|orig|\d+x\d+)$/;

// Formats qu'iOS 6 sait décoder. WebP/AVIF n'existent pas sur iOS 6 : on
// demande toujours du JPEG/PNG à pbs pour ne jamais recevoir un format illisible.
const DECODABLE = /^image\/(jpeg|png|gif)\b/i;

/**
 * Applique une variante de taille demandée par l'app à la vraie URL twimg.
 * Twitter 5.0.3 colle « :thumb », « :small » ou « :large » à l'URL de la
 * photo ; pbs.twimg.com moderne ignore ce suffixe et attend ?name=.
 */
function applySizeVariant(rawUrl, sizeVariant) {
  const u = new URL(rawUrl);
  if (/(^|\.)pbs\.twimg\.com$/.test(u.hostname) && /^\/(media|ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb)\//.test(u.pathname)) {
    const ext = path.extname(u.pathname).slice(1).toLowerCase();
    if (sizeVariant && !u.searchParams.has('name')) {
      u.searchParams.set('name', sizeVariant === 'orig' ? 'orig' : sizeVariant);
    }
    // Sans format explicite, pbs peut répondre en WebP selon l'en-tête Accept.
    if (!u.searchParams.has('format')) u.searchParams.set('format', ext === 'png' ? 'png' : 'jpg');
    return u.toString();
  }
  return sizeVariant ? `${rawUrl}:${sizeVariant}` : rawUrl;
}

// Une seule requête amont par image, même si l'app la demande plusieurs fois
// en parallèle (timeline + détail ouverts en même temps).
const inflight = new Map();

async function fetchToCache(url, file, meta) {
  if (inflight.has(url)) return inflight.get(url);
  const job = (async () => {
    const r = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0',
        Referer: 'https://x.com/',
        Accept: 'image/jpeg,image/png,image/gif;q=0.9,*/*;q=0.5',
      },
      signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const buf = Buffer.from(await r.arrayBuffer());
    const type = r.headers.get('content-type') || 'image/jpeg';
    if (!DECODABLE.test(type)) log.warn(`format non décodable par iOS 6 (${type}) : ${url}`);
    fs.writeFileSync(file, buf);
    fs.writeFileSync(meta, type);
    return { buf, type };
  })();
  inflight.set(url, job);
  try { return await job; } finally { inflight.delete(url); }
}

async function serveRemote(url, res) {
  const key = crypto.createHash('sha1').update(url).digest('hex');
  const file = path.join(CACHE, key);
  const meta = `${file}.type`;

  if (fs.existsSync(file)) {
    res.set('Content-Type', fs.existsSync(meta) ? fs.readFileSync(meta, 'utf8') : 'image/jpeg');
    res.set('Cache-Control', 'public, max-age=604800');
    // Rafraîchit la date d'accès : la purge du cache retire les moins utilisés.
    const now = new Date();
    fs.utimes(file, now, now, () => {});
    return fs.createReadStream(file).pipe(res);
  }

  try {
    const { buf, type } = await fetchToCache(url, file, meta);
    res.set('Content-Type', type).set('Cache-Control', 'public, max-age=604800').send(buf);
  } catch (e) {
    log.warn('échec proxy media:', e.message, url);
    res.status(502).type('image/png').send(BLANK);
  }
}

/**
 * Vidéos (video.twimg.com) : relais en flux, sans cache disque. Le lecteur
 * d'iOS lit par plages d'octets et refuse un MP4 servi sans Range : on
 * transmet Range à X et on renvoie tel quel son 206 / Content-Range.
 */
async function streamVideo(url, req, res) {
  try {
    const headers = { 'User-Agent': 'Mozilla/5.0', Referer: 'https://x.com/' };
    if (req.headers.range) headers.Range = req.headers.range;
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    const r = await fetch(url, { headers, signal: ac.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    res.status(r.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'last-modified', 'etag']) {
      const v = r.headers.get(h);
      if (v) res.set(h, v);
    }
    res.set('Accept-Ranges', 'bytes').set('Cache-Control', 'public, max-age=86400');
    if (req.method === 'HEAD') return res.end();
    for await (const chunk of r.body) {
      if (!res.write(chunk)) await new Promise((ok) => res.once('drain', ok));
    }
    res.end();
  } catch (e) {
    if (e.name === 'AbortError') return;
    log.warn('échec proxy vidéo:', e.message, url);
    if (!res.headersSent) res.status(502).end();
    else res.destroy();
  }
}

/**
 * Proxy d'images, forme lisible : /m/<hôte>/<chemin>[:taille]
 *
 * L'URL garde le nom de fichier d'origine, ce qui laisse l'app faire ses
 * propres substitutions comme à l'époque :
 *  - avatars : « _normal. » remplacé par « _bigger. » ou « _reasonably_small. »
 *  - photos  : « :thumb », « :small » ou « :large » ajouté à la fin
 *  - bannières : segment « /mobile_retina », « /web »… ajouté au chemin
 */
mediaRouter.get('/m/:host/*', async (req, res) => {
  let url;
  try {
    const host = req.params.host;
    if (!hostAllowed(host)) throw new Error(`hôte non autorisé: ${host}`);
    if (host === 'video.twimg.com') {
      if (!/^[\w./-]+\.mp4$/.test(req.params[0] || '')) throw new Error('vidéo invalide');
      return streamVideo(`https://video.twimg.com/${req.params[0]}`, req, res);
    }
    let rest = req.params[0] || '';
    let sizeVariant = '';
    const colon = rest.lastIndexOf(':');
    if (colon !== -1 && SIZE_VARIANT.test(rest.slice(colon + 1))) {
      sizeVariant = rest.slice(colon + 1);
      rest = rest.slice(0, colon);
    }
    const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    url = applySizeVariant(`https://${host}/${rest}${qs}`, sizeVariant);
  } catch (e) {
    log.warn('URL invalide:', e.message);
    return res.status(400).type('image/png').send(BLANK);
  }
  return serveRemote(url, res);
});

/**
 * Ancienne forme : /media/<url en base64url>[:taille][/variante-bannière].
 * Gardée pour les clients et caches qui ont encore ces URLs.
 */
mediaRouter.get(['/media/:enc', '/media/:enc/:banner'], async (req, res) => {
  let url;
  try {
    let enc = req.params.enc;
    let sizeVariant = '';
    const colon = enc.indexOf(':');
    if (colon !== -1) { sizeVariant = enc.slice(colon + 1); enc = enc.slice(0, colon); }
    const bannerVariant = req.params.banner || '';

    url = Buffer.from(enc, 'base64url').toString('utf8');
    const u = new URL(url);
    if (!hostAllowed(u.hostname)) throw new Error(`hôte non autorisé: ${u.hostname}`);

    // Bannière de profil : la variante est un segment de chemin (mobile,
    // mobile_retina, web, web_retina, ipad, 1500x500…).
    if (bannerVariant && /^[\w]+(_retina)?$|^\d+x\d+$/.test(bannerVariant)) {
      url = `${url.replace(/\/$/, '')}/${bannerVariant}`;
    } else {
      url = applySizeVariant(url, SIZE_VARIANT.test(sizeVariant) ? sizeVariant : '');
    }
  } catch (e) {
    log.warn('URL invalide:', e.message);
    return res.status(400).type('image/png').send(BLANK);
  }
  return serveRemote(url, res);
});

/** Purge du cache disque au-delà de `maxMb`, en retirant les moins utilisés. */
export function pruneMediaCache(maxMb = 512) {
  const files = fs.readdirSync(CACHE)
    .filter((f) => !f.endsWith('.type'))
    .map((f) => { const p = path.join(CACHE, f); const s = fs.statSync(p); return { p, s }; })
    .sort((a, b) => a.s.mtimeMs - b.s.mtimeMs);
  let total = files.reduce((n, f) => n + f.s.size, 0);
  const limit = maxMb * 1024 * 1024;
  while (total > limit && files.length) {
    const f = files.shift();
    total -= f.s.size;
    try { fs.unlinkSync(f.p); fs.unlinkSync(`${f.p}.type`); } catch { /* ignore */ }
  }
}
