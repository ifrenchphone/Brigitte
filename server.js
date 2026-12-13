'use strict';
// Brigitte — panel des bridges iOS 6 (iwayback.shop/brigitte)
// Node >= 22.5, aucune dépendance : node:http + node:sqlite + node:crypto.
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const i18n = require('./i18n');

const PORT = +process.env.PORT || 9300;
const BASE = '/brigitte';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
// Installation Docker (BRIGITTE_SELFHOST=1) : un serveur par personne, sans quota ni liste d'attente ; compte admin créé
// au premier lancement ; clé et adresse publique trouvées toutes seules ; mises à jour signées depuis iwayback.shop.
const SELFHOST = process.env.BRIGITTE_SELFHOST === '1';
fs.mkdirSync(DATA_DIR, { recursive: true });
const lanIp = () => { for (const l of Object.values(require('node:os').networkInterfaces())) for (const a of l || []) if (a.family === 'IPv4' && !a.internal) return a.address; return '127.0.0.1'; };
let PUBLIC_URL = (process.env.PUBLIC_URL || (SELFHOST ? (process.env.BRIGITTE_HOST ? `http://${process.env.BRIGITTE_HOST}:${process.env.BRIGITTE_PORT || PORT}` : '') : 'http://iwayback.shop')).replace(/\/+$/, '');
const KEY = process.env.BRIGITTE_KEY ? Buffer.from(process.env.BRIGITTE_KEY, 'hex') : SELFHOST ? (() => { // 32 octets, chiffre les sessions
  const f = path.join(DATA_DIR, 'brigitte.key'); if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  return Buffer.from(fs.readFileSync(f, 'utf8').trim(), 'hex'); })() : null;
const SECURE_COOKIE = process.env.SECURE_COOKIE ? process.env.SECURE_COOKIE !== '0' : !SELFHOST;
const UPD = require('./update')({ dir: __dirname, DATA_DIR, log: m => console.log(m) });
const FBQ_DIR = process.env.FB_QUERIES_DIR || (SELFHOST ? path.join(DATA_DIR, 'facebook') : '');
const db = new DatabaseSync(path.join(DATA_DIR, 'brigitte.db'));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, username TEXT UNIQUE COLLATE NOCASE NOT NULL, email TEXT, pw TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user', plan TEXT NOT NULL DEFAULT 'beta', beta_code TEXT, created INTEGER NOT NULL, last_login INTEGER);
CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, csrf TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS beta_codes(code TEXT PRIMARY KEY, note TEXT, max_uses INTEGER NOT NULL DEFAULT 1, uses INTEGER NOT NULL DEFAULT 0, disabled INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS bridges(id INTEGER PRIMARY KEY, client_id TEXT UNIQUE NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  app TEXT NOT NULL, token TEXT NOT NULL, account TEXT, secret BLOB, connected INTEGER, created INTEGER NOT NULL, UNIQUE(user_id, app));
CREATE TABLE IF NOT EXISTS devices(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT, created INTEGER NOT NULL, last_seen INTEGER);
CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT);`);

const now = () => Date.now();
const setting = (k, d) => { const r = db.prepare('SELECT v FROM settings WHERE k=?').get(k); return r ? r.v : d; };
const setSetting = (k, v) => db.prepare('INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, String(v));

// ---------- catalogue des apps bridgeables ----------
// ver = dernière version installable sur iOS 6 trouvée dans les archives (iOS Obscura / archive.org) ; bundle = identifiant réel (sensible à la casse)
const CATS = ['social', 'chat', 'media', 'places'];
const APPS = {
  twitter:    { name: 'Twitter',     cat: 'social', ver: '5.0.3',   bundle: 'com.atebits.Tweetie2',     ready: true,  account: 'X (Twitter)',
                hosts: ['api.twitter.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com', 'search.twitter.com', 'userstream.twitter.com', 'upload.twitter.com', 'api.x.com', 'x.com'] },
  instagram:  { name: 'Instagram',   cat: 'social', ver: '6.5.1',   bundle: 'com.burbn.instagram',      ready: false, account: 'Instagram' },
  facebook:   { name: 'Facebook',    cat: 'social', ver: '11.0',    bundle: 'com.facebook.Facebook',    ready: true,  account: 'Facebook',
                hosts: ['graph.facebook.com', 'b-graph.facebook.com', 'api.facebook.com', 'b-api.facebook.com', 'api-read.facebook.com', 'm.facebook.com', 'www.facebook.com', 'facebook.com',
                  'h.facebook.com', 'web.facebook.com', 'touch.facebook.com', 'mbasic.facebook.com', 'upload.facebook.com', 'graph-video.facebook.com', 'graph.beta.facebook.com', 'developers.facebook.com'] },
  snapchat:   { name: 'Snapchat',    cat: 'social', ver: '9.1.3',   bundle: 'com.toyopagroup.picaboo',  ready: false, account: 'Snapchat' },
  whatsapp:   { name: 'WhatsApp',    cat: 'chat',   ver: null,      bundle: 'net.whatsapp.WhatsApp',    ready: false, account: 'WhatsApp' },
  messenger:  { name: 'Messenger',   cat: 'chat',   ver: '2.7.2',   bundle: 'com.facebook.Messenger',   ready: true,  account: 'Facebook',
                hosts: null }, // hôtes : ceux de Facebook (rempli juste après)
  viber:      { name: 'Viber',       cat: 'chat',   ver: '4.2.1',   bundle: 'com.viber',                ready: false, account: 'Viber' },
  youtube:    { name: 'YouTube',     cat: 'media',  ver: '10.16',   bundle: 'com.google.ios.youtube',   ready: false, account: 'Google' },
  shazam:     { name: 'Shazam',      cat: 'media',  ver: '7.9.1',   bundle: 'com.shazam.Shazam',        ready: false, account: 'Shazam' },
  aroundme:   { name: 'AroundMe',    cat: 'places', ver: '8.2.2',   bundle: 'com.tweakersoft.AroundMe', ready: false, account: null },
  foursquare: { name: 'Foursquare',  cat: 'places', ver: '6.4.3',   bundle: 'com.naveenium.foursquare', ready: false, account: 'Foursquare' },
};
APPS.messenger.hosts = APPS.facebook.hosts; // Messenger 2.7.2 parle aux mêmes API (graph, api, b-api…)
const FBA = app => app === 'facebook' || app === 'messenger'; // bridges à cookies facebook.com

const BY_BUNDLE = new Map(Object.entries(APPS).map(([k, a]) => [a.bundle.toLowerCase(), k]));

// ---------- utilitaires ----------
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const ALPH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const rid = n => { const b = crypto.randomBytes(n); let s = ''; for (const x of b) s += ALPH[x % 32]; return s; };
const tok = () => crypto.randomBytes(24).toString('base64url');
const LOC = { fr: 'fr-FR', en: 'en-GB' };
const fmtDate = (t, l = 'fr') => t ? new Date(t).toLocaleDateString(LOC[l] || 'en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Europe/Paris' }) : '—';
const fmtDT = (t, l = 'fr') => t ? new Date(t).toLocaleString(LOC[l] || 'en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' }) : '—';

function hashPw(pw) { const salt = crypto.randomBytes(16); const h = crypto.scryptSync(pw, salt, 64); return `s1$${salt.toString('hex')}$${h.toString('hex')}`; }
function checkPw(pw, stored) {
  const [v, s, h] = String(stored).split('$'); if (v !== 's1') return false;
  const got = crypto.scryptSync(pw, Buffer.from(s, 'hex'), 64); const want = Buffer.from(h, 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
const DUMMY = hashPw(crypto.randomBytes(8).toString('hex'));

function seal(obj) {
  if (!KEY) throw new Error('BRIGITTE_KEY manquante');
  const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}
function unseal(buf) {
  const b = Buffer.from(buf); const d = crypto.createDecipheriv('aes-256-gcm', KEY, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'));
}

// anti-bruteforce simple par IP
const hits = new Map();
function limited(ip, key, max = 10, win = 10 * 60e3) {
  const k = key + '|' + ip, t = now(); const a = (hits.get(k) || []).filter(x => t - x < win); a.push(t); hits.set(k, a); return a.length > max;
}
setInterval(() => { const t = now(); for (const [k, a] of hits) if (!a.some(x => t - x < 3600e3)) hits.delete(k); db.prepare('DELETE FROM sessions WHERE expires<?').run(t); }, 600e3).unref();

// ---------- moteurs (un XBridge par bridge connecté) ----------
if (SELFHOST && !PUBLIC_URL) PUBLIC_URL = setting('public_url', `http://${lanIp()}:${process.env.BRIGITTE_PORT || PORT}`);
const ENG = require('./engine')({ db, unseal, KEY, DATA_DIR, PUBLIC_URL: () => PUBLIC_URL, FBQ_DIR, BASE, vip: cid => { const r = db.prepare('SELECT u.role FROM bridges b JOIN users u ON u.id=b.user_id WHERE b.client_id=?').get(cid); return !!r && r.role === 'admin'; } });
const REPO = require('./repo')({ PUBLIC_URL, BASE });
const LOGS = require('./logs')({ DATA_DIR });

// ---------- icônes ----------
// icônes d'origine extraites des IPA iOS 6 (PNG CgBI reconvertis), servies par /brigitte/app/<app>.png
const ICONS = Object.fromEntries(Object.keys(APPS).map(k => { try { return [k, fs.readFileSync(path.join(__dirname, 'icons', k + '.png'))]; } catch { return [k, null]; } }));
function appIcon(app, size = 44) {
  return `<img class="aico" src="${BASE}/app/${app}.png" width="${size}" height="${size}" alt="">`;
}
const LOGO = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 57 57"><defs><linearGradient id="b" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f08ab8"/><stop offset="1" stop-color="#b8326f"/></linearGradient><linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".65"/><stop offset="1" stop-color="#fff" stop-opacity=".08"/></linearGradient></defs><rect width="57" height="57" rx="12.5" fill="url(#b)"/><path d="M8 40c6-15 35-15 41 0" fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round"/><path d="M8 40h41M17 33v7M28.5 30v10M40 33v7" stroke="#fff" stroke-width="3" stroke-linecap="round"/><path d="M0 12.5A12.5 12.5 0 0 1 12.5 0h32A12.5 12.5 0 0 1 57 12.5V24c-9 4-19 5.5-28.5 5.5S9 28 0 24z" fill="url(#s)"/></svg>`;

// ---------- design : iOS 6 / skeuomorphique, même famille que /repo ----------
const CSS = `
*{box-sizing:border-box}html{color-scheme:light}
body{margin:0;min-height:100vh;display:flex;flex-direction:column;color:#222;font:14px/1.45 "Helvetica Neue",Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased;
background:#c5ccd4 repeating-linear-gradient(90deg,#c5ccd4 0,#c5ccd4 5px,#cbd2d8 5px,#cbd2d8 7px)}
a{color:#2a5db0;text-decoration:none}a:hover{text-decoration:underline}
header{background:linear-gradient(#6a6a6a 0,#464646 48%,#2b2b2b 52%,#1b1b1b 100%);border-bottom:1px solid #000;box-shadow:0 1px 3px rgba(0,0,0,.45),inset 0 1px 0 rgba(255,255,255,.28)}
.bar{max-width:960px;margin:0 auto;padding:0 12px;display:flex;align-items:stretch;min-height:42px;flex-wrap:wrap}
.brand{display:flex;align-items:center;gap:8px;padding-right:14px;color:#fff;font-weight:700;font-size:15px;text-shadow:0 -1px 0 #000}.brand:hover{text-decoration:none}
.brand svg{width:26px;height:26px;filter:drop-shadow(0 1px 1px rgba(0,0,0,.6))}.brand small{font-weight:700;font-size:10px;letter-spacing:.08em;text-transform:uppercase;padding:1px 6px;border-radius:9px;color:#fff;background:linear-gradient(#f08ab8,#b8326f);border:1px solid #6d1a40;box-shadow:inset 0 1px 0 rgba(255,255,255,.5)}
nav{display:flex;flex:1;align-items:stretch;flex-wrap:wrap}
nav>a,nav>form,nav>span{display:flex;align-items:center;padding:0 14px;color:#e9e9e9;text-shadow:0 -1px 0 #000;font-size:13px;border-left:1px solid #1a1a1a;box-shadow:inset 1px 0 0 rgba(255,255,255,.12)}
nav>a:hover{background:linear-gradient(rgba(255,255,255,.14),rgba(255,255,255,.02));color:#fff;text-decoration:none}nav>a.on{background:linear-gradient(rgba(0,0,0,.35),rgba(0,0,0,.15));box-shadow:inset 0 2px 4px rgba(0,0,0,.6)}
nav .sp{margin-left:auto}nav>span{color:#b9b9b9}
nav button{background:none;border:0;box-shadow:none;color:#e9e9e9;text-shadow:0 -1px 0 #000;padding:0;font-weight:400;font-size:13px;cursor:pointer}nav button:hover{color:#fff;filter:none}
main{width:100%;max-width:960px;margin:0 auto;padding:6px 12px 40px;flex:1}
h1{font-size:26px;line-height:1.15;margin:22px 4px 8px;color:#2d3642;text-shadow:0 1px 0 #fff}
.sh{font-size:15px;font-weight:700;color:#4c566c;text-shadow:0 1px 0 #fff;margin:22px 10px 7px}
.foot-note{font-size:13px;color:#4c566c;text-shadow:0 1px 0 #fff;margin:7px 12px 0;text-align:center}
.lead{margin:0 4px 6px;font-size:15px;color:#3d4757;text-shadow:0 1px 0 rgba(255,255,255,.7)}
/* table groupée iOS 6 */
.gt{background:#fff;border:1px solid #a7aab0;border-radius:10px;overflow:hidden;box-shadow:0 1px 0 rgba(255,255,255,.8),0 1px 2px rgba(0,0,0,.15)}
.cell{display:flex;align-items:center;gap:12px;min-height:46px;padding:8px 12px;border-top:1px solid #d7d7d9;color:#000}.cell:first-child{border-top:0}
a.cell:hover{text-decoration:none;background:linear-gradient(#058cf5,#015fe6);color:#fff}a.cell:hover .v,a.cell:hover small{color:#dbe9ff}
.cell .t{flex:1;min-width:0;font-weight:700;font-size:15px}.cell .t small{display:block;font-weight:400;font-size:12.5px;color:#6b6f78}
.cell .v{color:#385487;font-size:14px;text-align:right;word-break:break-all}
a.cell:after{content:"";flex:none;width:8px;height:8px;border:solid #a2a6ad;border-width:3px 3px 0 0;transform:rotate(45deg);margin:0 3px 0 2px}a.cell:hover:after{border-color:#fff}
.cell.form{display:block;padding:12px}
.aico{flex:none;border-radius:22.5%;box-shadow:0 1px 3px rgba(0,0,0,.5);background:#fff}
/* formulaires */
label{display:block;margin:10px 0 4px;color:#555;font-weight:700;font-size:13px}label:first-child{margin-top:0}
input[type=text],input[type=password],input[type=email],input[type=number],select{width:100%;font:inherit;font-size:15px;color:#222;background:#fff;border:1px solid #9a9ea6;border-radius:6px;padding:8px 10px;box-shadow:inset 0 1px 3px rgba(0,0,0,.22);outline:0}
input:focus,select:focus{border-color:#2f7ee0;box-shadow:inset 0 1px 3px rgba(0,0,0,.22),0 0 0 2px rgba(47,126,224,.3)}
input.code{font-family:ui-monospace,Menlo,monospace;text-transform:uppercase;letter-spacing:.12em;text-align:center;font-size:17px}
.btn,button{display:inline-flex;align-items:center;justify-content:center;gap:6px;font:inherit;padding:7px 16px;border-radius:7px;font-size:14px;font-weight:700;color:#fff;cursor:pointer;text-shadow:0 -1px 0 rgba(0,0,0,.45);
background:linear-gradient(#7db0ec,#2f7ee0 50%,#1963cf 51%,#2c7be0);border:1px solid #0f3f93;box-shadow:inset 0 1px 0 rgba(255,255,255,.55),0 1px 2px rgba(0,0,0,.3)}
.btn:hover,button:hover{filter:brightness(1.06);text-decoration:none}.btn:active,button:active{filter:brightness(.9)}
.btn.sec,button.sec{color:#333;text-shadow:0 1px 0 #fff;background:linear-gradient(#fff,#dcdee2 50%,#c9ccd2 51%,#dadde2);border-color:#8d9199;box-shadow:inset 0 1px 0 #fff,0 1px 2px rgba(0,0,0,.25)}
button.ok,.btn.ok{background:linear-gradient(#a5e089,#4ebb2e 50%,#2f9c14 51%,#44b025);border-color:#1f6e0a}
button.bad{background:linear-gradient(#f3a08f,#d8452c 50%,#bb2d17 51%,#cf3f27);border-color:#7d1c0c}
.btn.sm,button.sm{padding:4px 11px;font-size:13px;border-radius:6px}.btn.wide,button.wide{width:100%;padding:10px;font-size:16px;margin-top:12px}
button[disabled],.btn.off{opacity:.55;cursor:default;filter:grayscale(.6)}
form.inline{display:inline-flex;gap:6px;align-items:center;margin:0}
.flash{padding:10px 14px;border-radius:8px;margin:14px 0 0;border:1px solid #c0392b;color:#a02a1e;background:#fff;font-weight:700;box-shadow:0 1px 0 rgba(255,255,255,.8)}.flash.ok{border-color:#2f8a2f;color:#256f25}
/* pastilles d'état */
.trial{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;margin:14px 0 4px;padding:10px 14px;border-radius:10px;font-size:14px;color:#24496e;background:linear-gradient(#eaf3fd,#d7e8fa);border:1px solid #a9c8ec;box-shadow:inset 0 1px 0 #fff}
.trial .tb{flex:1;min-width:90px;height:8px;border-radius:5px;background:#c4d6ec;overflow:hidden;box-shadow:inset 0 1px 2px rgba(0,0,0,.2)}.trial .tb i{display:block;height:100%;background:linear-gradient(#7db0ec,#1963cf)}
.trial small{color:#5d7896}.trial.soon{color:#7a4a05;background:linear-gradient(#fff4df,#fde3b4);border-color:#e9be6b}.trial.soon .tb i{background:linear-gradient(#ffc766,#d9820b)}
.rst{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px;margin:12px 0}.rst>div{background:#fff;border:1px solid #a7aab0;border-radius:10px;padding:10px 12px;text-align:center;box-shadow:0 1px 2px rgba(0,0,0,.12)}.rst b{display:block;font-size:26px;color:#2d3642}.rst small{color:#6b6f78;font-size:12px}
.rsc{display:flex;gap:4px;align-items:stretch;height:150px}.rsc .col{flex:1;display:flex;flex-direction:column;min-width:0}.rsc .bars{flex:1;display:flex;align-items:flex-end;gap:2px;border-bottom:1px solid #c4c8ce}.rsc i{flex:1;border-radius:3px 3px 0 0;min-height:1px}.rsc small{text-align:center;font-size:11px;color:#6b6f78;margin-top:3px}
.rsc i.a,.lg.a{background:linear-gradient(#7db0ec,#1963cf)}.rsc i.b,.lg.b{background:linear-gradient(#f08ab8,#b8326f)}.lg{display:inline-block;width:10px;height:10px;border-radius:2px;vertical-align:-1px}
.trial.end{color:#7d1d10;background:linear-gradient(#fde9e5,#f8cfc6);border-color:#e59b8c;display:block}
.memhead{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:6px 2px 10px}.memhead .big{font-size:28px;font-weight:700}.memhead .big small{font-size:16px;color:#7b808a;font-weight:600}
.membar{position:relative;height:26px;border-radius:8px;background:linear-gradient(#dfe3e9,#cfd4dc);box-shadow:inset 0 1px 3px rgba(0,0,0,.25);overflow:hidden}
.membar i{position:absolute;top:0;bottom:0;transition:all .6s;box-shadow:inset -1px 0 0 rgba(255,255,255,.6),inset 0 1px 0 rgba(255,255,255,.35)}
.membar .tol{position:absolute;top:0;bottom:0;right:0;background:repeating-linear-gradient(45deg,rgba(217,130,11,.18) 0 6px,rgba(217,130,11,.05) 6px 12px)}
.membar .bud{position:absolute;top:-2px;bottom:-2px;width:2px;background:#c6351c;box-shadow:0 0 2px #fff}
.memleg{position:relative;height:18px;font-size:11.5px;color:#6b6f78;margin:3px 0 14px}.memleg span{position:absolute;white-space:nowrap}.memleg span:nth-child(2){transform:translateX(-100%);padding-right:8px}
.ebar{height:10px;border-radius:5px;background:#dfe3e9;overflow:hidden;box-shadow:inset 0 1px 2px rgba(0,0,0,.2);margin-bottom:2px}.ebar i{display:block;height:100%;transition:width .6s}
.dot{display:inline-block;width:12px;height:12px;border-radius:50%;box-shadow:inset 0 1px 0 rgba(255,255,255,.5)}
.nb{display:inline-block;min-width:18px;padding:0 5px;border-radius:9px;background:linear-gradient(#f3907c,#c6351c);color:#fff;font-size:11px;font-weight:700;line-height:17px;text-align:center;box-shadow:0 1px 1px rgba(0,0,0,.3)}
.chat{display:flex;flex-direction:column;gap:6px;padding:12px;min-height:260px;max-height:60vh;overflow-y:auto;background:linear-gradient(#e4e8ee,#dde2e9);border-radius:8px 8px 0 0}
.chat .m{max-width:78%;padding:7px 11px;border-radius:16px;font-size:14.5px;line-height:1.35;white-space:pre-wrap;word-wrap:break-word;box-shadow:0 1px 1px rgba(0,0,0,.18)}
.chat .m small{display:block;font-size:10.5px;opacity:.65;margin-top:2px}
.chat .them{align-self:flex-start;background:linear-gradient(#fff,#eef0f3);color:#222;border-bottom-left-radius:4px}
.chat .me{align-self:flex-end;background:linear-gradient(#7cc6ff,#2b87e3);color:#fff;text-shadow:0 -1px 0 rgba(0,0,0,.2);border-bottom-right-radius:4px}
.chat .empty{margin:auto;color:#7b808a;font-size:13px;text-align:center}
.chatf{display:flex;gap:8px;padding:8px;background:#f4f5f7;border-top:1px solid #cfd3d9;border-radius:0 0 8px 8px}
.chatf textarea{flex:1;resize:none;height:42px;font:inherit;font-size:14.5px;padding:9px 12px;border:1px solid #b9bec7;border-radius:20px;box-shadow:inset 0 1px 2px rgba(0,0,0,.12)}
.chatf button{border-radius:20px;padding:0 18px}
.pill{display:inline-block;padding:1px 8px;border-radius:10px;font-size:11.5px;font-weight:700;color:#fff;text-shadow:0 -1px 0 rgba(0,0,0,.35);border:1px solid rgba(0,0,0,.25);box-shadow:inset 0 1px 0 rgba(255,255,255,.45);white-space:nowrap}
.pill.g{background:linear-gradient(#8fd66f,#3d9e1d)}.pill.o{background:linear-gradient(#ffc766,#d9820b)}.pill.r{background:linear-gradient(#f3907c,#c6351c)}.pill.b{background:linear-gradient(#8ab8ef,#2a6dc9)}.pill.n{background:linear-gradient(#b8bcc3,#7c8089)}
/* accueil */
.cols{display:grid;grid-template-columns:minmax(0,1.25fr) minmax(0,1fr);gap:22px;align-items:start}@media(max-width:760px){.cols{grid-template-columns:1fr}}
.betab{display:inline-block;vertical-align:middle;margin-left:6px;padding:2px 10px 3px;border-radius:12px;font-size:15px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:#fff;background:linear-gradient(#ff8a3d,#e5560f);border:1px solid #a93b06;box-shadow:inset 0 1px 0 rgba(255,255,255,.45),0 1px 2px rgba(0,0,0,.35);text-shadow:0 -1px 0 rgba(0,0,0,.3)}
.hero{display:flex;gap:18px;align-items:center;margin:26px 4px 6px}.hero svg{width:84px;height:84px;flex:none;filter:drop-shadow(0 2px 3px rgba(0,0,0,.45))}.hero h1{margin:0;font-size:34px}.hero p{margin:4px 0 0;color:#4c566c;font-size:15px;text-shadow:0 1px 0 #fff}
.steps{list-style:none;margin:0;padding:0;counter-reset:s}.steps li{counter-increment:s;display:flex;gap:12px;align-items:flex-start;padding:10px 12px;border-top:1px solid #d7d7d9}.steps li:first-child{border-top:0}
.steps li:before{content:counter(s);flex:none;width:26px;height:26px;border-radius:50%;display:flex;align-items:center;justify-content:center;color:#fff;font-weight:700;font-size:13px;text-shadow:0 -1px 0 rgba(0,0,0,.4);background:linear-gradient(#7db0ec,#1963cf);border:1px solid #0f3f93;box-shadow:inset 0 1px 0 rgba(255,255,255,.5)}
.steps b{display:block;font-size:14.5px}.steps span{color:#6b6f78;font-size:13px}.steps span b{display:inline;font-size:inherit;color:#3a3d44}
/* post-it bêta */
.postit{position:relative;margin:26px 10px 6px;padding:20px 16px 12px;background:linear-gradient(170deg,#fff9a8 0%,#fff176 55%,#f7e45c 100%);color:#3b3413;font:14px/1.35 "Marker Felt","Chalkboard SE","Comic Sans MS",cursive;transform:rotate(-1.5deg);box-shadow:0 1px 1px rgba(0,0,0,.15),2px 8px 14px -4px rgba(0,0,0,.45);border-bottom-right-radius:28px 6px}
.postit:before{content:"";position:absolute;top:-10px;left:50%;width:84px;height:24px;margin-left:-42px;background:rgba(255,255,255,.55);border:1px solid rgba(0,0,0,.06);transform:rotate(-4deg)}
.postit b{color:#b3120f;font-size:17px}
.stl{margin:6px 0 8px;font-size:12.5px;line-height:1.35}.stl b{display:block;font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:#6b6f78;margin:6px 0 2px}.stl ul{margin:0;padding:0;list-style:none}.stl li{padding-left:16px;position:relative}.stl li:before{position:absolute;left:0;font-weight:700}.stl li.ok:before{content:"✓";color:#2e8b2e}.stl li.no:before{content:"✗";color:#c33}
.postit.blue{background:linear-gradient(170deg,#d9ecff 0%,#bcdcff 55%,#a3cdfb 100%);transform:rotate(-1.2deg)}.postit.blue b{color:#0b4fa8}.postit.blue .aico{vertical-align:middle;margin:-4px 4px 0 0}
.postit.pink{background:linear-gradient(170deg,#ffd6e6 0%,#ffbcd5 55%,#f9a6c4 100%);transform:rotate(1.4deg);margin-top:22px}.postit .mailx{display:inline-block;margin:6px 0 4px;padding:3px 8px;background:rgba(255,255,255,.6);border-radius:4px;font:700 15px Menlo,monospace;color:#1d2330}.postit small{font-size:12.5px}
/* tuiles d'apps */
.apps{display:grid;grid-template-columns:repeat(auto-fill,minmax(270px,1fr));gap:12px}
.appc{display:flex;flex-direction:column;gap:9px;padding:12px;background:#fff;border:1px solid #a7aab0;border-radius:10px;box-shadow:0 1px 0 rgba(255,255,255,.8),0 1px 2px rgba(0,0,0,.15)}
.appc .top{display:flex;gap:12px;align-items:center}.appc h3{margin:0;font-size:16px}.appc p{margin:0;color:#555;font-size:13px;flex:1}.appc .act{display:flex;justify-content:space-between;align-items:center;gap:8px}
/* puits cuir (identifiants techniques) */
.well{border:1px solid #17181a;border-radius:10px;padding:12px 14px;color:#e3e5ea;text-shadow:0 -1px 0 #000;
background:repeating-linear-gradient(0deg,rgba(255,255,255,.04) 0 1px,transparent 1px 3px),repeating-linear-gradient(90deg,rgba(0,0,0,.18) 0 1px,transparent 1px 3px),linear-gradient(#4d5058,#2c2e34);box-shadow:inset 0 3px 10px rgba(0,0,0,.85),0 1px 0 rgba(255,255,255,.85)}
.well dl{display:grid;grid-template-columns:auto 1fr;gap:7px 14px;margin:0}.well dt{color:#a9adb8;font-size:12.5px}.well dd{margin:0;font-family:ui-monospace,Menlo,monospace;font-size:13px;color:#a6e88a;word-break:break-all;user-select:all}
details.rev summary{cursor:pointer;color:#cfd3dc;font-family:inherit;font-size:12.5px;list-style:none}details.rev summary::-webkit-details-marker{display:none}details.rev[open] summary{display:none}
.mut{color:#6b6f78}.small{font-size:12.5px}.row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.right{margin-left:auto}
.narrow{max-width:420px;margin:0 auto}
table.tbl{width:100%;border-collapse:collapse}.tbl th,.tbl td{text-align:left;padding:8px 12px;border-top:1px solid #d7d7d9;font-size:13px;vertical-align:middle}.tbl tr:first-child th{border-top:0;background:linear-gradient(#f7f8fa,#e4e6ea);color:#4c566c;text-shadow:0 1px 0 #fff}
.tbl code{font-family:ui-monospace,Menlo,monospace;font-size:13px;font-weight:700;letter-spacing:.06em}
/* interrupteur iOS 6 */
.sw{display:inline-flex;align-items:center;width:78px;height:27px;border-radius:14px;border:1px solid #8d9199;font-weight:700;font-size:13px;overflow:hidden;box-shadow:inset 0 2px 4px rgba(0,0,0,.35);text-shadow:none}
.sw.on{background:linear-gradient(#0a62c9,#4ba0f5);color:#fff;justify-content:flex-start;padding-left:10px}.sw.off{background:linear-gradient(#e6e6e6,#fdfdfd);color:#7a7a7a;justify-content:flex-end;padding-right:9px}
.lsw{display:flex;align-items:center;gap:2px;padding:0 10px;border-left:1px solid #1a1a1a;box-shadow:inset 1px 0 0 rgba(255,255,255,.12)}
.lsw a,.lsw b{font-size:11px;font-weight:700;padding:2px 6px;border-radius:4px;color:#cfcfcf;text-shadow:0 -1px 0 #000}.lsw a:hover{color:#fff;text-decoration:none;background:rgba(255,255,255,.12)}
.lsw b{color:#fff;background:linear-gradient(#5a5a5a,#2e2e2e);box-shadow:inset 0 1px 2px rgba(0,0,0,.7),0 1px 0 rgba(255,255,255,.15)}
.shelf{display:flex;flex-wrap:wrap;gap:12px;padding:14px 14px 18px;margin:14px 0 0;border-radius:10px;border:1px solid #6f4a2a;
background:repeating-linear-gradient(90deg,rgba(0,0,0,.05) 0 2px,transparent 2px 9px),linear-gradient(#a8784b,#7f5530);box-shadow:inset 0 2px 6px rgba(0,0,0,.5),0 1px 0 rgba(255,255,255,.7)}
.shelf .aico{box-shadow:0 3px 4px rgba(0,0,0,.55)}
footer{max-width:960px;width:100%;margin:0 auto;padding:16px 12px 26px;color:#5b6574;font-size:12px;text-shadow:0 1px 0 rgba(255,255,255,.6);border-top:1px solid #aab1ba}
`;

// ---------- HTTP ----------
function parseCookies(h) { const o = {}; for (const p of String(h || '').split(';')) { const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); } return o; }
function readBody(req, max = 64 * 1024) {
  return new Promise((res, rej) => { let n = 0; const ch = []; req.on('data', c => { n += c.length; if (n > max) { rej(Object.assign(new Error('too big'), { code: 413 })); req.destroy(); } else ch.push(c); }); req.on('end', () => res(Buffer.concat(ch).toString('utf8'))); req.on('error', rej); });
}
async function parseForm(req) {
  const raw = await readBody(req); const ct = String(req.headers['content-type'] || '');
  if (ct.includes('application/json')) { try { const j = JSON.parse(raw || '{}'); return new Map(Object.entries(j).map(([k, v]) => [k, String(v)])); } catch { return new Map(); } }
  return new Map(new URLSearchParams(raw));
}
const SEC_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" };
function send(res, code, body, type = 'text/html; charset=utf-8', extra = {}) { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', ...SEC_HEADERS, ...extra }); res.end(body); }
const json = (res, code, obj) => send(res, code, JSON.stringify(obj), 'application/json; charset=utf-8');
function redirect(res, to, msg) {
  let loc = BASE + to; if (msg) loc += (loc.includes('?') ? '&' : '?') + new URLSearchParams(msg).toString();
  res.writeHead(303, { Location: loc, 'Cache-Control': 'no-store' }); res.end();
}
function setSession(res, uid) {
  const id = tok(), csrf = tok(); db.prepare('INSERT INTO sessions(id,user_id,csrf,expires) VALUES(?,?,?,?)').run(id, uid, csrf, now() + 30 * 86400e3);
  db.prepare('UPDATE users SET last_login=? WHERE id=?').run(now(), uid);
  res.setHeader('Set-Cookie', `bsid=${id}; Path=${BASE}; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}${SECURE_COOKIE ? '; Secure' : ''}`);
}
const clientIp = req => String(req.headers['cf-connecting-ip'] || req.headers['x-real-ip'] || req.socket.remoteAddress || '');

// ---------- langue ----------
// Auto : cookie "blang" si choisi à la main, sinon Accept-Language du navigateur (fr -> français, tout le reste -> anglais).
const tr = req => (key, ...a) => i18n.t(req.lang, key, ...a);
function langSwitch(req) {
  const here = BASE + req.path + (req.query.toString() ? '?' + req.query.toString() : '');
  return `<span class="lsw">${Object.keys(i18n.LANGS).map(l => l === req.lang ? `<b>${l.toUpperCase()}</b>` : `<a href="${BASE}/lang/${l}?next=${encodeURIComponent(here)}" hreflang="${l}" lang="${l}" title="${esc(i18n.LANGS[l])}">${l.toUpperCase()}</a>`).join('')}</span>`;
}

function trialBar(req) {
  const u = req.user, t = tr(req), L = req.lang; if (!u || u.role === 'admin' || SELFHOST) return '';
  if (expired(u)) return `<div class="trial end"><b>${t('trial_over')}</b> ${t('trial_over_d')}</div>`;
  const q = qState(u), pct = Math.max(2, Math.min(100, q.left / Q_DAY * 100)), bar = `<span class="tb"><i style="width:${pct.toFixed(1)}%"></i></span>`;
  if (q.left <= 0) return `<div class="trial end"><b>${t('q_done')}</b> ${t('q_done_d', leftTxt(qMidnight(), L))}</div>`;
  if (q.running) return `<div class="trial${q.left < 15 * 60e3 ? ' soon' : ''}">⏳ ${t('q_run')} <b>${leftTxt(q.left, L)}</b> ${bar} <small>${t('q_run_d')}</small></div>`;
  if (q.pos) return `<div class="trial soon">⌛ ${t('q_wait', q.pos)} ${bar} <small>${t('q_wait_d', Q_SLOTS)}</small></div>`;
  return `<div class="trial">⏳ ${t('q_idle')} <b>${leftTxt(q.left, L)}</b> ${bar} <small>${t('q_idle_d', q.free, Q_SLOTS)}</small></div>`;
}
function page(req, title, body, { nav = '' } = {}) {
  const t = tr(req), u = req.user;
  const nb = n => n ? ` <span class="nb">${n}</span>` : '';
  const links = u ? `<a href="${BASE}/panel" class="${nav === 'panel' ? 'on' : ''}">${t('nav_panel')}</a>${SELFHOST ? '' : u.role === 'admin' ? `<a href="${BASE}/admin/chat" class="${nav === 'chat' ? 'on' : ''}">${t('nav_msgs')}${nb(unreadAdmin())}</a>` : `<a href="${BASE}/panel/chat" class="${nav === 'chat' ? 'on' : ''}">${t('nav_msgs')}${nb(unreadUser(u.id))}</a>`}${u.role === 'admin' ? `<a href="${BASE}/admin" class="${nav === 'admin' ? 'on' : ''}">${t('nav_admin')}</a>` : ''}<span class="sp">${SELFHOST ? '' : esc(u.username)}</span>${SELFHOST ? '' : `<form method="post" action="${BASE}/logout"><input type="hidden" name="csrf" value="${req.csrf}"><button type="submit">${t('nav_logout')}</button></form>`}`
    : `<a href="${BASE}${SELFHOST ? '/' : '/admin'}" class="sp">${SELFHOST ? t('nav_login') : 'Admin'}</a>`;
  // messages flash : uniquement des clés connues du dictionnaire (pas de texte libre dans l'URL)
  const m = req.query.get('m'); const n = req.query.get('n');
  const flash = m && /^f_/.test(m) && i18n.has(m) ? `<div class="flash${req.query.get('ok') === '1' ? ' ok' : ''}" role="status">${esc(t(m, n ? String(n).slice(0, 6) : undefined))}</div>` : '';
  return `<!doctype html><html lang="${req.lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#2b2b2b"><meta name="robots" content="noindex">
<title>${esc(title)} · Brigitte</title><link rel="icon" href="${BASE}/icon.svg" type="image/svg+xml"><style>${CSS}</style></head><body>
<header><div class="bar"><a class="brand" href="${BASE}/">${LOGO}Brigitte <small>${t('beta')}</small></a><nav>${links}${langSwitch(req)}</nav></div></header>
<main>${trialBar(req)}${flash}${body}</main>
<footer>${t('footer')}</footer></body></html>`;
}

const appVer = (t, a) => a.ver ? t('ios_v', a.ver) : 'iOS 6';
function catalogTiles(req, have) {
  const t = tr(req);
  return CATS.map(c => {
    const list = Object.entries(APPS).filter(([, a]) => a.cat === c);
    return `<div class="sh">${t('cat_' + c)}</div><div class="apps">${list.map(([k, a]) => `<div class="appc"><div class="top">${appIcon(k, 48)}<div><h3>${esc(a.name)}</h3><span class="mut small">${a.ver ? esc(t('last_ios6', a.ver)) : 'iOS 6'}</span></div></div><p>${esc(t('d_' + k))}</p>${have && a.ready && i18n.has('st_ok_' + k) ? `<div class="stl"><b>${t('st_ok')}</b><ul>${t('st_ok_' + k).split('|').map(x => `<li class="ok">${esc(x)}</li>`).join('')}</ul><b>${t('st_todo')}</b><ul>${t('st_todo_' + k).split('|').map(x => `<li class="no">${esc(x)}</li>`).join('')}</ul></div>` : ''}<div class="act">
${have && have.has(k) && !(req.user && req.user.role === 'admin' && a.ready) ? `<span class="pill g">${t('added')}</span><span></span>` : a.ready && a.locked ? `<span class="pill g">${t('available')}</span>${have ? `<button class="sm sec" disabled title="${esc(t('locked_d'))}">${t('create_bridge')}</button>` : ''}` : a.ready ? `<span class="pill g">${t('available')}</span>${have ? `<form class="inline" method="post" action="${BASE}/panel/bridge"><input type="hidden" name="csrf" value="${req.csrf}"><input type="hidden" name="app" value="${k}"><button class="sm" type="submit">${t('create_bridge')}</button></form>` : ''}` : `<span class="pill n">${t('soon')}</span>${have ? `<button class="sm sec" disabled>${t('create_bridge')}</button>` : ''}`}
</div></div>`).join('')}</div>`;
  }).join('');
}

function homePage(req) {
  const t = tr(req); const regOpen = setting('registration', '0') === '1';
  const shelf = Object.keys(APPS).map(k => appIcon(k, 44)).join('');
  return page(req, t('t_home'), `
<div class="cols"><div>
<div class="hero">${LOGO}<div><h1>Brigitte <span class="betab">${t('beta')}</span></h1><p>${t('hero_sub')}</p></div></div>
<div class="shelf">${shelf}</div>
<div class="sh">${t('how')}</div>
<div class="gt"><ol class="steps">
<li><div><b>${t('s1')}</b><span>${t('s1d')}</span></div></li>
<li><div><b>${t('s2')}</b><span>${t('s2d')}</span></div></li>
<li><div><b>${t('s3')}</b><span>${t('s3d')}</span></div></li>
<li><div><b>${t('s4')}</b><span>${t('s4d')}</span></div></li>
</ol></div>
<div class="sh">${t('apps_avail')}</div>
<div class="gt">${Object.entries(APPS).sort(([, a], [, b]) => (b.ready - a.ready)).map(([k, a]) => `<div class="cell">${appIcon(k, 34)}<div class="t">${esc(a.name)} <small>${esc(appVer(t, a))}</small></div>${a.ready ? `<span class="pill g">${t('beta')}</span>` : `<span class="pill n">${t('soon')}</span>`}</div>`).join('')}</div>
</div><div>
<div class="sh" style="margin-top:30px">${t('login')}</div>
<form class="gt" method="post" action="${BASE}/login"><div class="cell form">
<label for="c">${t('access_code')}</label><input id="c" class="code" type="text" name="code" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" placeholder="XXXX-XXXX" required>
<button class="wide ok" type="submit">${t('do_login')}</button></div></form>
<p class="foot-note">${t('code_only')}</p>
<div class="sh" style="margin-top:24px">${t('wl_t')}</div>
<form class="gt" method="post" action="${BASE}/waitlist"><div class="cell form">
<p class="small mut" style="margin:0 0 6px">${t('wl_d')}</p>
<label for="wm">${t('email')}</label><input id="wm" type="email" name="email" maxlength="120" autocomplete="email" autocapitalize="off" required>
<label for="wn">${t('wl_note')} <small>${t('optional')}</small></label><input id="wn" type="text" name="note" maxlength="140" placeholder="${esc(t('wl_note_ph'))}">
<input type="text" name="website" tabindex="-1" autocomplete="off" style="position:absolute;left:-9999px" aria-hidden="true">
<button class="wide" type="submit">${t('wl_send')}</button></div></form>
<p class="foot-note">${t('wl_priv')}</p>
<div class="postit blue">${appIcon('messenger', 28)} <b>${t('msgr_new_t')}</b><br>${t('msgr_new_d')}</div>
<!--email_off--><div class="postit pink"><b>${t('spam_t')}</b><br>${t('spam_d')}<br><span class="mailx">noreply@iwayback.shop</span><br><small>${t('spam_only')}</small></div><!--/email_off-->
<div class="postit"><b>${t('postit_t')}</b><br>${t('postit')}</div>
</div></div>`);
}

// liste d'attente (13 déc. 2026) : adresses laissées depuis l'accueil, invitées depuis l'admin avec un code — leo vza
db.exec('CREATE TABLE IF NOT EXISTS waitlist(id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, lang TEXT, note TEXT, created INTEGER NOT NULL, code TEXT, invited INTEGER)');
for (const c of ['mailed INTEGER', 'mail_err TEXT']) try { db.exec('ALTER TABLE waitlist ADD COLUMN ' + c); } catch { }
const MAIL = require('./mail');
// e-mail d'invitation (texte + HTML), dans la langue choisie par la personne sur le site
function inviteMail(w) {
  const fr = w.lang !== 'en', url = 'http://iwayback.shop/brigitte/';
  const subject = fr ? 'Ton code pour la bêta de Brigitte' : 'Your code for the Brigitte beta';
  const text = fr ? `Salut,\n\nTu t'étais inscrit·e pour tester Brigitte : voici ton code d'accès, valable pour une personne :\n\n    ${w.code}\n\n1. Connecte-toi avec sur ${url} : un tutoriel t'attend dans ton panel.\n2. Sur l'iPhone, ajoute la source Cydia ${url} et installe Brigitte.\n\nUne question ou un bug ? Utilise « Messages » dans ton panel.\n\nMerci de tester !\nleo vza\n\n—\nTu reçois cet e-mail parce que tu as laissé ton adresse sur ${url}. Pour qu'elle soit supprimée, réponds dans « Messages » ou ignore simplement ce message.`
    : `Hi,\n\nYou signed up to test Brigitte: here is your access code, valid for one person:\n\n    ${w.code}\n\n1. Log in with it at ${url} : a tutorial is waiting in your panel.\n2. On the iPhone, add the Cydia source ${url} and install Brigitte.\n\nA question or a bug? Use “Messages” in your panel.\n\nThanks for testing!\nleo vza\n\n—\nYou are receiving this email because you left your address on ${url}. To have it deleted, say so in “Messages” or simply ignore this email.`;
  const p = x => `<p style="margin:0 0 14px">${x}</p>`;
  const html = `<!doctype html><html><body style="margin:0;background:#e9ecf1;font-family:-apple-system,Helvetica,Arial,sans-serif;color:#222"><div style="max-width:520px;margin:0 auto;padding:24px 16px">
<div style="background:linear-gradient(#3b4253,#262b37);color:#fff;border-radius:12px 12px 0 0;padding:16px 20px;font-size:20px;font-weight:700">Brigitte <span style="font-size:11px;background:#e8732a;border-radius:9px;padding:2px 8px;vertical-align:middle">${fr ? 'BÊTA' : 'BETA'}</span></div>
<div style="background:#fff;border-radius:0 0 12px 12px;padding:20px;font-size:15px;line-height:1.5">
${p(fr ? 'Salut,' : 'Hi,')}${p(fr ? 'Tu t’étais inscrit·e pour tester Brigitte : voici ton code d’accès, valable pour une personne :' : 'You signed up to test Brigitte: here is your access code, valid for one person:')}
<div style="text-align:center;margin:18px 0"><span style="display:inline-block;font:700 26px/1 Menlo,monospace;letter-spacing:3px;background:#f2f4f7;border:1px solid #d5d9e0;border-radius:10px;padding:14px 22px">${esc(w.code)}</span></div>
<ol style="padding-left:20px;margin:0 0 14px"><li>${fr ? 'Connecte-toi avec sur' : 'Log in with it at'} <a href="${url}">iwayback.shop/brigitte</a> ${fr ? ': un tutoriel t’attend dans ton panel.' : ': a tutorial is waiting in your panel.'}</li>
<li>${fr ? 'Sur l’iPhone, ajoute la source Cydia' : 'On the iPhone, add the Cydia source'} <b>${url}</b> ${fr ? 'et installe Brigitte.' : 'and install Brigitte.'}</li></ol>
${p(fr ? 'Une question ou un bug ? Utilise « Messages » dans ton panel.' : 'A question or a bug? Use “Messages” in your panel.')}${p((fr ? 'Merci de tester !' : 'Thanks for testing!') + '<br>leo vza')}</div>
<p style="font-size:11.5px;color:#7b808a;text-align:center;margin:14px 8px">${fr ? 'Tu reçois cet e-mail parce que tu as laissé ton adresse sur iwayback.shop/brigitte. Pour qu’elle soit supprimée, dis-le dans « Messages » ou ignore simplement ce message.' : 'You are receiving this email because you left your address on iwayback.shop/brigitte. To have it deleted, say so in “Messages” or simply ignore this email.'}</p></div></body></html>`;
  return { subject, text, html };
}
async function sendInvite(w) {
  if (!MAIL.MAIL_ON) { db.prepare('UPDATE waitlist SET mail_err=? WHERE id=?').run('envoi d’e-mails non configuré', w.id); return false; }
  const m = inviteMail(w);
  try { await MAIL.smtpSend(w.email, m.subject, m.text, m.html); db.prepare('UPDATE waitlist SET mailed=?, mail_err=NULL WHERE id=?').run(now(), w.id); return true; }
  catch (e) { console.error('invitation', w.id, e.message); db.prepare('UPDATE waitlist SET mail_err=? WHERE id=?').run(String(e.message).slice(0, 200), w.id); return false; }
}
// messagerie testeurs ↔ admin (13 déc. 2026) : une conversation par compte (code) — leo vza
db.exec('CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, from_admin INTEGER NOT NULL DEFAULT 0, body TEXT NOT NULL, created INTEGER NOT NULL, seen_user INTEGER, seen_admin INTEGER)');
db.exec('CREATE INDEX IF NOT EXISTS messages_user ON messages(user_id, id)');
const unreadUser = uid => db.prepare('SELECT COUNT(*) n FROM messages WHERE user_id=? AND from_admin=1 AND seen_user IS NULL').get(uid).n;
const unreadAdmin = () => db.prepare('SELECT COUNT(*) n FROM messages WHERE from_admin=0 AND seen_admin IS NULL').get().n;
const chatRows = (uid, after = 0) => db.prepare('SELECT id, from_admin, body, created FROM messages WHERE user_id=? AND id>? ORDER BY id LIMIT 500').all(uid, after);
function chatSeen(uid, admin) {
  if (admin) db.prepare('UPDATE messages SET seen_admin=? WHERE user_id=? AND from_admin=0 AND seen_admin IS NULL').run(now(), uid);
  else db.prepare('UPDATE messages SET seen_user=? WHERE user_id=? AND from_admin=1 AND seen_user IS NULL').run(now(), uid);
}
function userLabel(u) { const c = u.beta_code && db.prepare('SELECT note FROM beta_codes WHERE code=?').get(u.beta_code); return u.username + (c && c.note ? ' · ' + c.note : ''); }
setInterval(() => { for (const e of ENG.running()) { if (e.state !== 'up' && e.state !== 'starting') continue; const b = db.prepare('SELECT user_id FROM bridges WHERE client_id=?').get(e.cid); if (b && expired(db.prepare('SELECT role, expires FROM users WHERE id=?').get(b.user_id))) ENG.stop(e.cid, 'trial'); } }, 120e3).unref();
// codes déjà émis (13 déc. 2026) : jamais régénérés, même supprimés. Seule la génération est concernée :
// un code encore valable dans beta_codes continue de marcher. — leo vza
db.exec('CREATE TABLE IF NOT EXISTS code_blacklist(code TEXT PRIMARY KEY, created INTEGER NOT NULL)');
{ const add = db.prepare('INSERT OR IGNORE INTO code_blacklist(code,created) VALUES(?,?)');
  for (const r of db.prepare('SELECT code FROM beta_codes').all()) add.run(r.code, now());
  for (const r of db.prepare('SELECT username, beta_code FROM users').all()) for (const c of [r.username, r.beta_code]) if (/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(c || '')) add.run(c, now()); }
function newCode() {
  let c; do c = rid(4) + '-' + rid(4); while (db.prepare('SELECT 1 FROM code_blacklist WHERE code=? UNION SELECT 1 FROM beta_codes WHERE code=?').get(c, c));
  db.prepare('INSERT INTO code_blacklist(code,created) VALUES(?,?)').run(c, now());
  return c;
}
function codeRow(code) { return db.prepare('SELECT * FROM beta_codes WHERE code=?').get(normCode(code)); }
const normCode = c => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^(.{4})(.+)$/, '$1-$2');
const codeUsable = r => r && !r.disabled && r.uses < r.max_uses;
// 12 déc. 2026 : plus de comptes (identifiant / mot de passe). Le code bêta EST l'accès : un espace (ligne users) par code,
// créé à la première connexion ; administrateur si beta_codes.admin = 1. — leo vza
try { db.exec('ALTER TABLE beta_codes ADD COLUMN admin INTEGER NOT NULL DEFAULT 0'); } catch { }
// accès test limité (13 déc. 2026) : TRIAL_DAYS jours (4 par défaut) à partir de la première connexion, pour faire
// tourner les testeurs. Admin : jamais limité. À l'échéance : moteurs arrêtés, requêtes de l'app refusées, messagerie ouverte.
const TRIAL_MS = (+process.env.TRIAL_DAYS || 4) * 864e5;
try { db.exec('ALTER TABLE users ADD COLUMN expires INTEGER'); db.prepare("UPDATE users SET expires=? WHERE role!='admin'").run(now() + TRIAL_MS); } catch { }
const expired = u => !!(u && u.role !== 'admin' && u.expires && u.expires <= now());
function leftTxt(ms, L) { const h = Math.max(0, Math.floor(ms / 3600e3)), d = Math.floor(h / 24); return L === 'en' ? (d ? `${d} d ${h % 24} h` : `${h} h ${Math.floor(ms % 3600e3 / 60e3)} min`) : (d ? `${d} j ${h % 24} h` : `${h} h ${String(Math.floor(ms % 3600e3 / 60e3)).padStart(2, '0')}`); }

// --- 2 h par jour et par testeur, 3 testeurs en même temps, file d'attente (13 déc. 2026) — leo vza ---
// Le temps compte quand un moteur du testeur tourne ; remise à zéro à minuit (Europe/Paris). Admin : hors quota, H24.
// Quand les 3 places sont prises, l'app reçoit 503 « file d'attente, n° N » ; une place libérée va au premier de la file
// (gardée 5 min pour lui : au-delà sans nouvelle requête, il sort de la file). Moteur de testeur arrêté après 10 min sans requête.
const Q_SLOTS = +process.env.TESTER_SLOTS || 3, Q_DAY = (+process.env.TESTER_DAY_MIN || 120) * 60e3;
const Q_IDLE = (+process.env.TESTER_IDLE_MIN || 10) * 60e3, Q_SEEN = 5 * 60e3;
db.exec('CREATE TABLE IF NOT EXISTS usage(user_id INTEGER NOT NULL, day TEXT NOT NULL, ms INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(user_id, day))');
db.prepare("UPDATE users SET expires=NULL WHERE role!='admin' AND expires>?").run(now()); // fin des 4 jours
const qDay = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' });
const qMidnight = () => { const [h, m, x] = new Date().toLocaleTimeString('en-GB', { timeZone: 'Europe/Paris', hour12: false }).split(':').map(Number); return 864e5 - ((h % 24) * 3600 + m * 60 + x) * 1e3; };
const usedToday = uid => (db.prepare('SELECT ms FROM usage WHERE user_id=? AND day=?').get(uid, qDay()) || {}).ms || 0;
const queue = new Map(); // user_id -> { since, seen }
function qRunning() { // user_id -> nombre de moteurs en marche, testeurs seulement
  const m = new Map();
  for (const e of ENG.running()) { if (e.state !== 'up' && e.state !== 'starting') continue;
    const r = db.prepare('SELECT b.user_id, u.role FROM bridges b JOIN users u ON u.id=b.user_id WHERE b.client_id=?').get(e.cid);
    if (r && r.role !== 'admin') m.set(r.user_id, (m.get(r.user_id) || 0) + 1); }
  return m;
}
function qPrune() { const t = now(); for (const [k, v] of queue) if (t - v.seen > Q_SEEN) queue.delete(k); }
const qOrder = () => [...queue.entries()].sort((a, b) => a[1].since - b[1].since).map(x => x[0]);
// état d'un testeur, sans le mettre en file
function qState(u) {
  if (!u || u.role === 'admin') return { admin: true };
  qPrune(); const run = qRunning(), used = usedToday(u.id), ord = qOrder();
  return { used, left: Math.max(0, Q_DAY - used), running: run.has(u.id), busy: run.size, free: Math.max(0, Q_SLOTS - run.size), pos: ord.indexOf(u.id) + 1, waiting: ord.length };
}
// peut-il démarrer un moteur ? 'ok' | 'ended' | 'quota' | { wait: n° dans la file }
function admit(u) {
  if (!u || u.role === 'admin' || SELFHOST) return 'ok';
  if (expired(u)) return 'ended';
  if (usedToday(u.id) >= Q_DAY) { queue.delete(u.id); return 'quota'; }
  const run = qRunning(); if (run.has(u.id)) return 'ok';
  qPrune(); const q = queue.get(u.id); if (q) q.seen = now(); else queue.set(u.id, { since: now(), seen: now() });
  const ord = qOrder(), i = ord.indexOf(u.id), free = Q_SLOTS - run.size;
  if (i < free) { queue.delete(u.id); console.log('file : place donnée à', u.username, `(${run.size + 1}/${Q_SLOTS})`); return 'ok'; }
  return { wait: i + 1 };
}
let qLast = now();
setInterval(() => { // décompte du temps, fin du quota, veille courte des testeurs
  const t = now(), dt = Math.min(t - qLast, 120e3); qLast = t;
  const up = db.prepare('INSERT INTO usage(user_id,day,ms) VALUES(?,?,?) ON CONFLICT(user_id,day) DO UPDATE SET ms=ms+excluded.ms');
  for (const uid of qRunning().keys()) up.run(uid, qDay(), dt);
  for (const e of ENG.running()) { if (e.state !== 'up' && e.state !== 'starting') continue;
    const r = db.prepare('SELECT b.user_id, u.role, u.username FROM bridges b JOIN users u ON u.id=b.user_id WHERE b.client_id=?').get(e.cid);
    if (!r || r.role === 'admin') continue;
    if (usedToday(r.user_id) >= Q_DAY) { console.log('quota du jour atteint :', r.username); ENG.stop(e.cid, 'quota'); }
    else if (t - e.lastUse > Q_IDLE) ENG.stop(e.cid, 'idle'); }
  db.prepare('DELETE FROM usage WHERE day<?').run(new Date(t - 30 * 864e5).toISOString().slice(0, 10));
}, 30e3).unref();

// --- statistiques du dépôt Cydia (13 déc. 2026) — leo vza ---
// Une ligne par Release / Packages / .deb servi. Appareil = empreinte (SHA-256 salé, tronqué) de l'UDID envoyé par
// Cydia (X-Unique-ID), sinon de l'IP : jamais l'UDID ni l'IP en clair. Modèle / iOS : en-têtes X-Machine / X-Firmware.
db.exec('CREATE TABLE IF NOT EXISTS repo_hits(id INTEGER PRIMARY KEY, t INTEGER NOT NULL, kind TEXT NOT NULL, pkg TEXT, ver TEXT, dev TEXT, machine TEXT, fw TEXT, country TEXT, ua TEXT)');
db.exec('CREATE INDEX IF NOT EXISTS repo_hits_t ON repo_hits(t)');
const RSALT = crypto.createHash('sha256').update('repo-stats:' + (process.env.BRIGITTE_KEY || 'x')).digest();
function repoHit(req, p) {
  try {
    const kind = p === '/Release' ? 'release' : /^\/Packages/.test(p) ? 'packages' : p.startsWith('/debs/') ? 'deb' : null; if (!kind) return;
    const h = req.headers, u = String(h['x-unique-id'] || ''), id = u ? 'u:' + u : 'ip:' + clientIp(req);
    const dev = crypto.createHmac('sha256', RSALT).update(id).digest('hex').slice(0, 16);
    let pkg = null, ver = null; if (kind === 'deb') { const m = p.slice(6).replace(/\.deb$/, '').split('_'); pkg = m[0]; ver = m[1] || null; }
    const cl = v => v ? String(v).slice(0, 40) : null;
    db.prepare('INSERT INTO repo_hits(t,kind,pkg,ver,dev,machine,fw,country,ua) VALUES(?,?,?,?,?,?,?,?,?)').run(now(), kind, pkg, ver, dev, cl(h['x-machine']), cl(h['x-firmware']), cl(h['cf-ipcountry']), cl(h['user-agent']));
  } catch (e) { console.error('repo stats', e.message); }
}
setInterval(() => db.prepare('DELETE FROM repo_hits WHERE t<?').run(now() - 365 * 864e5), 864e5).unref();
function repoStatsPage(req) {
  const t = tr(req), L = req.lang, day = 864e5, T = now();
  const one = (sql, ...a) => db.prepare(sql).get(...a);
  const devs = since => one('SELECT COUNT(DISTINCT dev) n FROM repo_hits WHERE t>=?', since).n;
  const dl = since => one("SELECT COUNT(*) n FROM repo_hits WHERE kind='deb' AND t>=?", since).n;
  const todayStart = T - (day - qMidnight());
  const tiles = [[t('rs_dev_today'), devs(todayStart)], [t('rs_dev_7'), devs(T - 7 * day)], [t('rs_dev_all'), devs(0)], [t('rs_dl_today'), dl(todayStart)], [t('rs_dl_7'), dl(T - 7 * day)], [t('rs_dl_all'), dl(0)]];
  const first = one('SELECT MIN(t) t FROM repo_hits').t;
  // 14 derniers jours (heure de Paris)
  const rows = db.prepare('SELECT t, kind, dev FROM repo_hits WHERE t>=?').all(todayStart - 13 * day);
  const days = Array.from({ length: 14 }, (_, i) => ({ s: todayStart - (13 - i) * day, d: new Set(), n: 0 }));
  for (const r of rows) { const i = Math.floor((r.t - days[0].s) / day); if (i >= 0 && i < 14) { days[i].d.add(r.dev); if (r.kind === 'deb') days[i].n++; } }
  const mx = Math.max(1, ...days.map(x => Math.max(x.d.size, x.n)));
  const chart = `<div class="rsc">${days.map(x => `<div class="col" title="${esc(fmtDate(x.s, L))} : ${x.d.size} ${esc(t('rs_devs'))}, ${x.n} ${esc(t('rs_dls'))}"><div class="bars"><i class="a" style="height:${(x.d.size / mx * 100).toFixed(1)}%"></i><i class="b" style="height:${(x.n / mx * 100).toFixed(1)}%"></i></div><small>${new Date(x.s + 3600e3 * 3).toLocaleDateString(L === 'en' ? 'en-GB' : 'fr-FR', { day: 'numeric', timeZone: 'Europe/Paris' })}</small></div>`).join('')}</div>
<p class="small mut" style="margin:6px 12px 0"><span class="lg a"></span> ${t('rs_devs')} &nbsp; <span class="lg b"></span> ${t('rs_dls')}</p>`;
  const tbl = (head, list) => list.length ? `<div class="gt"><table class="tbl"><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr>${list.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</table></div>` : `<div class="gt"><div class="cell"><div class="t" style="font-weight:400">${t('rs_none')}</div></div></div>`;
  const pk = db.prepare("SELECT pkg, ver, COUNT(*) n, COUNT(DISTINCT dev) d, MAX(t) last FROM repo_hits WHERE kind='deb' GROUP BY pkg, ver ORDER BY pkg, last DESC").all();
  const mach = db.prepare("SELECT m, f, COUNT(*) d FROM (SELECT dev, COALESCE(MAX(machine),'?') m, COALESCE(MAX(fw),'?') f FROM repo_hits GROUP BY dev) GROUP BY m, f ORDER BY d DESC LIMIT 30").all();
  const ctry = db.prepare("SELECT c, COUNT(*) d FROM (SELECT dev, COALESCE(MAX(country),'?') c FROM repo_hits GROUP BY dev) GROUP BY c ORDER BY d DESC LIMIT 30").all();
  const last = db.prepare("SELECT t, pkg, ver, machine, fw, country, dev FROM repo_hits WHERE kind='deb' ORDER BY id DESC LIMIT 25").all();
  const body = `<h1>${t('rs_t')}</h1><p class="small mut" style="margin-top:-6px">${t('rs_d')}${first ? ' ' + t('rs_since', fmtDT(first, L)) : ''}</p>
<div class="rst">${tiles.map(([k, v]) => `<div><b>${v}</b><small>${k}</small></div>`).join('')}</div>
<div class="sh">${t('rs_14')}</div><div class="gt" style="padding:12px 10px 8px">${chart}</div>
<div class="sh">${t('rs_pkgs')}</div>${tbl([t('rs_pkg'), 'Version', t('rs_dls'), t('rs_devs'), t('rs_last')], pk.map(r => [`<code>${esc(r.pkg)}</code>`, esc(r.ver || '—'), r.n, r.d, fmtDT(r.last, L)]))}
<div class="sh">${t('rs_mach')}</div>${tbl([t('rs_model'), 'iOS', t('rs_devs')], mach.map(r => [esc(r.m), esc(r.f), r.d]))}
<div class="sh">${t('rs_ctry')}</div>${tbl([t('rs_country'), t('rs_devs')], ctry.map(r => [esc(r.c), r.d]))}
<div class="sh">${t('rs_lastdl')}</div>${tbl([t('rs_when'), t('rs_pkg'), t('rs_model'), t('rs_country'), t('rs_dev')], last.map(r => [fmtDT(r.t, L), `<code>${esc(r.pkg)}</code> ${esc(r.ver || '')}`, `${esc(r.machine || '?')} · iOS ${esc(r.fw || '?')}`, esc(r.country || '?'), `<code>${esc(r.dev.slice(0, 8))}</code>`]))}`;
  return page(req, t('rs_t'), body, { nav: 'admin' });
}
// auto-hébergé : un seul compte, créé au premier démarrage, sans code à taper (serveur perso sur le réseau local)
function selfUser() {
  let u = db.prepare("SELECT * FROM users WHERE role='admin' ORDER BY id LIMIT 1").get();
  if (!u) { const code = newCode(); db.prepare('INSERT INTO beta_codes(code,note,max_uses,created,admin) VALUES(?,?,1,?,1)').run(code, 'compte unique', now()); u = userForCode(code); db.prepare("UPDATE users SET username='admin' WHERE id=?").run(u.id); u = db.prepare('SELECT * FROM users WHERE id=?').get(u.id); }
  return u;
}
function userForCode(raw) {
  const code = normCode(raw), r = code ? codeRow(code) : null;
  if (!r || r.disabled) return null;
  let u = db.prepare('SELECT * FROM users WHERE beta_code=?').get(code);
  if (!u) {
    if (r.uses >= r.max_uses) return null;
    db.prepare('UPDATE beta_codes SET uses=uses+1 WHERE code=?').run(code);
    const id = db.prepare('INSERT INTO users(username,email,pw,role,beta_code,created,expires) VALUES(?,?,?,?,?,?,?)').run(code, null, hashPw(tok()), r.admin ? 'admin' : 'user', code, now(), null).lastInsertRowid;
    u = db.prepare('SELECT * FROM users WHERE id=?').get(id);
  } else if (r.admin && u.role !== 'admin') { db.prepare("UPDATE users SET role='admin' WHERE id=?").run(u.id); u.role = 'admin'; }
  return u;
}

function signupPage(req, form = new Map(), errKey = '') {
  const t = tr(req); const regOpen = setting('registration', '0') === '1';
  const code = normCode(form.get('code') || req.query.get('code') || '');
  const r = code ? codeRow(code) : null;
  if (!regOpen && !codeUsable(r)) return page(req, t('t_signup'), `<div class="narrow"><h1>${t('t_signup')}</h1>
<div class="flash">${code ? t('code_bad') : t('need_code')}</div>
<div class="sh">${t('beta_code')}</div><form class="gt" method="get" action="${BASE}/inscription"><div class="cell form"><input class="code" type="text" name="code" value="${esc(code)}" placeholder="XXXX-XXXX" required><button class="wide ok" type="submit">${t('check')}</button></div></form></div>`);
  return page(req, t('t_signup'), `<div class="narrow"><h1>${t('create_account')}</h1>
${codeUsable(r) ? `<p class="lead">${t('code_ok', esc(code))}</p>` : ''}${errKey ? `<div class="flash">${esc(t(errKey))}</div>` : ''}
<form class="gt" method="post" action="${BASE}/inscription" style="margin-top:12px"><div class="cell form"><input type="hidden" name="code" value="${esc(code)}">
<label for="u">${t('username')}</label><input id="u" type="text" name="username" value="${esc(form.get('username') || '')}" pattern="[A-Za-z0-9_.\\-]{3,24}" title="${esc(t('user_rule'))}" autocapitalize="off" autocomplete="username" required>
<label for="e">${t('email')}</label><input id="e" type="email" name="email" value="${esc(form.get('email') || '')}" autocomplete="email" required>
<label for="p">${t('password')}</label><input id="p" type="password" name="password" minlength="8" autocomplete="new-password" required>
<label for="p2">${t('confirm_pw')}</label><input id="p2" type="password" name="password2" minlength="8" autocomplete="new-password" required>
<button class="wide ok" type="submit">${t('create_account')}</button></div></form>
<p class="foot-note">${t('already')} <a href="${BASE}/">${t('do_login')}</a></p></div>`);
}

function bridgeStatus(req, b) {
  const t = tr(req);
  if (!APPS[b.app].ready) return `<span class="pill n">${t('soon')}</span>`;
  if (!b.secret) return `<span class="pill o">${t('st_connect')}</span>`;
  if (!ENG.available(b.app)) return `<span class="pill b">${t('st_engine')}</span>`;
  return ENG.isRunning(b.client_id) ? `<span class="pill g">${t('st_running')}</span>` : `<span class="pill n">${t('st_sleep')}</span>`;
}
// Section « Moteur » d'un bridge connecté : état, dernière collecte, erreurs, boutons, journal.
function engineBlock(req, b, st) {
  const t = tr(req), L = req.lang, c = req.csrf;
  if (!b.secret || !APPS[b.app].ready) return '';
  if (!ENG.available(b.app)) return `<div class="sh">${t('engine')}</div><div class="gt"><div class="cell"><div class="t">${t('eng_na')}</div></div></div>`;
  const on = st.state === 'up' || st.state === 'starting';
  const stateTxt = { idle: t('eng_idle'), starting: t('eng_starting'), up: t('eng_up'), stopped: t('eng_stopped'), crashed: t('eng_crashed') }[st.state] || st.state;
  const pill = st.state === 'up' ? (st.loggedIn === false ? `<span class="pill o">${t('eng_xko')}</span>` : `<span class="pill g">${stateTxt}</span>`) : st.state === 'crashed' ? `<span class="pill o">${stateTxt}</span>` : `<span class="pill n">${stateTxt}</span>`;
  const btn = (act, label, cls = 'sec') => `<form class="inline" method="post" action="${BASE}/panel/bridge/${b.client_id}/${act}"><input type="hidden" name="csrf" value="${c}"><button class="sm ${cls}" type="submit">${label}</button></form>`;
  const rows = [];
  rows.push(`<div class="cell"><div class="t">${t('eng_state')} <small>${on ? t('eng_since', fmtDT(st.since, L)) : t('eng_lazy')}</small></div>${pill}</div>`);
  if (st.state === 'up') {
    rows.push(`<div class="cell"><div class="t">${t('eng_session')} <small>${st.loggedIn === false ? t(FBA(b.app) ? 'eng_xko_d_fb' : 'eng_xko_d') : t('eng_xok_d')}</small></div><span class="v">${st.loggedIn === false ? '✕' : st.loggedIn ? '✓' : '…'}</span></div>`);
    rows.push(`<div class="cell"><div class="t">${t('eng_last')} <small>${t('eng_passes', st.passes ?? 0, st.collected ?? 0)}</small></div><span class="v">${st.lastRun ? fmtDT(typeof st.lastRun === 'number' ? st.lastRun : Date.parse(st.lastRun), L) : '—'}</span></div>`);
  }
  if (st.lastError) rows.push(`<div class="cell"><div class="t">${t('eng_err')} <small>${esc(String(st.lastError).slice(0, 300))}</small></div></div>`);
  rows.push(`<div class="cell"><div class="t">${t('eng_ctl')} <small>${t('eng_ctl_d')}</small></div>${on ? btn('restart', t('eng_restart')) + ' ' + btn('stop', t('eng_stop'), 'bad') : btn('start', t('eng_start'), 'ok')}</div>`);
  const log = ENG.logTail(b.client_id, 40);
  return `<div class="sh">${t('engine')}</div><div class="gt">${rows.join('')}</div>${log ? `<details class="rev" style="margin:8px 4px"><summary class="small mut">${t('eng_log')}</summary><pre style="white-space:pre-wrap;font-size:11px;max-height:320px;overflow:auto;background:#fff;border:1px solid #ccd;border-radius:6px;padding:8px">${esc(log)}</pre></details>` : ''}`;
}

// Tutoriel Facebook : ouvert tant que le bridge Facebook n'est pas connecté, replié ensuite.
function fbTutorial(req, bridges) {
  const t = tr(req); if (!APPS.facebook || !APPS.facebook.ready) return '';
  const fb = bridges.find(b => b.app === 'facebook'); const done = [!!fb, !!(fb && fb.secret)];
  const li = (k, ok) => `<li${ok ? ' class="done"' : ''}><div><b>${ok ? '✓ ' : ''}${t(k)}</b><span>${t(k + 'd')}</span></div></li>`;
  return `<details class="tuto"${fb && fb.secret ? '' : ' open'}><summary class="sh" style="cursor:pointer">${appIcon('facebook', 20)} ${t('fbt_title')}</summary>
<p class="small mut" style="margin:4px 4px 8px">${t('fbt_intro')}</p>
<div class="gt"><ol class="steps">${li('fbt1', done[0])}${li('fbt2', done[1])}${li('fbt3')}${li('fbt4')}${li('fbt5')}</ol></div>
<p class="foot-note"><b>${t('fbt_bug')}</b> ${t(SELFHOST ? 'fbt_bugd_sh' : 'fbt_bugd')}</p></details>`;
}

// script de la page de discussion (servi à part : la CSP interdit les scripts dans la page)
const MEM_JS = fs.readFileSync(path.join(__dirname, 'mem.js'), 'utf8');
const CHAT_JS = '(function(){var c=document.getElementById(\'chat\'),f=document.getElementById(\'cf\'),ta=f.body,U=c.getAttribute(\'data-url\'),A=+c.getAttribute(\'data-admin\'),busy=0;\nfunction last(){var m=c.querySelectorAll(\'.m\');return m.length?+m[m.length-1].getAttribute(\'data-id\'):0}\nfunction esc(s){return String(s).replace(/[&<>"]/g,function(x){return{\'&\':\'&amp;\',\'<\':\'&lt;\',\'>\':\'&gt;\',\'"\':\'&quot;\'}[x]})}\nfunction add(list){if(!list.length)return;var e=c.querySelector(\'.empty\');if(e)e.remove();list.forEach(function(r){if(c.querySelector(\'[data-id="\'+r.id+\'"]\'))return;var d=document.createElement(\'div\');d.className=\'m \'+((!!r.from_admin)===!!A?\'me\':\'them\');d.setAttribute(\'data-id\',r.id);d.innerHTML=esc(r.body)+\'<small>\'+esc(r.when)+\'</small>\';c.appendChild(d)});c.scrollTop=c.scrollHeight}\nfunction poll(){if(busy)return;var x=new XMLHttpRequest();x.open(\'GET\',U+\'.json?after=\'+last());x.onload=function(){try{add(JSON.parse(x.responseText).msgs)}catch(e){}};x.send()}\nc.scrollTop=c.scrollHeight;setInterval(poll,5000);\nta.addEventListener(\'keydown\',function(e){if(e.key===\'Enter\'&&!e.shiftKey){e.preventDefault();f.requestSubmit?f.requestSubmit():f.submit()}});\nf.addEventListener(\'submit\',function(e){e.preventDefault();var v=ta.value.trim();if(!v||busy)return;busy=1;var x=new XMLHttpRequest();x.open(\'POST\',U+\'?json=1\');x.setRequestHeader(\'Content-Type\',\'application/x-www-form-urlencoded\');\nx.onload=function(){busy=0;if(x.status===200){ta.value=\'\';try{add(JSON.parse(x.responseText).msgs)}catch(e){}}else alert(c.getAttribute(\'data-err\'))};x.onerror=function(){busy=0};\nx.send(\'csrf=\'+encodeURIComponent(f.csrf.value)+\'&after=\'+last()+\'&body=\'+encodeURIComponent(v))});})();';
function chatPage(req, uid, admin, title, sub) {
  const t = tr(req), L = req.lang;
  const rows = chatRows(uid); chatSeen(uid, admin);
  const url = admin ? `${BASE}/admin/chat/${uid}` : `${BASE}/panel/chat`;
  const bub = r => `<div class="m ${(!!r.from_admin) === admin ? 'me' : 'them'}" data-id="${r.id}">${esc(r.body)}<small>${fmtDT(r.created, L)}</small></div>`;
  return page(req, t('nav_msgs'), `<h1>${esc(title)}</h1>${sub ? `<p class="small mut" style="margin-top:-6px">${sub}</p>` : ''}
<div class="gt" style="padding:0"><div class="chat" id="chat" data-url="${esc(url)}" data-admin="${admin ? 1 : 0}" data-err="${esc(t('chat_err'))}">${rows.map(bub).join('') || `<div class="empty">${t(admin ? 'chat_empty_a' : 'chat_empty_u')}</div>`}</div>
<form class="chatf" id="cf" method="post" action="${url}"><input type="hidden" name="csrf" value="${req.csrf}"><textarea name="body" maxlength="2000" placeholder="${esc(t('chat_ph'))}" required></textarea><button class="ok" type="submit">${t('chat_send')}</button></form></div>
${admin ? `<p class="foot-note"><a href="${BASE}/admin/chat">◂ ${t('nav_msgs')}</a></p>${rows.length ? `<form method="post" action="${url}?delete=1" style="text-align:center;margin-top:6px" onsubmit=""><input type="hidden" name="csrf" value="${req.csrf}"><button class="sm bad" type="submit">${t('chat_delete')}</button></form>` : ''}` : `<p class="foot-note">${t('chat_note')}</p>`}
<script src="${BASE}/chat.js"></script>`, { nav: 'chat' });
}
function chatJson(res, uid, admin, after, L) {
  chatSeen(uid, admin);
  return json(res, 200, { msgs: chatRows(uid, after).map(r => ({ id: r.id, from_admin: r.from_admin, body: r.body, when: fmtDT(r.created, L) })) });
}
function chatIndexPage(req) {
  const t = tr(req), L = req.lang, c = req.csrf;
  const convs = db.prepare(`SELECT u.*, MAX(m.id) last_id, SUM(CASE WHEN m.from_admin=0 AND m.seen_admin IS NULL THEN 1 ELSE 0 END) unread
    FROM messages m JOIN users u ON u.id=m.user_id GROUP BY u.id ORDER BY last_id DESC`).all();
  const lastMsg = id => db.prepare('SELECT * FROM messages WHERE id=?').get(id);
  const others = db.prepare("SELECT * FROM users WHERE role!='admin' ORDER BY created DESC").all();
  return page(req, t('nav_msgs'), `<h1>${t('nav_msgs')}</h1>
<div class="gt">${convs.map(u => { const m = lastMsg(u.last_id); return `<a class="cell" href="${BASE}/admin/chat/${u.id}"><div class="t">${esc(userLabel(u))} <small>${m.from_admin ? '↩ ' : ''}${esc(m.body.slice(0, 90))}${m.body.length > 90 ? '…' : ''}</small></div><span class="v small">${fmtDT(m.created, L)}${u.unread ? ' <span class="nb">' + u.unread + '</span>' : ''}</span></a><form class="inline" method="post" action="${BASE}/admin/chat/${u.id}?delete=1" style="display:flex;justify-content:flex-end;padding:0 10px 8px"><input type="hidden" name="csrf" value="${c}"><button class="sm bad" type="submit" title="${esc(t('chat_delete'))}">✕ ${t('chat_delete')}</button></form>`; }).join('') || `<div class="cell"><div class="t mut" style="font-weight:400">${t('chat_none')}</div></div>`}</div>
${others.length ? `<div class="sh">${t('chat_new')}</div><form class="gt" method="get" action="${BASE}/admin/chat/go"><div class="cell form"><div class="row" style="align-items:flex-end"><div style="flex:1"><select name="u" style="width:100%">${others.map(u => `<option value="${u.id}">${esc(userLabel(u))}</option>`).join('')}</select></div><button class="ok" type="submit">${t('chat_start')}</button></div></div></form>` : ''}`, { nav: 'chat' });
}

// ---------- iwayback.shop/brigitte (13 déc. 2026) : page de présentation animée + admin par compte MyRepoSpace ----------
// Brigitte devient open source (chacun l'héberge) : la page publique présente le projet ; /admin = leo vza seulement,
// identifiants MyRepoSpace vérifiés en lecture seule dans sa base (scrypt « s1$sel$empreinte »).
const MRS_DB = process.env.MRS_DB || '/var/lib/myrepospace/myrepospace.db';
const MRS_ADMINS = (process.env.BRIGITTE_ADMINS || 'leovza').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
function mrsLogin(user, pw) {
  user = String(user || '').trim().toLowerCase(); pw = String(pw || '');
  if (!MRS_ADMINS.includes(user) || pw.length < 1 || pw.length > 200) return false;
  let r = null; try { const d = new DatabaseSync(MRS_DB, { readOnly: true }); r = d.prepare("SELECT username, role, banned, pass FROM users WHERE lower(username)=?").get(user); d.close(); } catch (e) { console.error('connexion MyRepoSpace :', e.message); return false; }
  if (!r || r.role !== 'admin' || r.banned) return false;
  const [v, salt, h] = String(r.pass || '').split('$'); if (v !== 's1' || !salt || !h) return false;
  const got = crypto.scryptSync(pw, Buffer.from(salt, 'hex'), 64), want = Buffer.from(h, 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
const adminUser = () => db.prepare("SELECT * FROM users WHERE role='admin' ORDER BY id LIMIT 1").get();
function adminLoginPage(req, bad) {
  const t = tr(req), en = req.lang === 'en';
  return page(req, 'Admin', `<div class="hero">${LOGO}<div><h1>Brigitte · Admin</h1><p>${en ? 'Sign in with your MyRepoSpace account.' : 'Connecte-toi avec ton compte MyRepoSpace.'}</p></div></div>
${bad ? `<div class="flash">${en ? 'Wrong username or password.' : 'Identifiant ou mot de passe incorrect.'}</div>` : ''}
<form class="gt" method="post" action="${BASE}/admin/login"><div class="cell form">
<label for="u">${en ? 'Username' : 'Identifiant'}</label><input id="u" type="text" name="user" autocomplete="username" autocapitalize="off" required>
<label for="pw">${en ? 'Password' : 'Mot de passe'}</label><input id="pw" type="password" name="pass" autocomplete="current-password" required>
<button class="wide ok" type="submit">${en ? 'Sign in' : 'Se connecter'}</button></div></form>`);
}
function landingPage(req) {
  const en = req.lang === 'en', T = (f, e) => en ? e : f, gh = setting('github_url', '');
  const apps = [['twitter', 'Twitter 5.0.3', T('Fil, mentions, profils, tweets, j’aime, retweets, recherche, tendances, photos, vidéos, messages privés.', 'Timeline, mentions, profiles, tweets, likes, retweets, search, trends, photos, videos, DMs.')],
    ['facebook', 'Facebook 11.0', T('Ton vrai fil d’actualité, j’aime, commentaires, notifications, recherche de personnes et de groupes.', 'Your real news feed, likes, comments, notifications, people and group search.')],
    ['messenger', 'Messenger 2.7.2', T('Toutes tes discussions et l’historique, l’envoi, la réception en direct avec notifications, les groupes.', 'All your chats and history, sending, live receiving with notifications, groups.')]];
  const css = `<style>
.lp{margin:0 -12px}.lp *{box-sizing:border-box}
@-webkit-keyframes up{from{opacity:0;-webkit-transform:translateY(24px)}to{opacity:1;-webkit-transform:none}}@keyframes up{from{opacity:0;transform:translateY(24px)}to{opacity:1;transform:none}}
@-webkit-keyframes float{0%,100%{-webkit-transform:translateY(0)}50%{-webkit-transform:translateY(-10px)}}@keyframes float{0%,100%{transform:translateY(0)}50%{transform:translateY(-10px)}}
@-webkit-keyframes banner{0%,8%{-webkit-transform:translateY(-120%);opacity:0}14%,40%{-webkit-transform:none;opacity:1}48%,100%{-webkit-transform:translateY(-120%);opacity:0}}@keyframes banner{0%,8%{transform:translateY(-120%);opacity:0}14%,40%{transform:none;opacity:1}48%,100%{transform:translateY(-120%);opacity:0}}
@-webkit-keyframes flow{to{background-position:40px 0}}@keyframes flow{to{background-position:40px 0}}
@-webkit-keyframes pulse{0%,100%{box-shadow:0 0 0 0 rgba(76,217,100,.6)}50%{box-shadow:0 0 0 7px rgba(76,217,100,0)}}@keyframes pulse{0%,100%{box-shadow:0 0 0 0 rgba(76,217,100,.6)}50%{box-shadow:0 0 0 7px rgba(76,217,100,0)}}
@-webkit-keyframes dot{0%,80%,100%{opacity:.25}40%{opacity:1}}@keyframes dot{0%,80%,100%{opacity:.25}40%{opacity:1}}
.lp .an{opacity:0;-webkit-animation:up .8s ease forwards;animation:up .8s ease forwards}.lp .d1{-webkit-animation-delay:.15s;animation-delay:.15s}.lp .d2{-webkit-animation-delay:.3s;animation-delay:.3s}.lp .d3{-webkit-animation-delay:.45s;animation-delay:.45s}.lp .d4{-webkit-animation-delay:.6s;animation-delay:.6s}
.lp-hero{display:-webkit-flex;display:flex;-webkit-flex-wrap:wrap;flex-wrap:wrap;-webkit-align-items:center;align-items:center;gap:26px;padding:34px 18px 26px}
.lp-hero .txt{-webkit-flex:1 1 340px;flex:1 1 340px}.lp-hero h1{font-size:44px;line-height:1.05;margin:0 0 10px;letter-spacing:-.02em;color:#2d3642;text-shadow:0 1px 0 #fff}
.lp-hero h1 span{background:linear-gradient(90deg,#1da1f2,#1877f2,#a033ff,#ff5c87);-webkit-background-clip:text;background-clip:text;color:transparent;text-shadow:none}
.lp-hero p{font-size:18px;color:#3d4757;margin:0 0 16px}.lp-cta a{display:inline-block;margin:0 8px 8px 0;padding:11px 18px;border-radius:12px;font-weight:700;text-decoration:none!important}
.lp-cta .p{color:#fff;background:linear-gradient(#5a9df7,#1963cf);border:1px solid #0e4aa3;box-shadow:inset 0 1px 0 rgba(255,255,255,.4),0 2px 6px rgba(0,0,0,.25)}.lp-cta .s{color:#2d3642;background:linear-gradient(#fff,#e3e6ea);border:1px solid #a7aab0}
.lp-phone{-webkit-flex:0 0 230px;flex:0 0 230px;margin:0 auto;-webkit-animation:float 6s ease-in-out infinite;animation:float 6s ease-in-out infinite}
.lp-phone .body{position:relative;width:230px;height:430px;border-radius:36px;background:linear-gradient(#3a3a3c,#111);padding:56px 14px;box-shadow:0 18px 40px rgba(0,0,0,.35),inset 0 0 0 2px #555}
.lp-phone .scr{position:relative;height:100%;border-radius:4px;overflow:hidden;background:linear-gradient(#4b6ea8,#1c2f52);padding:30px 14px}
.lp-phone .grid{display:-webkit-flex;display:flex;-webkit-justify-content:space-around;justify-content:space-around;margin-top:14px}.lp-phone .grid div{text-align:center;color:#fff;font-size:10px;text-shadow:0 1px 1px #000}
.lp-phone .grid img{width:52px;height:52px;border-radius:12px;display:block;margin:0 auto 4px;box-shadow:0 2px 4px rgba(0,0,0,.5)}
.lp-phone .ban{position:absolute;left:0;right:0;top:0;background:rgba(0,0,0,.82);color:#fff;font-size:11px;padding:7px 9px;display:-webkit-flex;display:flex;gap:7px;-webkit-align-items:center;align-items:center;-webkit-animation:banner 7s ease infinite;animation:banner 7s ease infinite}
.lp-phone .ban img{width:20px;height:20px;border-radius:5px}.lp-phone .live{margin-top:22px;text-align:center;color:#dfe9ff;font-size:11px}.lp-phone .live i{display:inline-block;width:8px;height:8px;border-radius:50%;background:#4cd964;margin-right:5px;-webkit-animation:pulse 2s infinite;animation:pulse 2s infinite}
.lp-phone .typing{margin:16px auto 0;width:64px;padding:8px 10px;border-radius:14px;background:#e9e9eb;text-align:center}.lp-phone .typing b{display:inline-block;width:7px;height:7px;margin:0 2px;border-radius:50%;background:#888;-webkit-animation:dot 1.3s infinite;animation:dot 1.3s infinite}.lp-phone .typing b:nth-child(2){-webkit-animation-delay:.2s;animation-delay:.2s}.lp-phone .typing b:nth-child(3){-webkit-animation-delay:.4s;animation-delay:.4s}
.lp-phone .btn0{position:absolute;bottom:12px;left:50%;margin-left:-19px;width:38px;height:38px;border-radius:50%;border:2px solid #555}
.lp h2{font-size:24px;margin:30px 18px 12px;color:#2d3642;text-shadow:0 1px 0 #fff}
.lp-flow{display:-webkit-flex;display:flex;-webkit-flex-wrap:wrap;flex-wrap:wrap;-webkit-align-items:center;align-items:center;-webkit-justify-content:center;justify-content:center;gap:0;padding:6px 12px}
.lp-node{width:190px;text-align:center;background:#fff;border:1px solid #a7aab0;border-radius:14px;padding:14px 10px;box-shadow:0 2px 6px rgba(0,0,0,.12)}.lp-node b{display:block;font-size:15px;margin:6px 0 3px}.lp-node small{color:#6b6f78}.lp-node .ic{font-size:30px}
.lp-link{width:70px;height:6px;border-radius:3px;background:repeating-linear-gradient(90deg,#1963cf 0 12px,transparent 12px 20px);background-size:40px 6px;-webkit-animation:flow 1s linear infinite;animation:flow 1s linear infinite;margin:0 6px}
.lp-apps{display:-webkit-flex;display:flex;-webkit-flex-wrap:wrap;flex-wrap:wrap;gap:14px;padding:0 18px}.lp-app{-webkit-flex:1 1 260px;flex:1 1 260px;background:#fff;border:1px solid #a7aab0;border-radius:14px;padding:16px;box-shadow:0 2px 6px rgba(0,0,0,.12);-webkit-transition:-webkit-transform .2s;transition:transform .2s}
.lp-app:hover{-webkit-transform:translateY(-4px);transform:translateY(-4px)}.lp-app img{width:54px;height:54px;border-radius:12px;float:left;margin:0 12px 6px 0;box-shadow:0 2px 4px rgba(0,0,0,.3)}.lp-app h3{margin:4px 0 4px;font-size:17px}.lp-app p{margin:0;color:#3d4757;font-size:14px;clear:none}
.lp-pow{display:-webkit-flex;display:flex;-webkit-flex-wrap:wrap;flex-wrap:wrap;gap:12px;padding:0 18px}.lp-pow div{-webkit-flex:1 1 200px;flex:1 1 200px;background:linear-gradient(#2c3440,#1b2029);color:#dfe5ee;border-radius:14px;padding:16px;font-size:14px;box-shadow:0 3px 8px rgba(0,0,0,.25)}.lp-pow b{display:block;color:#fff;font-size:16px;margin-bottom:5px}
.lp-code{margin:0 18px;background:#1b2029;color:#b9f6ca;border-radius:12px;padding:14px 16px;font:13px/1.5 Menlo,monospace;overflow-x:auto;white-space:pre}
.lp-foot{text-align:center;color:#6b6f78;font-size:13px;margin:30px 0 10px}
</style>`;
  return page(req, 'Brigitte', css + `<div class="lp">
<section class="lp-hero"><div class="txt"><h1 class="an">Brigitte<br><span>${T('iOS 6 revit.', 'iOS 6 lives again.')}</span></h1>
<p class="an d1">${T('Tes apps d’origine — Twitter, Facebook, Messenger — reconnectées à tes vrais comptes d’aujourd’hui, sur ton vieil iPhone. Sans modifier les apps : un tweak et ton propre serveur.', 'The original apps — Twitter, Facebook, Messenger — reconnected to your real accounts of today, on your old iPhone. Without modifying the apps: one tweak and your own server.')}</p>
<div class="lp-cta an d2">${gh ? `<a class="p" href="${esc(gh)}">${T('Code source sur GitHub', 'Source code on GitHub')}</a>` : `<a class="p" href="#install">${T('L’installer chez soi', 'Host it yourself')}</a>`}<a class="s" href="#comment">${T('Comment ça marche', 'How it works')}</a></div></div>
<div class="lp-phone an d3"><div class="body"><div class="scr"><div class="ban"><img src="${BASE}/app/messenger.png" alt=""><span><b>Messenger</b> — Alex : ${T('on se voit ce soir ?', 'see you tonight?')}</span></div>
<div class="grid"><div><img src="${BASE}/app/twitter.png" alt="">Twitter</div><div><img src="${BASE}/app/facebook.png" alt="">Facebook</div></div><div class="grid"><div><img src="${BASE}/app/messenger.png" alt="">Messenger</div></div>
<div class="typing"><b></b><b></b><b></b></div><div class="live"><i></i>${T('connecté en direct', 'connected live')}</div></div><div class="btn0"></div></div></div></section>
<h2 id="comment" class="an d1">${T('Comment ça marche', 'How it works')}</h2>
<div class="lp-flow an d2"><div class="lp-node"><div class="ic">📱</div><b>${T('Ton iPhone iOS 6', 'Your iOS 6 iPhone')}</b><small>${T('apps d’origine + tweak Brigitte', 'original apps + Brigitte tweak')}</small></div><div class="lp-link"></div>
<div class="lp-node"><div class="ic">🧠</div><b>Brigitte</b><small>${T('ton serveur traduit l’API de 2014 en web de 2026', 'your server translates the 2014 API into the 2026 web')}</small></div><div class="lp-link"></div>
<div class="lp-node"><div class="ic">🌍</div><b>x.com · facebook.com · messenger.com</b><small>${T('tes vrais comptes', 'your real accounts')}</small></div></div>
<h2 class="an d2">${T('Ce qui marche déjà', 'What already works')}</h2>
<div class="lp-apps">${apps.map(([k, n, d], i) => `<div class="lp-app an d${i + 2}"><img src="${BASE}/app/${k}.png" alt=""><h3>${n}</h3><p>${d}</p></div>`).join('')}</div>
<h2 class="an d3">${T('Sous le capot', 'Under the hood')}</h2>
<div class="lp-pow an d3"><div><b>${T('Les vraies apps, intactes', 'The real apps, untouched')}</b>${T('Les IPA d’origine ne sont pas modifiées : un tweak redirige leurs requêtes vers ton serveur.', 'The original IPAs are not modified: a tweak redirects their requests to your server.')}</div>
<div><b>${T('Protocoles de 2014 ressuscités', '2014 protocols brought back')}</b>${T('API v1.1 de Twitter, GraphQL et FQL de Facebook 11.0, synchro de Messenger : Brigitte les parle tous.', 'Twitter API v1.1, Facebook 11.0 GraphQL and FQL, Messenger sync: Brigitte speaks them all.')}</div>
<div><b>${T('Un navigateur par compte', 'One browser per account')}</b>${T('Chaque bridge pilote un Chromium sans écran sur le web d’aujourd’hui, chiffrement de bout en bout compris.', 'Each bridge drives a headless Chromium on today’s web, end-to-end encryption included.')}</div>
<div><b>${T('Temps réel et notifications', 'Real time and notifications')}</b>${T('Un message arrive sur messenger.com : ton iPhone sonne une seconde plus tard.', 'A message lands on messenger.com: your iPhone rings a second later.')}</div>
<div><b>${T('Chez toi, à toi', 'At home, yours')}</b>${T('Tes cookies et tes messages ne quittent jamais ta machine. Mises à jour signées.', 'Your cookies and messages never leave your machine. Signed updates.')}</div></div>
<h2 id="install" class="an d3">${T('L’installer chez soi', 'Host it yourself')}</h2>
<div class="lp-code an d4">${esc(gh ? `git clone ${gh}.git\ncd ${gh.replace(/\/+$/, '').split('/').pop()}\n` : '# ' + T('code source bientôt sur GitHub', 'source code coming soon on GitHub') + '\n')}docker compose up -d --build
# → http://${T('IP-de-ta-machine', 'your-machine-ip')}:8484/brigitte</div>
<p class="lp-foot">${T('Brigitte, par leo vza — open source, licence MIT. Projet non officiel, sans lien avec X Corp. ni Meta.', 'Brigitte, by leo vza — open source, MIT license. Unofficial project, not affiliated with X Corp. or Meta.')} · <a href="${BASE}/admin">Admin</a></p></div>`);
}

// ---------- auto-hébergé : création du compte, accueil, serveur, mises à jour, Facebook ----------
function setupPage(req) {
  const t = tr(req);
  return page(req, t('sh_setup_t'), `<div class="hero">${LOGO}<div><h1>Brigitte</h1><p>${t('sh_setup_d')}</p></div></div>
<form class="gt" method="post" action="${BASE}/setup"><div class="cell form"><p class="small mut" style="margin:0 0 8px">${t('sh_setup_how')}</p><button class="wide" type="submit">${t('sh_setup_btn')}</button></div></form>`);
}
function selfHomePage(req) {
  const t = tr(req);
  return page(req, 'Brigitte', `<div class="hero">${LOGO}<div><h1>Brigitte</h1><p>${t('sh_home_d')}</p></div></div>
<form class="gt" method="post" action="${BASE}/login"><div class="cell form"><label for="c">${t('access_code')}</label><input id="c" class="code" type="text" name="code" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" placeholder="XXXX-XXXX" required><button class="wide ok" type="submit">${t('do_login')}</button></div></form>
<p class="foot-note">${t('sh_lost')}</p>`);
}
function serverCard(req) {
  if (!SELFHOST) return '';
  const t = tr(req), url = `${PUBLIC_URL}${BASE}`, local = /\/\/(127\.|localhost|172\.1[6-9]\.|172\.2\d\.|172\.3[01]\.)/.test(PUBLIC_URL);
  const welcome = req.query.get('welcome');
  return `${welcome && /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(welcome) ? `<div class="trial"><b>${t('sh_code_t')}</b> <code style="font-size:18px">${esc(welcome)}</code> <small>${t('sh_code_d')}</small></div>` : ''}
<div class="sh">${t('sh_server_t')}</div>
<div class="gt"><div class="cell"><div class="t">${t('sh_addr')} <small>${t('sh_addr_d')}</small></div><span class="v"><code>${esc(url)}</code></span></div>
<div class="cell"><div class="t">${t('sh_cydia')} <small>${t('sh_cydia_d')}</small></div><span class="v"><code>${esc(url)}/</code></span></div>
${local ? `<div class="cell"><div class="t" style="color:#b3120f">${t('sh_local')} <small>${t('sh_local_d')}</small></div></div>` : ''}
<div class="cell"><div class="t" style="font-weight:400"><ol class="steps" style="margin:0;padding-left:18px"><li>${t('sh_step1', esc(url) + '/')}</li><li>${t('sh_step2', esc(url))}</li><li>${t('sh_step3')}</li></ol></div></div></div>`;
}
async function fbIpaUpload(req, res, s) {
  const user = s ? db.prepare('SELECT * FROM users WHERE id=?').get(s.user_id) : null;
  if (!user || user.role !== 'admin') { req.resume(); return redirect(res, '/'); }
  const ct = String(req.headers['content-type'] || ''), bnd = (/boundary="?([^";]+)"?/i.exec(ct) || [])[1];
  const chunks = []; let n = 0, tooBig = false;
  await new Promise(ok => { req.on('data', c => { n += c.length; if (n > 300 << 20) { tooBig = true; req.destroy(); ok(); } else chunks.push(c); }); req.on('end', ok); req.on('error', ok); });
  const back = m => redirect(res, '/admin/facebook', m);
  if (tooBig || !bnd) return back({ m: 'sh_fb_bad' });
  const body = Buffer.concat(chunks), sep = Buffer.from('--' + bnd); let csrf = '', file = null;
  for (let i = body.indexOf(sep); i >= 0;) {
    const next = body.indexOf(sep, i + sep.length); if (next < 0) break;
    const part = body.subarray(i + sep.length + 2, next - 2), h = part.indexOf('\r\n\r\n'); const head = part.subarray(0, h).toString();
    if (/name="csrf"/.test(head)) csrf = part.subarray(h + 4).toString().trim(); else if (/name="ipa"/.test(head)) file = part.subarray(h + 4);
    i = next;
  }
  if (csrf !== s.csrf) return back({ m: 'csrf' });
  if (!file || !file.length) return back({ m: 'sh_fb_bad' });
  try { const r = require('./fbsetup').install(file, FBQ_DIR); console.log('Facebook : IPA installée,', r.ids, 'requêtes'); return redirect(res, '/admin/facebook', { m: 'sh_fb_ok', ok: '1' }); }
  catch (e) { return redirect(res, '/admin/facebook', { m: 'sh_fb_err', err: e.message.slice(0, 200) }); }
}
function updatePage(req) {
  const t = tr(req), c = req.csrf, L = req.lang;
  if (!SELFHOST) { // serveur officiel : publication
    const h = UPD.published();
    const err = req.query.get('err');
    return page(req, t('up_t'), `<h1>${t('up_t')}</h1>${err ? `<div class="flash">${esc(err)}</div>` : ''}<p class="small mut" style="margin-top:-6px">${t('up_pub_d')}</p>
<form class="gt" method="post" action="${BASE}/admin/update"><input type="hidden" name="csrf" value="${c}"><div class="cell form">
<label for="v">${t('up_ver')}</label><input id="v" name="version" required pattern="\\d+\\.\\d+\\.\\d+" placeholder="${esc(h[0] ? h[0].version.replace(/\d+$/, x => +x + 1) : '1.0.0')}">
<label for="n">${t('up_notes')}</label><textarea id="n" name="notes" rows="5" maxlength="2000"></textarea>
<button class="wide" type="submit">${t('up_pub_btn')}</button></div></form>
<div class="sh">${t('up_hist')}</div><div class="gt">${h.length ? h.map(x => `<div class="cell"><div class="t">${esc(x.version)} <small>${fmtDT(x.date, L)} · ${Math.round(x.size / 1024)} Ko · ${esc((x.notes || '').slice(0, 160))}</small></div></div>`).join('') : `<div class="cell"><div class="t" style="font-weight:400">${t('up_none')}</div></div>`}</div>
<p class="foot-note">${t('up_key')} <code style="font-size:10px">${esc(UPD.publicKeyPem().replace(/-----[^-]+-----|\n/g, ''))}</code></p>`, { nav: 'admin' });
  }
  const st = UPD.status(), auto = setting('auto_update', '1') === '1', err = req.query.get('err');
  return page(req, t('up_t'), `<h1>${t('up_t')}</h1>${err ? `<div class="flash">${esc(err)}</div>` : ''}
<div class="gt"><div class="cell"><div class="t">${t('up_cur')}</div><span class="v">${esc(st.current)}</span></div>
<div class="cell"><div class="t">${t('up_last')} <small>${st.checked ? fmtDT(st.checked, L) : '—'}${st.error ? ' · ' + esc(st.error) : ''}</small></div><span class="v">${esc(st.latest || '—')}</span></div>
${st.newer ? `<div class="cell form"><p style="margin:0 0 6px"><b>${t('up_new', esc(st.latest))}</b></p><p class="small" style="white-space:pre-line;margin:0 0 8px">${esc(st.notes || '')}</p>
<form method="post" action="${BASE}/admin/update"><input type="hidden" name="csrf" value="${c}"><input type="hidden" name="do" value="install"><button class="wide" type="submit">${t('up_install')}</button></form></div>`
    : `<div class="cell"><div class="t" style="font-weight:400">${st.latest ? t('up_ok') : t('up_unknown')}</div><form class="inline" method="post" action="${BASE}/admin/update"><input type="hidden" name="csrf" value="${c}"><input type="hidden" name="do" value="check"><button class="sm sec" type="submit">${t('up_check')}</button></form></div>`}
<div class="cell"><div class="t">${t('up_auto')} <small>${t('up_auto_d')}</small></div><form class="inline" method="post" action="${BASE}/admin/update"><input type="hidden" name="csrf" value="${c}"><input type="hidden" name="do" value="${auto ? 'auto_off' : 'auto_on'}"><button class="sm ${auto ? 'sec' : ''}" type="submit">${auto ? t('up_auto_on') : t('up_auto_off')}</button></form></div></div>
<p class="foot-note">${t('up_sig')}</p>`, { nav: 'admin' });
}
function fbPage(req) {
  const t = tr(req), ok = require('./fbsetup').ready(FBQ_DIR), err = req.query.get('err');
  return page(req, t('sh_fb_t'), `<h1>${t('sh_fb_t')}</h1><p class="small mut" style="margin-top:-6px">${t('sh_fb_d')}</p>
${err ? `<div class="flash">${esc(err)}</div>` : ''}
<div class="gt"><div class="cell"><div class="t">${t('sh_fb_state')}</div><span class="pill ${ok ? 'g' : 'n'}">${ok ? t('sh_fb_ready') : t('sh_fb_missing')}</span></div>
<form class="cell form" method="post" action="${BASE}/admin/facebook" enctype="multipart/form-data"><input type="hidden" name="csrf" value="${req.csrf}">
<label for="ipa">${t('sh_fb_file')}</label><input id="ipa" type="file" name="ipa" accept=".ipa" required><button class="wide" type="submit">${t('sh_fb_btn')}</button>
<p class="small mut" style="margin:6px 0 0">${t('sh_fb_priv')}</p></form></div>`, { nav: 'admin' });
}

function panelPage(req) {
  const t = tr(req), u = req.user, L = req.lang;
  const bridges = db.prepare('SELECT * FROM bridges WHERE user_id=? ORDER BY created').all(u.id).filter(b => APPS[b.app]);
  const devices = db.prepare('SELECT * FROM devices WHERE user_id=? ORDER BY created DESC').all(u.id);
  const have = new Set(bridges.map(b => b.app));
  return page(req, t('nav_panel'), `<h1>${SELFHOST ? 'Brigitte' : t('hello', esc(u.username))}</h1>
${serverCard(req)}${SELFHOST ? '' : `<div class="sh">${t('plan')}</div>`}
${SELFHOST ? '' : `<div class="gt"><div class="cell"><div class="t">${t('plan_name')} <small>${t('plan_desc')}</small></div><span class="pill g">${t('beta_tester')}</span></div>
<div class="cell"><div class="t">${t('payment')} <small>${t('payment_desc')}</small></div><span class="v mut">${t('disabled')}</span></div></div>`}
<div class="sh">${t('my_bridges')}</div>
${bridges.length ? `<div class="gt">${bridges.map(b => `<a class="cell" href="${BASE}/panel/bridge/${b.client_id}">${appIcon(b.app, 40)}<div class="t">${esc(APPS[b.app].name)} <small>Bridge ${esc(b.client_id)}${b.account ? ' · @' + esc(b.account) : ''}</small></div>${bridgeStatus(req, b)}</a>`).join('')}</div>`
    : `<div class="gt"><div class="cell"><div class="t mut" style="font-weight:400">${t('no_bridge')}</div></div></div>`}
${fbTutorial(req, bridges)}
${SELFHOST ? '' : `<div class="gt" style="margin-top:14px"><a class="cell" href="${BASE}/panel/chat"><div class="t">💬 ${t('chat_panel_t')} <small>${t('chat_panel_d')}</small></div><span class="v">${unreadUser(u.id) ? `<span class="nb">${unreadUser(u.id)}</span>` : '›'}</span></a></div>`}
<h1 style="font-size:20px;margin-top:28px">${t('add_bridge')}</h1>
${u.role === 'admin' ? '' : `<p class="small mut" style="margin:-4px 4px 8px">${t('one_engine')}</p>`}
${catalogTiles(req, have)}
<div class="sh">${t('my_iphones')}</div>
<div class="gt">${devices.length ? devices.map(d => `<div class="cell"><div class="t">${esc(d.name || 'iPhone')} <small>${t('dev_added', fmtDate(d.created, L), fmtDT(d.last_seen, L))}</small></div><form class="inline" method="post" action="${BASE}/panel/device/revoke"><input type="hidden" name="csrf" value="${req.csrf}"><input type="hidden" name="token" value="${esc(d.token)}"><button class="sm bad" type="submit">${t('revoke')}</button></form></div>`).join('')
    : `<div class="cell"><div class="t" style="font-weight:400">${t('no_device')} <small>${t('no_device_d')}</small></div></div>`}</div>
<div class="sh">${t('my_account')}</div>
<div class="gt"><div class="cell"><div class="t">${t('email')}</div><span class="v">${esc(u.email || '—')}</span></div><div class="cell"><div class="t">${t('member_since')}</div><span class="v">${fmtDate(u.created, L)}</span></div>
</div>`, { nav: 'panel' });
}

function bridgePage(req, b, st = { state: 'idle' }) {
  const t = tr(req), L = req.lang, a = APPS[b.app]; const url = `${PUBLIC_URL}${BASE}/client/${b.client_id}`;
  const acc = a.account || a.name;
  return page(req, a.name, `<div class="hero" style="margin-top:18px">${appIcon(b.app, 72)}<div><h1>${esc(a.name)}</h1><p>${t('bridge_hdr', esc(b.client_id), fmtDate(b.created, L))} · ${bridgeStatus(req, b)}</p></div></div>
<div class="sh">${t('bridge_ids')}</div>
<div class="well"><dl><dt>${t('address')}</dt><dd>${esc(url)}</dd><dt>${t('client')}</dt><dd>${esc(b.client_id)}</dd><dt>${t('token')}</dt><dd><details class="rev"><summary>••••••••••••  ${t('show')}</summary>${esc(b.token)}</details></dd><dt>${t('ios_app')}</dt><dd>${esc(a.bundle)}</dd></dl></div>
<p class="foot-note">${t('ids_note')}</p>
<div class="sh">${esc(t('account_of', acc))}</div>
${b.secret ? `<div class="gt"><div class="cell"><div class="t">${FBA(b.app) ? (b.app === 'messenger' ? 'Messenger · ' : 'Facebook · ') + esc(b.account) : '@' + esc(b.account)} <small>${t('connected_on', fmtDT(b.connected, L))}</small></div><span class="pill g">${t('connected')}</span></div>
<div class="cell"><div class="t">${t('disconnect_t')} <small>${t('disconnect_d')}</small></div><form class="inline" method="post" action="${BASE}/panel/bridge/${b.client_id}/disconnect"><input type="hidden" name="csrf" value="${req.csrf}"><button class="sm bad" type="submit">${t('disconnect')}</button></form></div></div>`
    : `<form class="gt" method="post" action="${BASE}/panel/bridge/${b.client_id}/connect"><div class="cell form"><input type="hidden" name="csrf" value="${req.csrf}">
${FBA(b.app) ? `<p class="small mut" style="margin:0 0 6px">${t('fb_cookies_help')}</p>
<label for="cu">c_user</label><input id="cu" type="text" name="c_user" pattern="[0-9]{5,20}" inputmode="numeric" autocomplete="off" required>
<label for="xs">xs</label><input id="xs" type="password" name="xs" minlength="10" maxlength="400" autocomplete="off" required>
<label for="dt">datr <small>${t('optional')}</small></label><input id="dt" type="password" name="datr" maxlength="100" autocomplete="off">` : `<p class="small mut" style="margin:0 0 6px">${t('cookies_help')}</p>
<label for="h">${t('your_at')}</label><input id="h" type="text" name="account" pattern="[A-Za-z0-9_]{1,15}" autocapitalize="off" autocomplete="off" required>
<label for="tk">auth_token</label><input id="tk" type="password" name="auth_token" pattern="[A-Fa-f0-9]{20,80}" autocomplete="off" required>
<label for="c">ct0</label><input id="c" type="password" name="ct0" pattern="[A-Fa-f0-9]{20,200}" autocomplete="off" required>`}
<button class="wide" type="submit">${t('connect_acc')}</button></div></form>`}
${b.app === 'messenger' && b.secret ? `<div class="sh">${t('pin_t')}</div>
<form class="gt" method="post" action="${BASE}/panel/bridge/${b.client_id}/pin" autocomplete="off"><div class="cell form"><input type="hidden" name="csrf" value="${req.csrf}">
<p class="small mut" style="margin:0 0 6px">${t('pin_d')}</p>
<label for="pin">${t('pin_label')}</label><input id="pin" name="pin" type="password" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" minlength="6" autocomplete="off" required>
<button class="wide" type="submit">${t('pin_btn')}</button><p class="small mut" style="margin:6px 0 0">${t('pin_priv')}</p></div></form>` : ''}
${engineBlock(req, b, st)}
<div class="sh">${t('security')}</div>
<div class="gt"><div class="cell"><div class="t">${t('regen')} <small>${t('regen_d')}</small></div><form class="inline" method="post" action="${BASE}/panel/bridge/${b.client_id}/token"><input type="hidden" name="csrf" value="${req.csrf}"><button class="sm sec" type="submit">${t('regen_b')}</button></form></div>
<div class="cell"><div class="t">${t('del_bridge')} <small>${t('del_bridge_d')}</small></div><form class="inline" method="post" action="${BASE}/panel/bridge/${b.client_id}/delete"><input type="hidden" name="csrf" value="${req.csrf}"><button class="sm bad" type="submit">${t('delete')}</button></form></div></div>
<p class="foot-note"><a href="${BASE}/panel">${t('back_panel')}</a></p>`, { nav: 'panel' });
}

function passwordPage(req) {
  const t = tr(req);
  return page(req, t('t_pw'), `<div class="narrow"><h1>${t('t_pw')}</h1><form class="gt" method="post" action="${BASE}/panel/password"><div class="cell form"><input type="hidden" name="csrf" value="${req.csrf}">
<label for="o">${t('pw_current')}</label><input id="o" type="password" name="old" autocomplete="current-password" required>
<label for="n">${t('pw_new')}</label><input id="n" type="password" name="password" minlength="8" autocomplete="new-password" required>
<label for="n2">${t('pw_confirm')}</label><input id="n2" type="password" name="password2" minlength="8" autocomplete="new-password" required>
<button class="wide" type="submit">${t('save')}</button></div></form><p class="foot-note"><a href="${BASE}/panel">${t('back_panel')}</a></p></div>`, { nav: 'panel' });
}

// mémoire en direct : service Brigitte (budget = memory.high, plafond = memory.max), moteurs, serveur entier
function memJson() {
  const m = ENG.mem(); let mi = {};
  try { mi = Object.fromEntries(fs.readFileSync('/proc/meminfo', 'utf8').split('\n').filter(Boolean).map(l => { const [k, v] = l.split(':'); return [k, parseInt(v, 10) * 1024]; })); } catch { }
  const sys = { total: mi.MemTotal, avail: mi.MemAvailable, swapTotal: mi.SwapTotal, swapFree: mi.SwapFree };
  if (!m) return { at: now(), sys, svc: null, engines: [] };
  const engines = m.engines.map(e => {
    const b = db.prepare('SELECT b.app, u.username, u.beta_code FROM bridges b LEFT JOIN users u ON u.id=b.user_id WHERE b.client_id=?').get(e.cid);
    const note = b && b.beta_code ? (db.prepare('SELECT note FROM beta_codes WHERE code=?').get(b.beta_code) || {}).note : '';
    return { ...e, app: b ? (APPS[b.app] ? APPS[b.app].name : b.app) : '?', who: b ? (b.username || '?') + (note ? ' · ' + note : '') : 'bridge supprimé' };
  }).sort((a, b) => (b.cur || 0) - (a.cur || 0));
  return { at: now(), sys, svc: { total: m.total, high: m.high, max: m.max, peak: m.peak, swap: m.swap, panel: m.panel }, engines };
}
function logsIndexPage(req) {
  const t = tr(req), L = req.lang;
  const rows = db.prepare('SELECT b.*, u.username, u.beta_code FROM bridges b LEFT JOIN users u ON u.id=b.user_id ORDER BY b.created DESC').all();
  const known = new Set(rows.map(b => b.client_id));
  const orphan = LOGS.list().filter(c => !known.has(c));
  const line = (cid, b) => { const i = LOGS.info(cid); return `<a class="cell" href="${BASE}/admin/logs/${cid}">${b ? appIcon(b.app, 32) : ''}<div class="t">${b ? esc(APPS[b.app] ? APPS[b.app].name : b.app) + ' · ' + esc(b.username || '?') : esc(cid) + ' (bridge supprimé)'} <small>Bridge ${esc(cid)}${i.device ? ' · ' + esc(i.device.model || '') + ' iOS ' + esc(i.device.ios || '?') + ' · tweak ' + esc(i.device.tweak || '?') : ''}</small></div><span class="v small">${i.last ? fmtDT(i.last, L) : '—'}${i.crashes ? ` · <b style="color:#c33">${i.crashes} ✕</b>` : ''}</span></a>`; };
  return page(req, t('logs_t'), `<h1>${t('logs_t')}</h1><div class="gt">${rows.map(b => line(b.client_id, b)).join('') || `<div class="cell"><div class="t mut">${t('logs_none')}</div></div>`}${orphan.map(c => line(c, null)).join('')}</div>
<p class="foot-note"><a href="${BASE}/admin">◂ Admin</a></p>`, { nav: 'admin' });
}
function logsPage(req, cid, b) {
  const t = tr(req), L = req.lang, i = LOGS.info(cid);
  const pre = s => `<pre style="white-space:pre-wrap;word-break:break-all;font-size:11px;max-height:420px;overflow:auto;background:#fff;border:1px solid #ccd;border-radius:6px;padding:8px;margin:4px">${esc(s || '—')}</pre>`;
  const crashes = LOGS.crashes(cid, 6);
  return page(req, t('logs_t'), `<h1>${t('logs_t')} · ${b ? esc(APPS[b.app] ? APPS[b.app].name : b.app) + ' · ' + esc(db.prepare('SELECT username FROM users WHERE id=?').get(b.user_id)?.username || '?') : esc(cid)}</h1>
<p class="small"><a href="${BASE}/admin/logs/${cid}.txt">⇩ Tout télécharger (.txt)</a> · <a href="${BASE}/admin/logs">◂ ${t('logs_t')}</a></p>
<div class="sh">${t('logs_dev')}</div>${i.device ? `<div class="well"><dl>${Object.entries(i.device).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(typeof v === 'object' ? JSON.stringify(v) : v)}</dd>`).join('')}<dt>${t('logs_last')}</dt><dd>${fmtDT(i.last, L)}</dd></dl></div>` : `<p class="mut small">${t('logs_none')}</p>`}
<div class="sh">${t('logs_crash')} (${i.crashes})</div>${crashes.length ? crashes.map(c => `<details style="margin:4px"><summary class="small" style="cursor:pointer;color:#a22">${esc(c.name)}</summary>${pre(c.text)}</details>`).join('') : `<p class="mut small">—</p>`}
<div class="sh">${t('logs_tweak')}</div>${pre(LOGS.tail(cid, 'tweak.log', 250))}
<div class="sh">${t('logs_access')}</div>${pre(LOGS.tail(cid, 'access.log', 250))}
<div class="sh">${t('logs_engine')}</div>${pre(ENG.logTail(cid, 200))}`, { nav: 'admin' });
}

function waitlistBlock(req) {
  const t = tr(req), L = req.lang, c = req.csrf;
  const rows = db.prepare('SELECT * FROM waitlist ORDER BY (code IS NOT NULL), created DESC').all();
  const used = new Set(db.prepare('SELECT beta_code FROM users WHERE beta_code IS NOT NULL').all().map(r => r.beta_code));
  const mail = w => { const fr = w.lang !== 'en';
    const sub = fr ? 'Ton code pour la bêta de Brigitte' : 'Your code for the Brigitte beta';
    const body = fr ? `Salut,\n\nTu t'étais inscrit·e pour tester Brigitte : voici ton code d'accès, valable pour une personne :\n\n${w.code}\n\nConnecte-toi avec sur http://iwayback.shop/brigitte/ : un tutoriel t'attend dans ton panel. Pour l'iPhone, ajoute la source Cydia http://iwayback.shop/brigitte/ et installe Brigitte.\n\nMerci de tester, et dis-moi ce qui coince !\n\nleo vza`
      : `Hi,\n\nYou signed up to test Brigitte: here is your access code, valid for one person:\n\n${w.code}\n\nLog in with it at http://iwayback.shop/brigitte/ : a tutorial is waiting in your panel. On the iPhone, add the Cydia source http://iwayback.shop/brigitte/ and install Brigitte.\n\nThanks for testing, and tell me what breaks!\n\nleo vza`;
    return `mailto:${encodeURIComponent(w.email)}?subject=${encodeURIComponent(sub)}&body=${encodeURIComponent(body)}`; };
  const btn = (act, w, label, cls) => `<form class="inline" method="post" action="${BASE}/admin/waitlist/${act}"><input type="hidden" name="csrf" value="${c}"><input type="hidden" name="id" value="${w.id}"><button class="sm ${cls}" type="submit">${label}</button></form>`;
  const wait = rows.filter(w => !w.code).length;
  return `<!--email_off--><div class="sh" id="wl">${t('wl_admin', wait, rows.length)}</div>
${rows.length ? `<div class="gt"><table class="tbl"><tr><th>${t('email')}</th><th>${t('wl_note')}</th><th>${t('c_created')}</th><th>${t('c_code')}</th><th></th></tr>${rows.map(w => `<tr><td><a href="mailto:${esc(w.email)}">${esc(w.email)}</a> <small class="mut">${esc((w.lang || 'fr').toUpperCase())}</small></td><td class="small">${esc(w.note || '')}</td><td class="small">${fmtDT(w.created, L)}</td>
<td>${w.code ? `<code>${esc(w.code)}</code>${used.has(w.code) ? ` <span class="pill g">${t('wl_used')}</span>` : ''}<br><small class="${w.mailed ? '' : 'mut'}">${w.mailed ? '✓ ' + t('wl_mailed', fmtDT(w.mailed, L)) : w.mail_err ? '<span style="color:#c33">✕ ' + esc(w.mail_err) + '</span>' : ''}</small>` : '—'}</td>
<td style="text-align:right;white-space:nowrap">${w.code ? btn('invite', w, '↻ ' + t('wl_resend'), 'sec') + ` <a class="btn sm sec" href="${esc(mail(w))}" title="${esc(t('wl_mail_d'))}">✉</a>` : btn('invite', w, t('wl_invite'), 'ok')} ${btn('delete', w, '✕', 'bad')}</td></tr>`).join('')}</table></div>
<p class="foot-note">${t('wl_help')}</p>` : `<div class="gt"><div class="cell"><div class="t mut" style="font-weight:400">${t('wl_none')}</div></div></div>`}<!--/email_off-->`;
}

function adminPage(req) {
  const t = tr(req), L = req.lang;
  const codes = db.prepare('SELECT * FROM beta_codes ORDER BY created DESC').all();
  const users = db.prepare('SELECT u.*, (SELECT COUNT(*) FROM bridges b WHERE b.user_id=u.id) nb FROM users u ORDER BY created DESC').all();
  const regOpen = setting('registration', '0') === '1';
  const c = req.csrf;
  return page(req, t('nav_admin'), `<h1>${t('admin_t')}</h1>
<p><a class="btn sm" href="${BASE}/admin/logs">📋 ${t('logs_t')}</a> <a class="btn sm" href="${BASE}/admin/memory">📊 ${t('mem_t')}</a> <a class="btn sm" href="${BASE}/admin/repo">📦 ${t('rs_t')}</a> <a class="btn sm" href="${BASE}/admin/update">⬆️ ${t('up_t')}</a>${SELFHOST ? ` <a class="btn sm" href="${BASE}/admin/facebook">📘 ${t('sh_fb_t')}</a>` : ''}</p>
${SELFHOST ? '' : `<div class="sh">${t('signups')}</div>
<div class="gt"><div class="cell"><div class="t">${t('pub_signups')} <small>${t('pub_signups_d')}</small></div><span class="sw ${regOpen ? 'on' : 'off'}">${regOpen ? t('yes') : t('no')}</span>
<form class="inline" method="post" action="${BASE}/admin/registration"><input type="hidden" name="csrf" value="${c}"><input type="hidden" name="open" value="${regOpen ? '0' : '1'}"><button class="sm sec" type="submit">${regOpen ? t('close') : t('open')}</button></form></div></div>
${waitlistBlock(req)}
<div class="sh">${t('codes')}</div>
<form class="gt" method="post" action="${BASE}/admin/codes"><div class="cell form"><input type="hidden" name="csrf" value="${c}"><div class="row" style="align-items:flex-end">
<div style="flex:2;min-width:180px"><label for="n">${t('note')}</label><input id="n" type="text" name="note" maxlength="80"></div>
<div style="flex:1;min-width:90px"><label for="m">${t('uses')}</label><input id="m" type="number" name="max_uses" value="1" min="1" max="500"></div>
<div style="flex:1;min-width:90px"><label for="q">${t('count')}</label><input id="q" type="number" name="count" value="1" min="1" max="50"></div>
<button type="submit" class="ok">${t('generate')}</button></div></div></form>
${codes.length ? `<div class="gt" style="margin-top:10px"><table class="tbl"><tr><th>${t('c_code')}</th><th>${t('c_note')}</th><th>${t('c_used')}</th><th>${t('c_created')}</th><th></th></tr>${codes.map(k => `<tr><td><code>${esc(k.code)}</code></td><td>${esc(k.note || '')}</td><td>${k.uses} / ${k.max_uses} ${k.disabled ? `<span class="pill r">${t('c_off')}</span>` : k.uses >= k.max_uses ? `<span class="pill n">${t('c_out')}</span>` : `<span class="pill g">${t('c_on')}</span>`}</td><td>${fmtDate(k.created, L)}</td><td style="text-align:right;white-space:nowrap">
<form class="inline" method="post" action="${BASE}/admin/codes/toggle"><input type="hidden" name="csrf" value="${c}"><input type="hidden" name="code" value="${esc(k.code)}"><button class="sm sec" type="submit">${k.disabled ? t('enable') : t('disable')}</button></form>
<form class="inline" method="post" action="${BASE}/admin/codes/delete"><input type="hidden" name="csrf" value="${c}"><input type="hidden" name="code" value="${esc(k.code)}"><button class="sm bad" type="submit">✕</button></form></td></tr>`).join('')}</table></div>` : ''}
<p class="foot-note">${t('invite')} ${esc(PUBLIC_URL.replace(/^http:/, 'https:'))}${BASE}/inscription?code=CODE</p>`}
<div class="sh">${t('engines')}${SELFHOST ? '' : ' · ' + (() => { const q = qState({ id: 0, role: 'user' }); return t('q_slots', q.busy, Q_SLOTS, q.waiting); })()}</div>
<div class="gt">${(() => { const r = ENG.running(); if (!ENG.available()) return `<div class="cell"><div class="t">${t('eng_na')}</div></div>`; if (!r.length) return `<div class="cell"><div class="t" style="font-weight:400">${t('eng_none')}</div></div>`;
  return `<table class="tbl"><tr><th>Bridge</th><th>${t('eng_state')}</th><th>Port</th><th>${t('eng_since_h')}</th><th>${t('eng_use_h')}</th><th>${t('eng_restarts')}</th></tr>${r.map(e => `<tr><td><code>${esc(e.cid)}</code></td><td>${esc(e.state)}${e.why ? ' · ' + esc(e.why) : ''}</td><td>${e.port}</td><td>${fmtDT(e.since, L)}</td><td>${fmtDT(e.lastUse, L)}</td><td>${e.restarts}</td></tr>`).join('')}</table>`; })()}</div>
${SELFHOST ? '' : `<div class="sh">${t('members', users.length)}</div>
<div class="gt"><table class="tbl"><tr><th>${t('u_user')}</th><th>${t('trial_col')}</th><th>${t('u_bridges')}</th><th>${t('c_code')}</th><th>${t('u_signed')}</th><th>${t('u_last')}</th><th></th></tr>${users.map(x => `<tr><td><b>${esc(x.username)}</b> ${x.role === 'admin' ? '<span class="pill b">admin</span>' : ''}</td><td class="small" style="white-space:nowrap">${x.role === 'admin' ? 'H24' : expired(x) ? `<span style="color:#c33">${t('trial_ended')}</span>` : (() => { const q = qState(x); return `<b>${leftTxt(q.used, L)}</b> / ${leftTxt(Q_DAY, L)}${q.running ? ' <span class="pill g">' + t('q_a_run') + '</span>' : q.pos ? ' <span class="pill n">' + t('q_a_pos', q.pos) + '</span>' : q.left <= 0 ? ' <span class="pill r">' + t('q_a_done') + '</span>' : ''}`; })()}${x.role === 'admin' ? '' : ` <form class="inline" method="post" action="${BASE}/admin/users/trial"><input type="hidden" name="csrf" value="${c}"><input type="hidden" name="id" value="${x.id}">${expired(x) ? `<button class="sm sec" name="do" value="revive" type="submit">${t('q_a_revive')}</button>` : `<button class="sm sec" name="do" value="reset" type="submit" title="${esc(t('q_a_reset_d'))}">${t('q_a_reset')}</button> <button class="sm bad" name="do" value="end" type="submit">${t('trial_end')}</button>`}</form>`}</td><td>${x.nb}</td><td>${esc(x.beta_code || '—')}</td><td>${fmtDate(x.created, L)}</td><td>${fmtDT(x.last_login, L)}</td><td style="text-align:right">${x.id === req.user.id ? '' : `<form class="inline" method="post" action="${BASE}/admin/users/delete"><input type="hidden" name="csrf" value="${c}"><input type="hidden" name="id" value="${x.id}"><button class="sm bad" type="submit">${t('delete')}</button></form>`}</td></tr>`).join('')}</table></div>`}`, { nav: 'admin' });
}

// ---------- API iPhone (Réglages ▸ Brigitte) ----------
function deviceUser(req) {
  const tk = String(req.headers['x-brigitte-token'] || req.query.get('token') || ''); if (!tk) return null;
  const d = db.prepare('SELECT * FROM devices WHERE token=?').get(tk); if (!d) return null;
  db.prepare('UPDATE devices SET last_seen=? WHERE token=?').run(now(), tk);
  return db.prepare('SELECT * FROM users WHERE id=?').get(d.user_id);
}
function bridgesFor(uid, onlyBundles) {
  return db.prepare('SELECT * FROM bridges WHERE user_id=?').all(uid).filter(b => APPS[b.app]).filter(b => !onlyBundles || onlyBundles.has(APPS[b.app].bundle.toLowerCase())).map(b => ({
    app: b.app, name: APPS[b.app].name, bundle: APPS[b.app].bundle, client_id: b.client_id, url: `${PUBLIC_URL}${BASE}/client/${b.client_id}`, token: b.token,
    account: b.account || null, connected: !!b.secret, ready: ENG.available(b.app) && APPS[b.app].ready && !!b.secret, hosts: APPS[b.app].hosts || [],
  }));
}

// ---------- routeur ----------
async function handle(req, res) {
  const u = new URL(req.url, 'http://x'); req.query = u.searchParams;
  let p = u.pathname; if (p === BASE) return redirect(res, '/');
  if (!p.startsWith(BASE + '/')) return send(res, 404, 'Not found', 'text/plain');
  p = p.slice(BASE.length) || '/'; req.path = p;
  const M = req.method;
  const cookies = parseCookies(req.headers.cookie);
  req.lang = i18n.detect(cookies.blang, req.headers['accept-language']);
  // auto-hébergé : l'adresse utilisée sur le réseau (panel ouvert depuis l'iPhone ou un autre appareil) devient l'adresse publique
  if (SELFHOST && !process.env.PUBLIC_URL && !process.env.BRIGITTE_HOST) { const h = String(req.headers.host || ''); if (/^[\w.-]+(:\d+)?$/.test(h) && !/^(localhost|127\.|0\.0\.0\.0|\[)/.test(h) && PUBLIC_URL !== 'http://' + h) { PUBLIC_URL = 'http://' + h; setSetting('public_url', PUBLIC_URL); } }
  if (!SELFHOST && M === 'GET' && p.startsWith('/update/') && UPD.serve(p, res)) return; // manifeste et archives des mises à jour signées

  if (p === '/mem.js') return send(res, 200, MEM_JS, 'application/javascript; charset=utf-8', { 'Cache-Control': 'public, max-age=300' });
  if (p === '/chat.js') return send(res, 200, CHAT_JS, 'application/javascript; charset=utf-8', { 'Cache-Control': 'public, max-age=300' });
  if (p === '/icon.svg') return send(res, 200, LOGO, 'image/svg+xml', { 'Cache-Control': 'public, max-age=86400' });
  if (p === '/healthz') return json(res, 200, { ok: true });
  if (M === 'GET' && REPO(p, res)) return repoHit(req, p); // dépôt Cydia : Release, Packages, debs/ (+ statistiques)
  { const im = p.match(/^\/app\/([a-z0-9]+)\.png$/); if (im && ICONS[im[1]]) return send(res, 200, ICONS[im[1]], 'image/png', { 'Cache-Control': 'public, max-age=604800' }); }
  { const lm = p.match(/^\/lang\/([a-z]{2})$/);
    if (lm && i18n.LANGS[lm[1]]) {
      let next = String(req.query.get('next') || BASE + '/'); if (!next.startsWith(BASE + '/') || next.startsWith('//')) next = BASE + '/';
      res.writeHead(303, { Location: next, 'Cache-Control': 'no-store', 'Set-Cookie': `blang=${lm[1]}; Path=${BASE}; Max-Age=${365 * 86400}; SameSite=Lax${SECURE_COOKIE ? '; Secure' : ''}` }); return res.end();
    } }

  // bridge client : point d'entrée des apps patchées (moteur pas encore branché)
  let m = p.match(/^\/client\/([A-Z0-9]{8})(\/.*)?$/);
  if (m) {
    const b = db.prepare('SELECT * FROM bridges WHERE client_id=?').get(m[1]);
    const tk = String(req.headers['x-brigitte-token'] || req.query.get('token') || '');
    if (!b) return json(res, 404, { error: 'unknown bridge' });
    const rest = m[2] || '/';
    // images : URLs écrites par le moteur dans ses réponses, chargées sans jeton, seulement si le moteur tourne déjà
    const media = /^\/(m|media|static)\//.test(rest) && ENG.isRunning(b.client_id);
    if (!media && (!tk || tk.length !== b.token.length || !crypto.timingSafeEqual(Buffer.from(tk), Buffer.from(b.token)))) return json(res, 401, { error: 'invalid token' });
    if (expired(db.prepare('SELECT role, expires FROM users WHERE id=?').get(b.user_id))) return json(res, 403, { error: 'trial over', errors: [{ code: 403, message: 'Brigitte: test access ended' }] });
    // (13 déc. 2026) journaux envoyés par le tweak (journal Brigitte, plantages, erreurs de l'app) — consultables dans Admin ▸ Journaux
    if (rest === '/_brlog' && M === 'POST') {
      let raw = ''; try { raw = await new Promise((ok, ko) => { const ch = []; let n = 0; req.on('data', c => { n += c.length; if (n > 4 << 20) { ko(new Error('too big')); req.destroy(); } else ch.push(c); }); req.on('end', () => ok(Buffer.concat(ch).toString('utf8'))); req.on('error', ko); }); } catch { return json(res, 413, { error: 'too big' }); }
      let j; try { j = JSON.parse(raw); } catch { return json(res, 400, { error: 'bad json' }); }
      try { LOGS.save(b, j, req); } catch (e) { console.error('brlog', b.client_id, e.message); return json(res, 500, { error: 'save failed' }); }
      return json(res, 200, { ok: true });
    }
    // fiche d'état seulement pour un GET simple : Facebook envoie ses requêtes groupées (batch) en POST sur la racine
    if (rest === '/' && M === 'GET' && !req.query.get('batch')) return json(res, 200, { ok: true, app: b.app, client_id: b.client_id, account: b.account || null, connected: !!b.secret, engine: ENG.available(b.app) ? (await ENG.status(b)).state : 'unavailable' });
    if (!APPS[b.app] || !APPS[b.app].ready) return json(res, 503, { error: 'app not supported yet', app: b.app });
    if (/^\/(1(\.1)?\/)?scribe(\.json)?$/.test(rest)) { req.resume(); return json(res, 200, {}); } // statistiques d'usage de l'app : acceptées et ignorées
    if (!b.secret) return json(res, 409, { errors: [{ code: 89, message: 'Bridge account not connected' }] });
    if (!ENG.available(b.app)) return json(res, 503, { errors: [{ code: 130, message: 'Bridge engine unavailable' }] });
    if (!ENG.isRunning(b.client_id)) {
      const a = admit(db.prepare('SELECT * FROM users WHERE id=?').get(b.user_id));
      if (a === 'quota') { req.resume(); res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': String(Math.ceil(qMidnight() / 1e3)) }); return res.end(JSON.stringify({ error: 'daily limit', errors: [{ code: 88, message: 'Brigitte: your 2 h of testing for today are used up. Back tomorrow!' }] })); }
      if (a === 'ended') return json(res, 403, { error: 'trial over', errors: [{ code: 403, message: 'Brigitte: test access ended' }] });
      if (a !== 'ok') { req.resume(); res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '60' }); return res.end(JSON.stringify({ error: 'queue', position: a.wait, errors: [{ code: 130, message: `Brigitte: ${Q_SLOTS} testers at a time. You are #${a.wait} in the queue, try again in a few minutes.` }] })); }
    }
    const qs = new URLSearchParams(req.query); qs.delete('token'); const search = qs.toString() ? '?' + qs.toString() : '';
    return ENG.proxy(req, res, b, rest, search);
  }

  // API iPhone
  if (p.startsWith('/api/')) {
    if (p === '/api/catalog') return json(res, 200, { apps: Object.entries(APPS).map(([k, a]) => ({ app: k, name: a.name, bundle: a.bundle, ver: a.ver, ready: a.ready, icon: `${PUBLIC_URL}${BASE}/app/${k}.png` })) });
    if (p === '/api/login' && M === 'POST') {
      if (limited(clientIp(req), 'apilogin')) return json(res, 429, { error: 'too many attempts' });
      const f = await parseForm(req); const usr = SELFHOST ? selfUser() : userForCode(f.get('code') || f.get('username') || '');
      if (!usr) return json(res, 401, { error: 'bad code' });
      const tk = tok(); db.prepare('INSERT INTO devices(token,user_id,name,created,last_seen) VALUES(?,?,?,?,?)').run(tk, usr.id, String(f.get('device') || 'iPhone').slice(0, 60), now(), now());
      return json(res, 200, { token: tk, username: usr.username });
    }
    const du = deviceUser(req); if (!du) return json(res, 401, { error: 'not logged in' });
    if (p === '/api/me') return json(res, 200, { username: du.username, plan: du.plan, bridges: bridgesFor(du.id) });
    if (p === '/api/patches') {
      const apps = new Set(String(req.query.get('apps') || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
      return json(res, 200, { patches: bridgesFor(du.id, apps.size ? apps : null) });
    }
    if (p === '/api/logout' && M === 'POST') { db.prepare('DELETE FROM devices WHERE token=?').run(String(req.headers['x-brigitte-token'] || '')); return json(res, 200, { ok: true }); }
    return json(res, 404, { error: 'not found' });
  }

  // session web
  const sid = cookies.bsid;
  const s = sid ? db.prepare('SELECT * FROM sessions WHERE id=? AND expires>?').get(sid, now()) : null;
  req.user = s ? db.prepare('SELECT * FROM users WHERE id=?').get(s.user_id) : null; req.csrf = s ? s.csrf : '';
  if (SELFHOST && !req.user) { if (M === 'POST') req.resume(); setSession(res, selfUser().id); return redirect(res, M === 'GET' && p !== '/logout' ? p + (req.query.toString() ? '?' + req.query.toString() : '') : '/panel'); }
  const t = tr(req);
  let form = null;
  if (SELFHOST && p === '/admin/facebook' && M === 'POST') return fbIpaUpload(req, res, s);
  if (SELFHOST && /^\/(panel\/chat|admin\/chat|admin\/codes|admin\/waitlist|admin\/users|admin\/registration|waitlist)/.test(p)) { if (M === 'POST') req.resume(); return redirect(res, '/panel'); }
  if (M === 'POST') {
    form = await parseForm(req);
    const needCsrf = !['/login', '/inscription', '/waitlist', '/setup', '/admin/login'].includes(p);
    if (needCsrf && (!s || form.get('csrf') !== s.csrf)) return send(res, 403, page(req, t('t_err'), `<div class="flash">${t('csrf')}</div>`));
    const origin = req.headers.origin; if (origin && !/^https?:\/\/(www\.)?iwayback\.shop$/.test(origin) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin) && !(SELFHOST && origin.replace(/^https?:\/\//, '') === String(req.headers.host || ''))) return send(res, 403, 'Bad origin', 'text/plain');
  }
  const ok = (to, key, extra = {}) => redirect(res, to, { m: key, ok: '1', ...extra });
  const ko = (to, key) => redirect(res, to, { m: key });

  if (false) { // (ancienne page de création du compte, remplacée par selfUser())
    if (p === '/setup' && M === 'POST') {
      const code = newCode(); db.prepare('INSERT INTO beta_codes(code,note,max_uses,created,admin) VALUES(?,?,1,?,1)').run(code, 'admin (installation)', now());
      const usr = userForCode(code); setSession(res, usr.id); return redirect(res, '/panel', { welcome: code });
    }
    if (M === 'GET' && (p === '/' || p === '/setup')) return send(res, 200, setupPage(req));
  }
  if (p === '/' && M === 'GET') return SELFHOST ? (req.user ? redirect(res, '/panel') : send(res, 200, selfHomePage(req))) : send(res, 200, landingPage(req));
  if (!SELFHOST && p === '/admin/login' && M === 'POST') {
    if (limited(clientIp(req), 'adminlogin', 8, 900e3)) return send(res, 429, adminLoginPage(req, true));
    if (!mrsLogin(form.get('user'), form.get('pass'))) { console.log('admin : connexion refusée', clientIp(req)); return send(res, 401, adminLoginPage(req, true)); }
    const a = adminUser(); if (!a) return send(res, 500, adminLoginPage(req, true));
    setSession(res, a.id); return redirect(res, '/admin');
  }
  if (!SELFHOST && !req.user && (p === '/admin' || p === '/panel') && M === 'GET') return send(res, 200, adminLoginPage(req, false));
  if (!SELFHOST && p === '/login') return redirect(res, '/admin'); // plus de connexion par code sur le web (l'iPhone garde /api/login)
  if (p === '/login' && M === 'POST') {
    if (limited(clientIp(req), 'login')) return ko('/', 'f_toomany');
    const usr = userForCode(form.get('code'));
    if (!usr) return ko('/', 'f_badcode');
    setSession(res, usr.id); return redirect(res, '/panel');
  }
  if (p === '/waitlist' && M === 'POST') {
    if (form.get('website')) return ok('/', 'f_wl_ok'); // robot
    if (limited(clientIp(req), 'waitlist', 5, 3600e3)) return ko('/', 'f_toomany');
    const email = String(form.get('email') || '').trim().toLowerCase().slice(0, 120);
    if (!/^[^\s@<>"',;]+@[^\s@<>"',;]+\.[a-z]{2,}$/i.test(email)) return ko('/', 'f_wl_bad');
    const note = String(form.get('note') || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 140);
    try { db.prepare('INSERT INTO waitlist(email,lang,note,created) VALUES(?,?,?,?)').run(email, req.lang, note || null, now()); }
    catch { if (note) db.prepare('UPDATE waitlist SET note=? WHERE email=? AND code IS NULL').run(note, email); }
    return ok('/', 'f_wl_ok');
  }
  if (p === '/logout' && M === 'POST') { db.prepare('DELETE FROM sessions WHERE id=?').run(sid); res.setHeader('Set-Cookie', `bsid=; Path=${BASE}; Max-Age=0`); return ok('/', 'f_loggedout'); }

  if (p === '/inscription') return redirect(res, '/'); // plus d'inscription : le code suffit
  if (p === '/inscription-old') {
    if (req.user) return redirect(res, '/panel');
    if (M === 'GET') return send(res, 200, signupPage(req));
    if (limited(clientIp(req), 'signup', 8)) return send(res, 429, signupPage(req, form, 'e_toomany'));
    const regOpen = setting('registration', '0') === '1';
    const code = normCode(form.get('code')); const r = code ? codeRow(code) : null;
    if (!regOpen && !codeUsable(r)) return send(res, 400, signupPage(req, form));
    const un = String(form.get('username') || '').trim(), em = String(form.get('email') || '').trim(), pw = String(form.get('password') || '');
    if (!/^[A-Za-z0-9_.-]{3,24}$/.test(un)) return send(res, 400, signupPage(req, form, 'e_user'));
    if (!/^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(em)) return send(res, 400, signupPage(req, form, 'e_email'));
    if (pw.length < 8 || pw.length > 200) return send(res, 400, signupPage(req, form, 'e_pwlen'));
    if (pw !== form.get('password2')) return send(res, 400, signupPage(req, form, 'e_pwmatch'));
    if (db.prepare('SELECT 1 FROM users WHERE username=?').get(un)) return send(res, 400, signupPage(req, form, 'e_taken'));
    let uid;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (codeUsable(r)) { const up = db.prepare('UPDATE beta_codes SET uses=uses+1 WHERE code=? AND disabled=0 AND uses<max_uses').run(code); if (!up.changes && !regOpen) throw new Error('code'); }
      uid = db.prepare('INSERT INTO users(username,email,pw,beta_code,created) VALUES(?,?,?,?,?)').run(un, em, hashPw(pw), codeUsable(r) ? code : null, now()).lastInsertRowid;
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); return send(res, 400, signupPage(req, form, e.message === 'code' ? 'e_code_gone' : 'e_signup')); }
    setSession(res, uid); return ok('/panel', 'f_welcome');
  }

  // --- espace connecté ---
  if (!req.user) return ko('/', 'f_needlogin');
  const U = req.user;
  if (p === '/panel' && M === 'GET') return send(res, 200, panelPage(req));
  if (p === '/panel/chat' && M === 'GET') return U.role === 'admin' ? redirect(res, '/admin/chat') : send(res, 200, chatPage(req, U.id, false, t('chat_t'), t('chat_sub')));
  if (p === '/panel/chat.json' && M === 'GET') return chatJson(res, U.id, false, +req.query.get('after') || 0, req.lang);
  if (p === '/panel/chat' && M === 'POST') {
    const body = String(form.get('body') || '').trim().slice(0, 2000);
    if (body && !limited(String(U.id), 'chat', 30, 10 * 60e3)) db.prepare('INSERT INTO messages(user_id,from_admin,body,created,seen_user) VALUES(?,0,?,?,?)').run(U.id, body, now(), now());
    else if (body) return req.query.get('json') ? json(res, 429, { error: 'too many' }) : ko('/panel/chat', 'f_toomany');
    return req.query.get('json') ? chatJson(res, U.id, false, +form.get('after') || 0, req.lang) : redirect(res, '/panel/chat');
  }
  if (p === '/panel/password') return redirect(res, '/panel'); // pas de mot de passe avec les codes
  if (p === '/panel/password-old') {
    if (M === 'GET') return send(res, 200, passwordPage(req));
    if (!checkPw(form.get('old') || '', U.pw)) return ko('/panel/password', 'f_pw_old');
    const pw = String(form.get('password') || ''); if (pw.length < 8 || pw !== form.get('password2')) return ko('/panel/password', 'f_pw_new');
    db.prepare('UPDATE users SET pw=? WHERE id=?').run(hashPw(pw), U.id); db.prepare('DELETE FROM sessions WHERE user_id=? AND id<>?').run(U.id, sid);
    return ok('/panel', 'f_pw_ok');
  }
  if (expired(U) && M === 'POST' && /^\/panel\/bridge/.test(p) && !/\/(delete|disconnect|stop)$/.test(p)) return ko('/panel', 'f_trial_over');
  if (p === '/panel/bridge' && M === 'POST') {
    const app = form.get('app'); if (!APPS[app] || !APPS[app].ready || APPS[app].locked) return ko('/panel', 'f_app_na');
    if (U.role !== 'admin' && db.prepare('SELECT 1 FROM bridges WHERE user_id=? AND app=?').get(U.id, app)) return ko('/panel', 'f_app_dup'); // admin : plusieurs bridges par app
    let cid; do cid = rid(8); while (db.prepare('SELECT 1 FROM bridges WHERE client_id=?').get(cid));
    db.prepare('INSERT INTO bridges(client_id,user_id,app,token,created) VALUES(?,?,?,?,?)').run(cid, U.id, app, tok(), now());
    return ok('/panel/bridge/' + cid, 'f_bridge_new');
  }
  if (p === '/panel/device/revoke' && M === 'POST') { db.prepare('DELETE FROM devices WHERE token=? AND user_id=?').run(form.get('token') || '', U.id); return ok('/panel', 'f_dev_revoked'); }
  m = p.match(/^\/panel\/bridge\/([A-Z0-9]{8})(?:\/(connect|disconnect|token|delete|start|restart|stop|pin))?$/);
  if (m) {
    const b = db.prepare('SELECT * FROM bridges WHERE client_id=? AND user_id=?').get(m[1], U.id);
    if (!b || !APPS[b.app]) return ko('/panel', 'f_bridge_404');
    const back = '/panel/bridge/' + b.client_id;
    if (!m[2] && M === 'GET') return send(res, 200, bridgePage(req, b, ENG.available(b.app) && b.secret ? await ENG.status(b) : { state: 'idle' }));
    if (M !== 'POST') return redirect(res, back);
    if (m[2] === 'connect' && FBA(b.app)) { // cookies facebook.com : c_user (id), xs, datr facultatif
      const cu = String(form.get('c_user') || '').trim(), xs = decodeURIComponent(String(form.get('xs') || '').trim()), dt = String(form.get('datr') || '').trim();
      if (!/^\d{5,20}$/.test(cu) || xs.length < 10 || xs.length > 400 || /[\s;]/.test(xs) || dt.length > 100) return ko(back, 'f_fields');
      if (!KEY) return ko(back, 'f_nokey');
      db.prepare('UPDATE bridges SET account=?, secret=?, connected=? WHERE id=?').run(cu, seal({ c_user: cu, xs, datr: dt }), now(), b.id);
      ENG.wipe(b.client_id); // nouvelle session : profil Chromium et caches repartent de zéro
      if (ENG.available(b.app) && admit(U) === 'ok') setTimeout(() => { const nb = db.prepare('SELECT * FROM bridges WHERE id=?').get(b.id); if (nb && nb.secret) ENG.start(nb); }, 10e3).unref();
      return ok(back, 'f_connected');
    }
    if (m[2] === 'connect') {
      const acc = String(form.get('account') || '').replace(/^@/, ''), at = String(form.get('auth_token') || '').trim(), ct = String(form.get('ct0') || '').trim();
      if (!/^[A-Za-z0-9_]{1,15}$/.test(acc) || !/^[A-Fa-f0-9]{20,80}$/.test(at) || !/^[A-Fa-f0-9]{20,200}$/.test(ct)) return ko(back, 'f_fields');
      if (!KEY) return ko(back, 'f_nokey');
      db.prepare('UPDATE bridges SET account=?, secret=?, connected=? WHERE id=?').run(acc, seal({ auth_token: at, ct0: ct }), now(), b.id);
      ENG.stop(b.client_id, 'reconnect'); // nouveaux cookies : relance du moteur avec la nouvelle session
      if (APPS[b.app].ready && ENG.available(b.app) && admit(U) === 'ok') setTimeout(() => { const nb = db.prepare('SELECT * FROM bridges WHERE id=?').get(b.id); if (nb && nb.secret) ENG.start(nb); }, 9e3).unref();
      return ok(back, 'f_connected');
    }
    if (m[2] === 'disconnect') { db.prepare('UPDATE bridges SET secret=NULL, connected=NULL WHERE id=?').run(b.id); ENG.wipe(b.client_id); return ok(back, 'f_disconnected'); }
    if (m[2] === 'start' || m[2] === 'restart') {
      if (!b.secret || !APPS[b.app].ready || !ENG.available(b.app)) return ko(back, 'f_eng_na');
      if (!ENG.isRunning(b.client_id)) { const a = admit(U); if (a === 'quota') return ko(back, 'f_q_done'); if (a !== 'ok') return ko(back, 'f_q_wait'); }
      if (m[2] === 'restart') { ENG.stop(b.client_id, 'restart'); await new Promise(r => setTimeout(r, 2500)); }
      ENG.start(b); return ok(back, 'f_eng_started');
    }
    if (m[2] === 'stop') { ENG.stop(b.client_id, 'user'); return ok(back, 'f_eng_stopped'); }
    if (m[2] === 'pin' && b.app === 'messenger') { // code PIN Messenger : transmis au moteur, jamais enregistré ni journalisé
      const pin = String(form.get('pin') || '').replace(/\D/g, ''); if (!/^\d{6}$/.test(pin) || !b.secret) return ko(back, 'f_pin_fmt');
      if (!ENG.isRunning(b.client_id)) { const a = admit(U); if (a !== 'ok') return ko(back, a === 'quota' ? 'f_q_done' : 'f_q_wait'); ENG.start(b); }
      const e = ENG.running().find(x => x.cid === b.client_id); if (e && e.state !== 'up') await ENG.waitUp(e);
      await new Promise(r => setTimeout(r, 4000)); // le moteur ouvre messenger.com
      const r = await ENG.post(b.client_id, '/_brigitte/pin', { pin });
      return r && r.ok ? ok(back, 'f_pin_ok') : ko(back, !r ? 'f_pin_bad' : r.reason === 'no-pin-dialog' ? 'f_pin_none' : 'f_pin_ko');
    }
    if (m[2] === 'token') { db.prepare('UPDATE bridges SET token=? WHERE id=?').run(tok(), b.id); return ok(back, 'f_token'); }
    if (m[2] === 'delete') { ENG.wipe(b.client_id); db.prepare('DELETE FROM bridges WHERE id=?').run(b.id); return ok('/panel', 'f_bridge_del'); }
  }

  // --- admin ---
  if (p.startsWith('/admin')) {
    if (U.role !== 'admin') return redirect(res, '/panel');
    if (p === '/admin' && M === 'GET') return send(res, 200, adminPage(req));
    if (p === '/admin/logs' && M === 'GET') return send(res, 200, logsIndexPage(req));
    if (p === '/admin/memory' && M === 'GET') return send(res, 200, page(req, t('mem_t'), `<h1>${t('mem_t')}</h1><p class="small mut" style="margin-top:-6px">${t('mem_d')}</p><div id="mem" data-url="${BASE}/admin/memory.json"><p class="mut">…</p></div><script src="${BASE}/mem.js"></script>`, { nav: 'admin' }));
    if (p === '/admin/memory.json' && M === 'GET') return json(res, 200, memJson());
    if (p === '/admin/update' && M === 'GET') { if (SELFHOST && Date.now() - UPD.status().checked > 600e3) await UPD.check(); return send(res, 200, updatePage(req)); }
    if (p === '/admin/update' && M === 'POST') {
      if (!SELFHOST) { try { const m = UPD.publish(String(form.get('version') || '').trim(), String(form.get('notes') || '')); return ok('/admin/update', 'up_published', { v: m.version }); } catch (e) { return redirect(res, '/admin/update', { m: 'up_err', err: e.message }); } }
      const d = form.get('do');
      if (d === 'auto_on' || d === 'auto_off') { setSetting('auto_update', d === 'auto_on' ? '1' : '0'); return ok('/admin/update', 'f_saved'); }
      if (d === 'check') { await UPD.check(); return redirect(res, '/admin/update'); }
      if (d === 'install') { try { const v = await UPD.install(); send(res, 200, page(req, t('up_t'), `<h1>${t('up_t')}</h1><div class="flash ok">${t('up_restart', esc(v))}</div><meta http-equiv="refresh" content="25;url=${BASE}/admin/update">`)); setTimeout(() => process.exit(0), 800); return; } catch (e) { return redirect(res, '/admin/update', { m: 'up_err', err: e.message }); } }
      return redirect(res, '/admin/update');
    }
    if (SELFHOST && p === '/admin/facebook' && M === 'GET') return send(res, 200, fbPage(req));
    if (p === '/admin/repo' && M === 'GET') return send(res, 200, repoStatsPage(req));
    if (p === '/admin/chat' && M === 'GET') return send(res, 200, chatIndexPage(req));
    if (p === '/admin/chat/go' && M === 'GET') return redirect(res, '/admin/chat/' + (+req.query.get('u') || 0));
    { const cm = p.match(/^\/admin\/chat\/(\d+)(\.json)?$/);
      if (cm) { const tu = db.prepare('SELECT * FROM users WHERE id=?').get(+cm[1]); if (!tu) return redirect(res, '/admin/chat');
        if (M === 'GET' && cm[2]) return chatJson(res, tu.id, true, +req.query.get('after') || 0, req.lang);
        if (M === 'GET') return send(res, 200, chatPage(req, tu.id, true, userLabel(tu), `${t('chat_last')} ${fmtDT(tu.last_login, req.lang)}`));
        if (M === 'POST' && req.query.get('delete') === '1') { db.prepare('DELETE FROM messages WHERE user_id=?').run(tu.id); return ok('/admin/chat', 'f_chat_deleted'); }
        if (M === 'POST' && !cm[2]) { const body = String(form.get('body') || '').trim().slice(0, 4000);
          if (body) db.prepare('INSERT INTO messages(user_id,from_admin,body,created,seen_admin) VALUES(?,1,?,?,?)').run(tu.id, body, now(), now());
          return req.query.get('json') ? chatJson(res, tu.id, true, +form.get('after') || 0, req.lang) : redirect(res, '/admin/chat/' + tu.id); } } }
    { const lm = p.match(/^\/admin\/logs\/([A-Z0-9]{8})(\.txt)?$/);
      if (lm && M === 'GET') { const b = db.prepare('SELECT * FROM bridges WHERE client_id=?').get(lm[1]);
        if (lm[2]) return send(res, 200, LOGS.bundle(lm[1], ENG.logTail(lm[1], 2000)), 'text/plain; charset=utf-8', { 'Content-Disposition': `attachment; filename="brigitte-${lm[1]}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '')}.txt"` });
        return send(res, 200, logsPage(req, lm[1], b)); } }
    if (M === 'POST' && p === '/admin/registration') { setSetting('registration', form.get('open') === '1' ? '1' : '0'); return ok('/admin', 'f_saved'); }
    if (M === 'POST' && p === '/admin/codes') {
      const n = Math.min(50, Math.max(1, parseInt(form.get('count'), 10) || 1)), mu = Math.min(500, Math.max(1, parseInt(form.get('max_uses'), 10) || 1));
      const note = String(form.get('note') || '').slice(0, 80);
      for (let i = 0; i < n; i++) db.prepare('INSERT INTO beta_codes(code,note,max_uses,created) VALUES(?,?,?,?)').run(newCode(), note, mu, now());
      return ok('/admin', 'f_codes', { n: String(n) });
    }
    if (M === 'POST' && p === '/admin/waitlist/invite') {
      const w = db.prepare('SELECT * FROM waitlist WHERE id=?').get(+form.get('id'));
      if (!w) return redirect(res, '/admin#wl');
      if (!w.code) { const c = newCode(); db.prepare('INSERT INTO beta_codes(code,note,max_uses,created,admin) VALUES(?,?,?,?,0)').run(c, 'liste : ' + w.email.slice(0, 60), 1, now()); db.prepare('UPDATE waitlist SET code=?, invited=? WHERE id=?').run(c, now(), w.id); w.code = c; }
      const sent = await sendInvite(w);
      return redirect(res, '/admin', { m: sent ? 'f_wl_sent' : 'f_wl_mailerr', ...(sent ? { ok: '1' } : {}) });
    }
    if (M === 'POST' && p === '/admin/waitlist/delete') { db.prepare('DELETE FROM waitlist WHERE id=?').run(+form.get('id')); return redirect(res, '/admin#wl'); }
    if (M === 'POST' && p === '/admin/codes/toggle') { db.prepare('UPDATE beta_codes SET disabled=1-disabled WHERE code=?').run(form.get('code') || ''); return redirect(res, '/admin'); }
    if (M === 'POST' && p === '/admin/codes/delete') { db.prepare('DELETE FROM beta_codes WHERE code=?').run(form.get('code') || ''); return ok('/admin', 'f_code_del'); }
    if (M === 'POST' && p === '/admin/users/trial') {
      const x = db.prepare("SELECT * FROM users WHERE id=? AND role!='admin'").get(+form.get('id'));
      const d = form.get('do');
      if (x && d === 'reset') db.prepare('DELETE FROM usage WHERE user_id=? AND day=?').run(x.id, qDay());
      if (x && d === 'revive') db.prepare('UPDATE users SET expires=NULL WHERE id=?').run(x.id);
      if (x && d === 'end') { db.prepare('UPDATE users SET expires=? WHERE id=?').run(now(), x.id); queue.delete(x.id);
        for (const b of db.prepare('SELECT client_id FROM bridges WHERE user_id=?').all(x.id)) ENG.stop(b.client_id, 'trial'); }
      return ok('/admin', 'f_saved');
    }
    if (M === 'POST' && p === '/admin/users/delete') { const id = +form.get('id'); if (id && id !== U.id) db.prepare('DELETE FROM users WHERE id=?').run(id); return ok('/admin', 'f_user_del'); }
  }
  return send(res, 404, page(req, t('t_404'), `<h1>${t('t_404')}</h1><p class="lead"><a href="${BASE}/">${t('back_home')}</a></p>`));
}

// ---------- CLI ----------
const argv = process.argv.slice(2);
if (argv[0] === '--make-admin') {
  const [, un, pw] = argv; if (!un || !pw || pw.length < 8) { console.error('usage: server.js --make-admin <user> <motdepasse (8+)>'); process.exit(1); }
  const ex = db.prepare('SELECT id FROM users WHERE username=?').get(un);
  if (ex) db.prepare("UPDATE users SET pw=?, role='admin' WHERE id=?").run(hashPw(pw), ex.id);
  else db.prepare("INSERT INTO users(username,pw,role,created) VALUES(?,?,'admin',?)").run(un, hashPw(pw), now());
  console.log('admin prêt :', un); process.exit(0);
}
if (argv[0] === '--make-code') {
  const c = newCode(); db.prepare('INSERT INTO beta_codes(code,note,max_uses,created,admin) VALUES(?,?,?,?,?)').run(c, argv[1] || 'cli', +argv[2] || 1, now(), argv[3] === 'admin' ? 1 : 0);
  console.log(c); process.exit(0);
}

http.createServer((req, res) => {
  handle(req, res).catch(e => { console.error(new Date().toISOString(), req.method, req.url, e); if (!res.headersSent) send(res, e.code === 413 ? 413 : 500, 'Erreur serveur', 'text/plain'); else res.end(); });
}).listen(PORT, SELFHOST ? '0.0.0.0' : '127.0.0.1', () => {
  console.log(`Brigitte ${UPD.VERSION} sur ${SELFHOST ? '0.0.0.0' : '127.0.0.1'}:${PORT}${BASE}/${SELFHOST ? ' — adresse pour l\'iPhone : ' + PUBLIC_URL + BASE : ''}`);
  if (SELFHOST) {
    setTimeout(() => UPD.markHealthy(), 30e3).unref();
    // mise à jour automatique (activée par défaut, désactivable) : vérification toutes les 6 h, installation la nuit (3-5 h)
    const tick = async () => { await UPD.check(); const h = new Date().getHours(); if (setting('auto_update', '1') === '1' && UPD.status().newer && h >= 3 && h < 5) { try { await UPD.install(); process.exit(0); } catch (e) { console.error('mise à jour auto :', e.message); } } };
    setTimeout(tick, 60e3).unref(); setInterval(tick, 3600e3).unref();
  }
  // bridges de l'admin : H24, relancés au démarrage de Brigitte (un toutes les 20 s, pour ne pas saturer le processeur)
  const mine = db.prepare("SELECT b.* FROM bridges b JOIN users u ON u.id=b.user_id WHERE u.role='admin' AND b.secret IS NOT NULL").all().filter(b => APPS[b.app] && APPS[b.app].ready && ENG.available(b.app));
  mine.forEach((b, i) => setTimeout(() => { if (!ENG.isRunning(b.client_id)) { console.log('démarrage admin', b.app, b.client_id); ENG.start(b); } }, 15e3 + i * 20e3).unref());
});
