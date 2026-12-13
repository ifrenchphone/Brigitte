import 'dotenv/config';
import path from 'node:path';
import fs from 'node:fs';

const bool = (v, def) => (v === undefined ? def : /^(1|true|yes|on)$/i.test(String(v)));
const int = (v, def) => (v === undefined || v === '' ? def : parseInt(v, 10));

const dataDir = path.resolve(process.env.DATA_DIR || './data');
fs.mkdirSync(dataDir, { recursive: true });

export const cfg = {
  port: int(process.env.PORT, 8080),
  host: process.env.HOST || '127.0.0.1',
  // Toujours un schéma : sans « http:// », les URLs d'avatars proxifiées
  // (PUBLIC_URL/media/…) ne sont pas absolues et l'iPhone ne les charge pas.
  publicUrl: (() => {
    let u = (process.env.PUBLIC_URL || 'http://localhost:8080').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(u)) u = 'http://' + u;
    return u;
  })(),

  dataDir,
  dbPath: path.join(dataDir, 'xbridge.db'),
  profileDir: path.join(dataDir, 'chromium-profile'),

  screenName: (process.env.X_SCREEN_NAME || '').replace(/^@/, ''),
  authToken: process.env.X_AUTH_TOKEN || '',
  ct0: process.env.X_CT0 || '',

  headless: bool(process.env.HEADLESS, true),
  // Permet d'utiliser un Chromium/Chrome déjà installé (utile sur Apple
  // Silicon ou sur un VPS où l'on ne veut pas du binaire Playwright).
  chromiumPath: process.env.CHROMIUM_PATH || undefined,
  pollIntervalMs: int(process.env.POLL_INTERVAL_MS, 90_000),
  // Durée pendant laquelle une recherche de tweets est servie depuis le cache
  // avant d'être relancée sur X.
  searchTtlMs: int(process.env.SEARCH_TTL_MS, 120_000),
  retention: int(process.env.RETENTION, 1500),

  mediaProxy: bool(process.env.MEDIA_PROXY, true),
  allowWrites: bool(process.env.ALLOW_WRITES, true),
  // Par défaut on accepte tout token bien formé (xb_…) ; STRICT_AUTH=true exige
  // qu'il soit présent en base (révocation stricte, mais casse au moindre
  // renouvellement de clé côté app).
  strictAuth: bool(process.env.STRICT_AUTH, false),
  // Lecture ouverte : sert les GET sans exiger de token. Pratique pour un
  // bridge perso mono-compte quand l'app ne signe pas ses requêtes. Le compte
  // devient lisible par quiconque atteint le bridge — OPEN_READ=false pour
  // exiger le mot de passe partout.
  openRead: bool(process.env.OPEN_READ, true),
  logLevel: process.env.LOG_LEVEL || 'info',
};

fs.mkdirSync(cfg.profileDir, { recursive: true });
