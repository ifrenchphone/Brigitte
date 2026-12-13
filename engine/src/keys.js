import crypto from 'node:crypto';
import { db } from './db.js';

/**
 * Clés API XBridge.
 *
 * La clé générée ici est ce que tu colles dans le champ « api » du tweak,
 * côté iPhone. Elle sert aussi de mot de passe xAuth : l'app Twitter iOS 6
 * peut se connecter avec (login = ton @, mot de passe = la clé).
 *
 * Format : xb_<32 hex>  — assez court pour être tapé au doigt sur un iPhone 5.
 */

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // sans i/l/o/0/1

export function generateKey(label = null) {
  let body = '';
  const bytes = crypto.randomBytes(24);
  for (const b of bytes) body += ALPHABET[b % ALPHABET.length];
  const key = `xb_${body}`;
  db.prepare('INSERT INTO api_keys (key, label, created_at) VALUES (?, ?, ?)')
    .run(key, label, Date.now());
  return key;
}

/**
 * Enregistre un mot de passe CHOISI (ce que tu tapes dans le champ « mot de
 * passe » de l'app). Contrairement à generateKey, la valeur est libre — pas
 * de préfixe xb_ imposé. Elle est stockée telle quelle et validée à la
 * connexion via checkKey (recherche en base). Réactive la clé si elle existe.
 */
export function setCustomKey(value, label = 'mot de passe') {
  const v = String(value || '').trim();
  if (v.length < 4) throw new Error('mot de passe trop court (4 caractères minimum)');
  db.prepare(
    'INSERT INTO api_keys (key, label, created_at) VALUES (?, ?, ?) '
    + 'ON CONFLICT(key) DO UPDATE SET revoked = 0, label = excluded.label'
  ).run(v, label, Date.now());
  return v;
}

export function listKeys() {
  return db.prepare('SELECT key, label, created_at, last_seen, revoked FROM api_keys ORDER BY created_at').all();
}

export function revokeKey(key) {
  return db.prepare('UPDATE api_keys SET revoked = 1 WHERE key = ?').run(key).changes > 0;
}

export function deleteKey(key) {
  return db.prepare('DELETE FROM api_keys WHERE key = ?').run(key).changes > 0;
}

const isValidStmt = () => db.prepare('SELECT key FROM api_keys WHERE key = ? AND revoked = 0');

export function checkKey(key) {
  if (!key) return false;
  const row = isValidStmt().get(key);
  if (!row) return false;
  db.prepare('UPDATE api_keys SET last_seen = ? WHERE key = ?').run(Date.now(), key);
  return true;
}

/**
 * Vrai dès qu'une clé a été créée un jour — révoquée comprise. Sinon révoquer
 * la dernière clé rouvrirait le bridge en accès libre.
 */
export function hasAnyKey() {
  return db.prepare('SELECT COUNT(*) c FROM api_keys').get().c > 0;
}

/**
 * Extrait la clé d'une requête. On accepte tout ce que le tweak peut
 * raisonnablement envoyer, pour ne pas dépendre d'une seule convention :
 *   - en-tête X-XBridge-Key / X-Api-Key
 *   - Authorization: Bearer <clé>
 *   - Authorization: OAuth ... oauth_token="<clé>" ...   (cas de l'app iOS 6)
 *   - paramètre ?key= / ?api= / ?xbridge_key=
 *   - corps de formulaire x_auth_password / password
 */
export function extractKey(req) {
  const h = req.headers || {};
  const direct = h['x-xbridge-key'] || h['x-api-key'];
  if (direct) return String(direct).trim();

  const auth = h.authorization || '';
  const bearer = /^Bearer\s+(\S+)$/i.exec(auth);
  if (bearer) return bearer[1];

  // oauth_token du header OAuth de l'app. On l'extrait TEL QUEL (plus de
  // filtre xb_) pour accepter aussi un mot de passe choisi ; auth() le valide
  // ensuite via la base (checkKey) ou le format xb_.
  const oauthTok = /\boauth_token="?([^",\s]+)"?/i.exec(auth);
  if (oauthTok && oauthTok[1]) {
    try { return decodeURIComponent(oauthTok[1]); } catch { return oauthTok[1]; }
  }

  const q = req.query || {};
  for (const k of ['key', 'api', 'api_key', 'xbridge_key', 'oauth_token']) {
    if (q[k]) return String(q[k]);
  }

  const b = req.body || {};
  for (const k of ['x_auth_password', 'password', 'key', 'api']) {
    if (b[k]) return String(b[k]);
  }
  return null;
}
