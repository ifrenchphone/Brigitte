'use strict';
// FBBridge — bridge Facebook iOS 11.0 pour Brigitte, version de test locale — leo vza
// L'iPhone (tweak Brigitte) envoie ici tout ce que l'app adressait à graph/api/b-api.facebook.com.
// Panneau de test : http://127.0.0.1:8188/panel (accessible seulement depuis ce Mac).
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const qs = require('querystring');
const G = require('./lib/fbgql');

const PORT = +process.env.PORT || 8188;
// Mode moteur Brigitte : lancé par /opt/brigitte/engine.js pour un bridge (cookies dans l'environnement, 127.0.0.1, pas de panneau)
const ENGINE = !!process.env.BRIGITTE_INTERNAL;
const APP = process.env.BRIGITTE_APP || (ENGINE ? 'facebook' : 'local'); // facebook | messenger | local (panneau)
process.env.PLAYWRIGHT_BROWSERS_PATH = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(__dirname, 'browsers');
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
// requêtes GraphQL de Facebook 11.0 (fichiers de Meta) : dossier de l'utilisateur en auto-hébergé, sinon queries/.
// Absents (Messenger seul) : le moteur démarre quand même, les requêtes GraphQL de Facebook restent sans réponse.
const QDIR = process.env.FB_QUERIES_DIR || path.join(__dirname, 'queries');
let Q = null, IDS = {};
try { Q = G.loadQueries(path.join(QDIR, 'GraphQLQueries.data')); IDS = JSON.parse(fs.readFileSync(path.join(QDIR, 'queryids.json'), 'utf8')); }
catch (e) { console.log('requêtes Facebook absentes (' + QDIR + ') : Messenger seul'); Q = {}; }
const PH = fs.readFileSync(path.join(__dirname, 'lib', 'ph.jpg'));
const ACCOUNT_FILE = path.join(DATA, 'account.json');
const FAKE_UID = '100000000000001', TOKEN = 'BRIGITTE.FB.LOCAL';
const now = () => Math.floor(Date.now() / 1000);

// ---------- compte ----------
let account = null; // { cookies, viewer: {id, name, pic}, checked }
try { account = JSON.parse(fs.readFileSync(ACCOUNT_FILE, 'utf8')); } catch { }
if (ENGINE && process.env.FB_C_USER) { // la session vient de Brigitte : elle remplace celle du disque si elle a changé
  const c = { c_user: String(process.env.FB_C_USER), xs: String(process.env.FB_XS || ''), datr: String(process.env.FB_DATR || ''), fr: '' };
  if (!account || !account.cookies || account.cookies.xs !== c.xs || account.cookies.c_user !== c.c_user) account = { cookies: c, viewer: { id: c.c_user, name: process.env.FB_NAME || 'Facebook', pic: null }, checked: 0 };
}
const saveAccount = () => { if (account) fs.writeFileSync(ACCOUNT_FILE, JSON.stringify(account), { mode: 0o600 }); else try { fs.unlinkSync(ACCOUNT_FILE); } catch { } };
const H = require('./lib/harvester')({ dataDir: DATA, pollMs: +process.env.FB_POLL_MS || 180e3, log: m => console.log(new Date().toLocaleTimeString('fr-FR'), m), cookies: () => account && account.cookies });
// Messenger 6.x : page messenger.com tenue ouverte, discussions / contacts / messages (lib/messenger.js)
const MS = require('./lib/messenger')({ browser: H.browser, login: H.messengerLogin, dataDir: DATA, log: m => console.log(new Date().toLocaleTimeString('fr-FR'), m) });
MS.setReader((href, max) => H.messengerThread(href, max));
const viewer = () => account && account.viewer ? account.viewer : { id: FAKE_UID, name: 'Brigitte Test', pic: null };

// ---------- journal ----------
const LOG = []; let seq = 0, lastApp = null;
const LOGFILE = path.join(DATA, 'requests.log');
function record(e) {
  e.id = ++seq; e.t = Date.now();
  LOG.push(e); if (LOG.length > 800) LOG.shift();
  if (!ENGINE) try { fs.appendFileSync(LOGFILE, JSON.stringify(e) + '\n'); } catch { } // en moteur : journal en mémoire seulement
  return e;
}

// ---------- médias : images fbcdn servies par le bridge (iOS 6 ne passe plus le TLS de fbcdn) ----------
const b64 = s => Buffer.from(s).toString('base64url');
let PUBLIC = process.env.PUBLIC_URL || null; // déduit de l'en-tête Host de l'iPhone
const media = u => u ? `${PUBLIC || 'http://127.0.0.1:' + PORT}/m/${b64(u)}` : `${PUBLIC || ''}/ph.jpg`;
function proxyMedia(res, enc) {
  let u; try { u = Buffer.from(enc, 'base64url').toString('utf8'); } catch { }
  if (!u || !/^https:\/\/[^/]*(fbcdn\.net|facebook\.com|fbsbx\.com)\//.test(u)) { res.writeHead(404); return res.end(); }
  https.get(u, { headers: { 'User-Agent': 'Mozilla/5.0' } }, r => {
    res.writeHead(r.statusCode || 502, { 'Content-Type': r.headers['content-type'] || 'image/jpeg', 'Cache-Control': 'max-age=86400' }); r.pipe(res);
  }).on('error', () => { res.writeHead(502); res.end(); });
}

// ---------- données factices (en attendant le moteur) : remplies d'après le nom des champs ----------
// Seuls les objets qui représentent l'utilisateur reçoivent son id : un objet factice d'un autre type (Page, Group…)
// avec le même id écrase sa fiche dans la base de l'app (plantage -[FBPage timelineCoverCarouselMediaset]).
const SELF_PARENTS = /^(viewer|me|account_user|actor|actors|owner|author|user|profile|creator|from)$/i;
const SELF_TYPES = /^(User|Actor|Profile|Person|null|undefined)$/;
const fakeId = key => { let h = 0; for (const c of key) h = (h * 31 + c.charCodeAt(0)) >>> 0; return '9' + String(h).padStart(10, '0'); };
function fakeSrc(parent) {
  return function fake(f) {
    const n = f.name, v = viewer();
    const self = SELF_PARENTS.test(parent) && SELF_TYPES.test(String(f.ptype));
    if (!f.sel) {
      if (n === 'id' || n === 'cache_id' || n === 'legacy_api_post_id') return self ? v.id : fakeId(parent + ':' + f.ptype);
      if (n === 'name') return /picture|image|photo/i.test(parent) ? 'image' : v.name;
      if (n === 'title') return v.name;
      if (n === 'text') return /name/.test(parent) ? v.name : 'Bonjour depuis Brigitte';
      if (n === 'uri' || n === 'url' || n === 'mobile_url') return /picture/i.test(parent) ? media(v.pic) : media(null);
      if (n === 'width' || n === 'height') return 200;
      if (n === 'scale') return 2;
      if (/count$/.test(n)) return 0;
      if (/_time$|^time$/.test(n)) return now() - 3600;
      if (/^(is|has|can|should|does|viewer_has|viewer_does|show)_/.test(n)) return false;
      if (n === 'day' || n === 'month') return 1;
      if (n === 'year') return 1990;
      if (n === 'username') return null;
      if (n === 'length' || n === 'offset') return 0;
      if (n === 'friendship_status') return 'CANNOT_REQUEST';
      return null;
    }
    if (n === 'edges' || n === 'nodes' || n === 'ranges' || n === 'parts' || n === 'aggregated_ranges') return [];
    if (n === 'page_info') return { has_next_page: false, has_previous_page: false, start_cursor: null, end_cursor: null };
    if (n === '__type__') return { name: !f.ptype || /^(Actor|Profile|Node|Entity|FeedUnit)$/.test(f.ptype) ? 'User' : f.ptype };
    return fakeSrc(f.alias || n);
  };
}

const FEEDQ = new Set(['FBNewsFeedTopStoriesOrMostRecentFeedQuery']);
async function graphql(p) {
  const nm = IDS[p.query_id] || p.fb_api_req_friendly_name || '';
  if (/Notification.*(MarkRead|SeenState|Seen)|UpdateAllSeen/i.test(nm)) { H.markNotifs(/MarkRead/i.test(nm) ? { read: [] } : { allSeen: true }); }
  const name = IDS[p.query_id] || p.fb_api_req_friendly_name;
  const q = Q[name];
  if (!q) return { kind: 'unknown', name, body: {} };
  let params = {}; try { params = JSON.parse(p.query_params || '{}'); } catch { }
  const sel = G.flatten(G.parseSel(q.body, params), Q, params, q.type);
  const out = {};
  // fil d'actualité : publications du moteur, le reste du viewer reste factice
  // haut du fil (pas de curseur) : actualisé avant de répondre si le cache a plus de 45 s ; pages suivantes : cache
  if (FEEDQ.has(name) && account && !params.startCursor) await H.fresh(45e3, 25e3);
  const real = FEEDQ.has(name) && account && H.feed().length;
  if (FEEDQ.has(name)) H.touch();
  const FS = require('./lib/feed')({ media });
  const findStory = id => { id = String(id || ''); return id.startsWith('fb_') ? H.feed().find(x => 'fb_' + x.id === id) : null; };
  // J'aime / Je n'aime plus : réponse immédiate (optimiste), clic sur facebook.com en arrière-plan
  if (/^FBFeedback(Un)?likeCoreMutationFeedback$/i.test(name)) {
    const on = !/Unlike/i.test(name), fid = params.id || params.feedback_id || (params.input && params.input.feedback_id);
    const st = findStory(fid);
    const count = st ? Math.max(0, (st.likes || 0) + (!!st.liked === on ? 0 : on ? 1 : -1)) : 0;
    if (st && account) H.like(st, on); // met aussi à jour le cache (liked, nombre)
    const root = sel.find(r => r.name === 'node') || sel[0];
    const src = f => f.name === 'does_viewer_like' ? on : f.name === 'id' ? fid : f.name === 'legacy_api_post_id' ? (st && st.post_id) || null : f.name === 'likers' ? { count } : null;
    return { kind: st ? 'served' : 'fake', name: name + (st ? '' : ' (publication inconnue)'), body: { [fid]: G.resolve(root.sel, src, {}) } };
  }
  // liste des personnes qui aiment : seulement le nombre
  if (/^(FBFeedbackLikersForCajmereQuery|FBLikersOfContentQuery)$/.test(name)) {
    const tid = params.targetID || params.target_id, st = findStory(tid);
    const root = sel.find(r => r.name === 'node') || sel[0];
    if (st) return { kind: 'served', name, body: { [tid]: G.resolve(root.sel, FS.likersOnly(st), {}) } };
  }
  // recherche : liste de départ (personnes connues du bridge), filtrée par l'app pendant la frappe
  if (name === 'FBGraphSearchEntityBootstrapQuery' && account) {
    const people = H.knownPeople().slice(0, 500);
    const searchable = x => f => f.name === '__type__' ? { name: x.type === 'Page' ? 'Page' : 'User' } : f.name === 'id' ? x.id : f.name === 'name' ? x.name : f.name === 'is_verified' ? false
      : f.name === 'profile_picture' ? { uri: media(x.pic), width: 74, height: 74, scale: 2, name: null } : null;
    const src = f => f.name !== 'viewer' ? null : g => g.name !== 'bootstrap_entities' ? null : h => h.name === 'count' ? people.length : h.name === 'version' ? String(Math.floor(Date.now() / 3600e3))
      : h.name === 'edges' ? people.map(x => (k => k.name !== 'node' ? null : (n => n.name === 'searchable' ? searchable(x) : n.name === 'category' ? (x.type === 'Page' ? 'Page' : 'Personne') : n.name === 'subtext' ? '' : n.name === 'structured_grammar_costs' ? [] : null))) : null;
    return { kind: 'served', name: name + ' (' + people.length + ')', body: G.resolve(sel, src, {}) };
  }
  // commentaires d'une publication du fil : node(fb_<id>)
  if (/CommentStream/.test(name) && account && /^fb_/.test(String(params.targetID || ''))) {
    const st = H.feed().find(x => 'fb_' + x.id === params.targetID);
    if (st) {
      const list = await H.comments(st);
      const root = sel.find(r => r.name === 'node') || sel[0];
      return { kind: 'served', name: name + ' (' + list.length + ')', body: { [params.targetID]: G.resolve(root.sel, FS.feedbackWithComments(st, list, params), {}) } };
    }
  }
  for (const root of sel) {
    const key = root.rootArgs && root.rootArgs.length && root.name !== 'viewer' ? String(root.rootArgs[0]) : (root.alias || root.name);
    const fake = fakeSrc(root.name);
    const src = real && root.name === 'viewer' ? (f => f.name === 'news_feed' ? FS.newsFeed(H.feed(), params) : fake(f)) : fake;
    out[key] = root.sel ? G.resolve(root.sel, src, {}) : null;
  }
  return { kind: real ? 'served' : 'fake', name, body: out };
}

// Lignes FQL minimales : l'app lit parfois [0] sans vérifier (gatekeepers, compteurs) -> plantage si la liste est vide.
// Notifications : tables notification / profile / square_profile_pic (requêtes groupées notification_sync)
const numId = v => /^\d{1,16}$/.test(String(v || '')) ? Number(v) : 0;
const htmlEsc = t => String(t || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
// title_html doit passer -[parseXHTML:error:] (sinon la notification est rejetée) : nom de l'expéditeur en <span class="blueName">
function notifHtml(n) {
  const t = String(n.text || ''), name = n.sender && n.sender.name, i = name ? t.indexOf(name) : -1;
  const x = s => htmlEsc(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
  return i >= 0 ? x(t.slice(0, i)) + '<span class="blueName">' + x(name) + '</span>' + x(t.slice(i + name.length)) : '<span>' + x(t) + '</span>';
}
const httpFb = u => String(u || 'https://www.facebook.com/notifications').replace(/^https:\/\/(www\.)?facebook\.com\//, 'http://www.facebook.com/');
function notifRow(n) {
  return { notification_id: String(n.id), recipient_id: numId(viewer().id), title_text: n.text || ' ', title_html: notifHtml(n), body_text: '', body_html: '',
    object_type: 'stream', object_id: String(n.id), is_unread: !n.read, is_unseen: !n.seen, is_hidden: false, is_mobile_ready: true,
    updated_time: n.time || now(), created_time: n.time || now(), icon_url: n.icon ? media(n.icon) : media(null), // jamais vide : -[FBRichTextImageAttachment hash] s'arrête sur une URL nulle
    sender_id: n.sender ? numId(n.sender.id) : 0, href: httpFb(n.url), mobile_href: httpFb(n.url), app_id: 0,
    // join_data (texte JSON d'un dictionnaire) : l'app y lit logging_data, action_type, show_beeper, badge_disabled… ; sinon la notification est rejetée
    join_data: JSON.stringify({ logging_data: {}, action_type: '', target_ent_id: 0, show_beeper: false, push_interim_text: '', badge_disabled: false,
      object_type: 'stream', recipient_id: numId(viewer().id), mobile_href: httpFb(n.url), href: httpFb(n.url) }) }; // join_data : texte JSON (null -> -[NSNull objectFromJSONString])
}
function notifSets(m) {
  if (!account) return null;
  const names = Object.keys(m), main = names.find(k => /FROM\s+notification\b/i.test(m[k]));
  if (!main) return null;
  const list = H.notifications().slice(0, 20), senders = new Map();
  for (const n of list) if (n.sender && numId(n.sender.id) && !senders.has(n.sender.id)) senders.set(n.sender.id, { ...n.sender, pic: n.img });
  const out = {};
  for (const k of names) {
    const q = m[k];
    if (k === main) out[k] = list.map(notifRow);
    else if (/FROM\s+profile\b/i.test(q)) out[k] = [...senders.values()].map(x => ({ id: numId(x.id), type: x.type === 'Page' ? 'page' : 'user', name: x.name || '', pic_square: x.pic ? media(x.pic) : '', url: 'https://m.facebook.com/' + x.id }));
    else if (/FROM\s+square_profile_pic\b/i.test(q)) out[k] = [...senders.values()].filter(x => x.pic).map(x => ({ id: numId(x.id), url: media(x.pic), size: 148 }));
    else out[k] = fqlRows(q);
  }
  return out;
}
function fqlRows(sql) {
  sql = String(sql || '');
  const table = ((/FROM\s+(\w+)/i.exec(sql) || [])[1] || '').toLowerCase();
  if (table === 'notification' && account) { // synchro des suppressions : identifiants des notifications existantes
    const l = H.notifications();
    return /SELECT\s+notification_id\s+FROM/i.test(sql) ? l.map(n => ({ notification_id: String(n.id) })) : l.slice(0, 20).map(notifRow);
  }
  if (table === 'project_gating') { // un interrupteur par nom demandé, tous désactivés
    const names = [...sql.matchAll(/'([\w.:-]+)'/g)].map(x => x[1]);
    return names.map(n => ({ project_name: n, result: false }));
  }
  const cols = ((/SELECT\s+([\s\S]+?)\s+FROM/i.exec(sql) || [])[1] || '').split(',').map(c => c.trim()).filter(Boolean);
  // fiche de l'utilisateur connecté (WHERE uid = me() / id = me()) : Messenger en a besoin pour garder ses discussions
  if (account && /\b(uid|id)\s*=\s*me\(\)/i.test(sql) && /^(user|profile|square_profile_pic)$/.test(table)) {
    const v = viewer(), id = String(v.id), c = (typeof MS !== 'undefined' && MS.contact(id)) || {}, full = c.name || v.name || 'Facebook', first = c.first || full.split(' ')[0];
    const pic = c.pic || v.pic;
    if (table === 'profile') return [{ id, name: full, type: 'user', pic_square: pic ? media(pic) : '', url: 'https://www.facebook.com/' + id }];
    if (table === 'square_profile_pic') return pic ? ((/size\s+IN\s*\(([^)]*)\)/i.exec(sql) || [, '88'])[1].split(',').map(Number).filter(Boolean)).map(size => ({ id, size, url: media(pic) })) : [];
    return [{ uid: id, first_name: first, middle_name: '', last_name: full.slice(first.length).trim(), username: c.username || '', contact_email: id + '@facebook.com', phones: [], is_pushable: true, has_messenger: true, is_messenger_user: true, last_active: { time: 0, active: false }, name: full }];
  }
  if (/count/i.test(table)) { // tables de compteurs (unified_message_count…) : une ligne à zéro. Ailleurs, liste vide (l'app la gère).
    const row = {}; for (const c of cols) { const k = (/\bas\s+(\w+)$/i.exec(c) || [])[1] || c.replace(/^.*\./, '').replace(/\W+/g, '_'); row[k] = /^(uid|id|user_id|viewer_id)$/.test(k) ? viewer().id : 0; }
    return [row];
  }
  return [];
}
// Boîte de réception de Messenger 6.x (requête groupée : threads, users, profiles, profile_pic_urls, thread_ids…)
const tid = k => 't_id.' + k;
// adresse d'une photo de message servie par le bridge (même chemin que messaging.getAttachment de l'app)
const attUrl = (aid, mid, preview) => `${PUBLIC || 'http://127.0.0.1:' + PORT}/method/messaging.getAttachment?aid=${encodeURIComponent(aid)}&mid=${encodeURIComponent('m_' + String(mid || '').replace(/^m_/, ''))}${preview ? '&preview=1' : ''}&format=binary`;
async function messengerSets(m) {
  const names = Object.keys(m); if (!account || !names.some(k => /FROM\s+unified_(thread|thread_sync|message)\b/i.test(m[k]))) return null;
  const me = String(viewer().id), all = MS.inbox(me), out = {};
  const keyOf = q => { const x = /thread_id\s*=\s*'t_id\.(\d+)'/i.exec(q) || /thread_fbid\s*=\s*'?(\d+)/i.exec(q); return x && x[1]; };
  // discussions visées par la requête principale (#threads / #group_conversations)
  const pick = q => {
    const k = keyOf(q); if (k) return all.filter(t => String(t.key) === k || t.alt === k);
    if (/favorite_id|messaging_favorite/i.test(q)) return [];
    let l = all; if (/is_group_conversation\s*=\s*1/i.test(q)) l = l.filter(t => t.group);
    const before = (/timestamp\s*<=?\s*(\d+)/i.exec(q) || [])[1]; if (before) l = l.filter(t => (t.last || 0) < +before); // « charger plus »
    const after = (/action_id\s*>\s*(\d+)/i.exec(q) || [])[1]; if (after) l = l.filter(t => (t.last || 0) * 1000 > +after); // synchro : changées depuis
    const lim = +((/limit\s+(\d+)/i.exec(q) || [])[1] || 40); return l.slice(0, Math.min(lim, 100));
  };
  const mainKey = names.find(k => /FROM\s+unified_thread(_sync)?\b/i.test(m[k]) && !/SELECT\s+thread_id\s*(,\s*folder[\s\S]*)?FROM/i.test(m[k]));
  const list = mainKey ? pick(m[mainKey]) : [];
  const msgKey = names.find(k => /FROM\s+unified_message\b/i.test(m[k]));
  let msgs = [], msgThread = null;
  if (msgKey) { const k = keyOf(m[msgKey]); msgThread = k ? MS.byId(me, k) : null; if (msgThread) msgs = await MS.messages(msgThread, me, +((/LIMIT\s+(\d+)/i.exec(m[msgKey]) || [])[1] || 20)); }
  const people = new Set([...list.flatMap(t => t.parts.map(String)), ...msgs.map(x => String(x.sender))]);
  const person = id => { const c = MS.contact(id) || {}; const full = c.name || (id === me ? viewer().name : 'Facebook'); const first = c.first || full.split(' ')[0]; return { id, full, first, last: full.slice(first.length).trim(), username: c.username || '', pic: c.pic || (id === me ? viewer().pic : null) }; };
  const pinfo = id => { id = String(id); const x = person(id); return { user_id: id, name: x.full, email: id + '@facebook.com' }; };
  const threadRow = t => ({
    thread_id: tid(t.key), thread_fbid: String(t.key), name: t.group ? (t.name || '') : '', title: t.titleText, pic_hash: '', mute: 0,
    snippet: String(t.snippet || ''), snippet_sender: pinfo([t.snippetSender, t.others[0], me].find(x => x && String(x) !== '0')), snippet_message_id: 'm_' + String(t.lastMid || ('mid.brigitte.' + t.key + '.' + (t.last || 0))).replace(/^m_/, ''), admin_snippet: '', // objet {user_id, name, email} (+[FBMParticipantInfo participantInfoFromJson:])
    senders: [[t.snippetSender, t.others[0]].find(x => x && String(x) !== '0')].filter(Boolean).map(pinfo), participants: t.parts.map(pinfo), former_participants: [], object_participants: [],
    num_messages: 0, num_photos: 0, timestamp: t.last || 0, action_id: String((t.last || 0) * 1000), last_visible_add_action_id: String((t.last || 0) * 1000),
    unread: !!t.unread, num_unread: t.unread ? 1 : 0, unseen: !!t.unread, single_recipient: t.group ? null : (t.others[0] ? String(t.others[0]) : null),
    can_reply: true, is_subscribed: true, archived: false, is_group_conversation: !!t.group });
  // message : champs optionnels absents plutôt que null (NSNull) ; offline_threading_id en nombre (-stringValue)
  const msgRow = x => ({ thread_id: tid(msgThread.key), message_id: 'm_' + String(x.mid).replace(/^m_/, ''), body: x.text || '', subject: '', sender: pinfo(x.sender),
    recipients: msgThread.parts.filter(p => String(p) !== String(x.sender)).map(pinfo), tags: ['inbox', 'source:web'], timestamp: x.ts || 0, action_id: String((x.ts || 0) * 1000),
    offline_threading_id: Number(String(x.otid || '').replace(/\D/g, '').slice(0, 15)) || (x.ts || 0) * 1000,
    ...((x.files || []).length ? { attachment_map: Object.fromEntries(x.files.map(f => { const u = attUrl(f.aid, x.mid), pu = attUrl(f.aid, x.mid, true);
      return [f.aid, { attach_id: f.aid, mime_type: f.mime, filename: f.aid + '.' + f.file.split('.').pop(), file_size: f.size || 0,
        image_data: { width: f.w || 0, height: f.h || 0, url: u, preview_url: pu, image_type: 1 }, preview_url: pu, url: u }]; })) } : {}) });
  for (const k of names) {
    const q = m[k];
    if (/FROM\s+unified_thread\b/i.test(q) && /SELECT\s+thread_id\s*(,\s*folder[\s\S]*)?FROM/i.test(q)) out[k] = pick(q).slice(0, 20).map(t => ({ thread_id: tid(t.key), folder: 'inbox', sync_sequence_id: '0' }));
    else if (/FROM\s+unified_thread_action\b/i.test(q)) out[k] = [];
    else if (/FROM\s+unified_thread_sync\b/i.test(q)) out[k] = (k === mainKey ? list : pick(q)).map(t => ({ ...threadRow(t), refetch_action_id: String((t.last || 0) * 1000), sync_change_type: '0' }));
    else if (/FROM\s+unified_thread\b/i.test(q) && /read_receipts/i.test(q)) out[k] = [];
    else if (/FROM\s+unified_thread\b/i.test(q)) out[k] = (k === mainKey ? list : pick(q)).map(threadRow);
    else if (/FROM\s+unified_message_count\b/i.test(q)) out[k] = [{ unseen_count: all.filter(t => t.unread).length }];
    else if (/FROM\s+unified_message\b/i.test(q)) out[k] = msgThread ? msgs.slice().reverse().map(msgRow) : [];
    else if (/FROM\s+user\b/i.test(q) && /favorite|friend\b/i.test(q)) out[k] = [];
    else if (/FROM\s+user\b/i.test(q)) out[k] = [...people].map(id => { const x = person(id); return { uid: id, username: x.username, first_name: x.first, middle_name: '', last_name: x.last, is_pushable: true, is_messenger_user: true, has_messenger: true, last_active: { time: 0, active: false }, can_invite_to_messenger: false }; });
    else if (/FROM\s+square_profile_pic\b/i.test(q)) out[k] = [...people].flatMap(id => { const x = person(id); const sizes = (/size\s+IN\s*\(([^)]*)\)/i.exec(q) || [, '88'])[1].split(',').map(Number).filter(Boolean); return x.pic ? sizes.map(size => ({ id, size, url: media(x.pic) })) : []; });
    else if (/FROM\s+profile\b/i.test(q) && /object_participants/i.test(q)) out[k] = [];
    else if (/FROM\s+profile\b/i.test(q)) out[k] = [...people].map(id => ({ id, name: person(id).full }));
    else if (/FROM\s+messaging_favorite\b/i.test(q)) out[k] = [];
    else out[k] = fqlRows(q);
  }
  return out;
}
async function fql(p, multi) {
  let m = null; const raw = p.q || p.queries || p.query || '';
  if (/^\s*\{/.test(raw)) try { m = JSON.parse(raw); } catch { }
  if (m) {
    const msg = await messengerSets(m);
    if (msg) { const sets = Object.keys(m).map(k => ({ name: k, fql_result_set: msg[k] || [] })); return { kind: 'served', name: 'fql messenger ' + Object.keys(m).filter(k => (msg[k] || []).length).map(k => k + ' ' + msg[k].length).join(', '), body: multi === 'graph' ? { data: sets } : sets }; }
    const ns = notifSets(m);
    if (ns) { const sets = Object.keys(m).map(k => ({ name: k, fql_result_set: ns[k] })); return { kind: 'served', name: 'fql notifications (' + ns[Object.keys(m)[0]].length + ')', body: multi === 'graph' ? { data: sets } : sets }; }
    const sets = Object.keys(m).map(k => ({ name: k, fql_result_set: fqlRows(m[k]) }));
    return { kind: 'fake', name: 'fql ' + Object.keys(m).join(','), body: multi === 'graph' ? { data: sets } : sets };
  }
  const table = (/FROM\s+(\w+)/i.exec(raw) || [])[1] || '?';
  const rows = fqlRows(raw);
  return { kind: 'fake', name: 'fql ' + table, body: multi === 'graph' ? { data: rows } : rows };
}

// Une requête de l'app (aussi utilisé pour chaque élément d'un batch)
async function handle(method, pathname, p) {
  const ep = pathname.replace(/\/+/g, '/');
  // Messenger : attente des nouveaux messages (tweak Brigitte, long-poll VoIP) -> { seq, events:[{key, thread_id, text, name…}] }
  if (ep === '/_brpoll') {
    if (account) MS.setViewer(viewer().id);
    const r = await MS.poll(+p.since || 0, Math.min(+p.wait || 25, 50) * 1000);
    return { kind: 'served', name: 'messenger poll (' + r.events.length + ')', body: { seq: r.seq, events: r.events.map(e => ({ ...e, thread_id: tid(e.key), name: e.name || (MS.contact(e.sender) || {}).name || 'Messenger' })) } };
  }
  // Messenger 2.x : envoi (POST sur la racine : id=t_id.<clé>, message, offline_threading_id) et lecture (POST tags name=read)
  if (method === 'POST' && (ep === '/' || ep === '') && /^t_id\./.test(String(p.id || '')) && p.message != null) {
    const t = MS.byId(String(viewer().id), String(p.id).slice(5));
    if (!t) return { kind: 'error', name: 'messenger send (discussion inconnue)', body: { error: { message: 'Unknown thread', type: 'OAuthException', code: 100 } } };
    if (process.env.MSG_SEND !== '1') return { kind: 'fake', name: 'messenger send (désactivé, MSG_SEND=1 pour envoyer)', body: { id: 'm_mid.brigitte.' + Date.now() } };
    const media = (() => { try { const x = JSON.parse(p.media || '[]'); return (Array.isArray(x) ? x : [x]).map(String); } catch { return String(p.media || '').split(',').filter(Boolean); } })();
    try { const mid = await MS.send(t, String(p.message), media); return { kind: 'served', name: 'messenger send' + (media.length ? ' + ' + media.length + ' photo(s)' : ''), body: { id: 'm_' + String(mid).replace(/^m_/, '') } }; }
    catch (e) { return { kind: 'error', name: 'messenger send : ' + e.message, body: { error: { message: e.message, code: 1 } } }; }
  }
  // nouveau message vers des personnes (bouton « Message ») : to=[id] -> messenger.com/t/<id> (discussion à deux)
  if (method === 'POST' && (ep === '/' || ep === '') && p.message != null && p.to && !p.id) {
    let ids = []; try { ids = JSON.parse(p.to); } catch { ids = String(p.to).split(','); }
    ids = (Array.isArray(ids) ? ids : [ids]).map(x => String(x && x.id || x).replace(/\D/g, '')).filter(Boolean);
    if (ids.length !== 1) return { kind: 'error', name: 'messenger send to (groupe non géré)', body: { error: { message: 'Group creation not supported', code: 1 } } };
    if (process.env.MSG_SEND !== '1') return { kind: 'fake', name: 'messenger send to (désactivé)', body: { id: 'm_mid.brigitte.' + Date.now() } };
    try { const mid = await MS.send({ key: ids[0], href: `/t/${ids[0]}/` }, String(p.message)); return { kind: 'served', name: 'messenger send to ' + ids[0], body: { id: 'm_' + String(mid).replace(/^m_/, '') } }; }
    catch (e) { return { kind: 'error', name: 'messenger send to : ' + e.message, body: { error: { message: e.message, code: 1 } } }; }
  }
  // Messenger : photo envoyée depuis l'app = 1) POST me/photos (source=fichier) -> {id}  2) message avec media=[id]
  if (method === 'POST' && /^\/me\/photos$/i.test(decodeURIComponent(ep)) && APP !== 'facebook') {
    const f = (FILES.get(p) || {}).source || Object.values(FILES.get(p) || {})[0];
    if (!f || !f.data || !f.data.length) return { kind: 'error', name: 'messenger photo (pas de fichier)', body: { error: { message: 'No photo', code: 1 } } };
    const id = MS.storeUpload(f.data, f.type || 'image/jpeg');
    return { kind: 'served', name: 'messenger photo reçue (' + Math.round(f.data.length / 1024) + ' Ko)', body: { id } };
  }
  if (method === 'POST' && ep === '/tags' && p.name === 'read') return { kind: 'served', name: 'messenger lu', body: true };
  if (method === 'POST' && /^\/me\/threads\/inbox$/i.test(decodeURIComponent(ep))) return { kind: 'served', name: 'messenger inbox vue', body: true };
  // auth.getSessionForApp : laisser vide. Y répondre par une session fait déconnecter l'app 2 s plus tard (auth.logout).
  if (/auth\.getSessionForApp$/.test(ep)) return { kind: 'served', name: 'auth.getSessionForApp', body: {} };
  if (/auth\.login$/.test(ep) || p.method === 'auth.login') {
    const v = viewer();
    return { kind: 'served', name: ep.split('/').pop(), body: { session_key: 'brigitte.' + v.id, uid: +v.id, secret: 'brigitte', access_token: TOKEN, machine_id: 'brigitte', confirmed: true, identifier: p.email || 'brigitte', session_cookies: [] } };
  }
  // developers.facebook.com : descriptions des dialogues de la plateforme. Vers le vrai Facebook avec le jeton du bridge,
  // la réponse « 190 Bad signature » faisait déconnecter l'app (Session expirée).
  if (/^\/resources\//.test(ep)) return { kind: 'served', name: 'developers ' + ep, body: {} };
  // notifications vues / lues (état local : facebook.com n'est pas modifié)
  if (/notifications\.mark(Read|Seen)$/.test(ep) || (method === 'POST' && /\/notifications$/.test(ep))) {
    const ids = String(p.notification_ids || p.notification_id || '').split(',').filter(Boolean);
    if (/markRead/.test(ep) || p.unread === '0' || p.unread === 'false' || p.read) H.markNotifs({ read: ids.length ? ids : [ep.split('/')[1]] }); else H.markNotifs({ allSeen: true });
    return { kind: 'served', name: 'notifications vues/lues ' + ep, body: true };
  }
  // recherche de l'app (FBSimpleSearchTypeaheadRequest) : ubersearch.get -> liste {text, uid, type, category, subtext, photo, path…}
  if (/ubersearch\.get$/.test(ep) || p.method === 'ubersearch.get') {
    const q = String(p.query || '').trim();
    if (!account || q.length < 2) return { kind: 'served', name: 'ubersearch « ' + q + ' » (trop court)', body: [] };
    const allow = new Set((String(p.filter || '').match(/[a-z_]+/g) || ['user', 'page', 'group']));
    const nq = q.toLowerCase();
    const local = H.knownPeople().filter(x => x.name.toLowerCase().includes(nq));
    const remote = await H.searchPeople(q);
    const kind = x => x.type === 'Page' ? 'page' : x.type === 'Group' ? 'group' : 'user';
    const seen = new Set(), list = [...local, ...remote].filter(x => allow.has(kind(x)) && !seen.has(x.id) && seen.add(x.id)).slice(0, +p.limit || 10);
    const label = { page: 'Page', group: 'Groupe', user: 'Personne' };
    const body = list.map(x => ({ text: x.name, uid: numId(x.id) || x.id, type: kind(x), category: label[kind(x)], subtext: '', photo: media(x.pic),
      path: 'https://www.facebook.com/' + x.id, native_ios_url: (kind(x) === 'group' ? 'fb://group/' : kind(x) === 'page' ? 'fb://page/' : 'fb://profile/') + x.id,
      is_verified: !!x.verified, friendship_status: kind(x) === 'user' ? 'CAN_REQUEST' : null, can_like: kind(x) === 'page', client_token: '', saved_state: '' }));
    return { kind: 'served', name: 'ubersearch « ' + q + ' » (' + body.length + ')', body };
  }
  // recherche tapée : liste de résultats (personnes) pour FBGraphSearchTypeaheadResultParser
  if (/graphsearchtypeahead\.get$/.test(ep) || p.method === 'graphsearchtypeahead.get') {
    let q = String(p.query || p.q || p.value || '');
    if (/^\s*[\[{]/.test(q)) { try { const j = JSON.parse(q); q = [].concat(j).map(x => typeof x === 'string' ? x : x.text || x.value || '').join(' '); } catch { } }
    q = q.trim();
    if (!account || q.length < 2) return { kind: 'served', name: 'recherche « ' + q + ' » (trop court)', body: [] };
    const local = H.knownPeople().filter(x => x.name.toLowerCase().includes(q.toLowerCase()));
    const remote = await H.searchPeople(q);
    const seen = new Set(), people = [...local, ...remote].filter(x => !seen.has(x.id) && seen.add(x.id)).slice(0, +p.max_results || 12);
    const kind = x => x.type === 'Page' ? 'page' : x.type === 'Group' ? 'group' : 'user';
    const label = { page: 'Page', group: 'Groupe', user: 'Personne' };
    const body = people.map((x, i) => ({ semantic: x.id, result_type: kind(x), grammar_type: kind(x), name: x.name, text: x.name,
      category: label[kind(x)], subtext: '', photo64: media(x.pic), path: 'https://www.facebook.com/' + x.id, uid: x.id, is_verified: !!x.verified,
      friendship_status: kind(x) === 'user' ? 'CAN_REQUEST' : null, can_like: kind(x) === 'page', saved_state: '', matched_pos: i, native_ios_url: (kind(x) === 'group' ? 'fb://group/' : kind(x) === 'page' ? 'fb://page/' : 'fb://profile/') + x.id }));
    return { kind: 'served', name: 'recherche « ' + q + ' » (' + body.length + ')', body };
  }
  if (ep.startsWith('/graphql')) return graphql(p);
  if (ep === '/fql') return fql(p, 'graph');
  if (/fql\.multiquery$/.test(ep)) return fql(p, 'rest');
  if (/fql\.query$/.test(ep)) return fql(p, 'rest1');
  if (/logging\.clientevent$|registerPushCallback$|\/attributions$/.test(ep)) return { kind: 'served', name: ep.split('/').pop(), body: true };
  if (/^\/method\//.test(ep)) return { kind: 'unknown', name: ep.slice(8), body: {} };
  return { kind: 'unknown', name: method + ' ' + ep, body: { data: [] } };
}

async function batch(p) {
  let items = []; try { items = JSON.parse(p.batch || '[]'); } catch { }
  const results = {}, out = [], names = [], keys = [];
  for (const it of items) {
    if (it.depends_on && it.continue_if_truthy) { // on ne sert pas de page suivante : has_next_page est faux
      const [ref, jp] = it.continue_if_truthy.split(':');
      const val = jp && results[ref] ? jp.replace(/^\$\./, '').split('.').reduce((o, k) => o && o[k], results[ref]) : null;
      if (!val) { out.push(null); keys.push(it.name); continue; }
    }
    // {result=BATCH_0:$.viewer.news_feed.page_info.end_cursor} : valeur tirée d'une réponse précédente du même batch
    const relUrl = String(it.relative_url || '').replace(/%7Bresult%3D(\w+)%3A%24\.([\w.]+)%7D|\{result=(\w+):\$\.([\w.]+)\}/g, (m, a, b, c, d) => {
      const v = String((b || d).split('.').reduce((o, k) => o && o[k], results[a || c]) ?? ''); return encodeURIComponent(v); });
    const [rp, rq] = relUrl.split('?');
    const sub = { ...qs.parse(rq || ''), ...(it.body ? qs.parse(it.body) : {}) };
    const r = await handle(it.method || 'GET', '/' + rp.replace(/^\//, ''), sub);
    results[it.name] = r.body; names.push(r.name);
    out.push({ code: 200, headers: [{ name: 'Content-Type', value: 'application/json' }], body: JSON.stringify(r.body) }); keys.push(it.name);
  }
  // flush=1 : réponse en flux, un morceau HTTP par requête du batch, chacun = {"BATCH_n": {code, headers, body}} ou {"BATCH_n": null}
  if (String(p.flush) === '1') return { kind: 'served', name: 'batch (flux): ' + names.join(', '), body: out, stream: out.map((v, i) => ({ [keys[i] || 'BATCH_' + i]: v })) };
  return { kind: 'served', name: 'batch: ' + names.join(', '), body: out };
}

// multipart/form-data : champs texte (les fichiers sont gardés à part dans p._files, nom -> Buffer)
const FILES = new WeakMap(); // paramètres -> fichiers envoyés (photo…)
function multipartFields(body, ct) {
  const b = (/boundary="?([^";]+)"?/i.exec(ct) || [])[1]; if (!b) return {};
  const out = {}, files = {}, sep = Buffer.from('--' + b);
  let i = body.indexOf(sep);
  while (i >= 0) {
    const start = i + sep.length; if (body.slice(start, start + 2).toString() === '--') break;
    const next = body.indexOf(sep, start); if (next < 0) break;
    const part = body.slice(start + 2, next - 2), h = part.indexOf('\r\n\r\n');
    if (h > 0) {
      const head = part.slice(0, h).toString('utf8'), data = part.slice(h + 4);
      const name = (/name="([^"]*)"/i.exec(head) || [])[1], fn = (/filename="([^"]*)"/i.exec(head) || [])[1];
      if (name != null) { if (fn != null) files[name] = { filename: fn, type: (/content-type:\s*([^\r\n]+)/i.exec(head) || [])[1] || '', data }; else out[name] = data.toString('utf8'); }
    }
    i = next;
  }
  if (Object.keys(files).length) Object.defineProperty(out, '_files', { value: files, enumerable: false });
  return out;
}

// ---------- panneau ----------
let PANEL = ''; try { PANEL = fs.readFileSync(path.join(__dirname, 'panel.html'), 'utf8'); } catch { }
const json = (res, code, o) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
const isLocal = req => /^(::1|127\.|::ffff:127\.)/.test(req.socket.remoteAddress || '');
let connecting = false;

async function panel(req, res, url, body) {
  if (!isLocal(req)) { res.writeHead(403); return res.end('local only'); }
  const p = url.pathname;
  if (p === '/panel' || p === '/panel/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(PANEL); }
  if (p === '/panel/api/state') {
    const unknown = {}; for (const e of LOG) if (e.kind === 'unknown') { const k = e.name; unknown[k] = unknown[k] || { name: k, n: 0, last: 0 }; unknown[k].n++; unknown[k].last = e.t; }
    const queries = {}; for (const e of LOG) if (e.kind === 'fake' && e.name) { queries[e.name] = (queries[e.name] || 0) + 1; }
    return json(res, 200, {
      account: account ? { ...account.viewer, picUrl: account.viewer.pic ? '/m/' + b64(account.viewer.pic) : null, checked: account.checked } : null,
      connecting, lastApp, public: PUBLIC, port: PORT, total: seq,
      counts: LOG.reduce((o, e) => (o[e.kind] = (o[e.kind] || 0) + 1, o), {}),
      engine: H.status(), messenger: MS.status(),
      inbox: account ? MS.inbox(String(viewer().id)).slice(0, 30).map(t => ({ title: t.titleText, snippet: String(t.snippet || '').slice(0, 90), unread: !!t.unread, group: !!t.group, e2ee: !!(t.e2ee || (t.page && t.page.e2ee)), src: t.pageOnly ? 'page' : 'ls', parts: t.parts.length })) : [],
      notifs: H.notifications().slice(0, 25).map(n => ({ text: n.text.slice(0, 140), time: n.time, seen: n.seen, read: n.read, type: n.type })),
      feed: H.feed().slice(0, 30).map(x => ({ who: x.actor && x.actor.name, text: (x.text || '').slice(0, 140), photos: x.photos.length, likes: x.likes, comments: x.comments, time: x.time, link: !!x.link })),
      unknown: Object.values(unknown).sort((a, b) => b.n - a.n), fakeQueries: Object.entries(queries).sort((a, b) => b[1] - a[1]),
    });
  }
  if (p === '/panel/api/log') {
    const since = +url.searchParams.get('since') || 0;
    return json(res, 200, LOG.filter(e => e.id > since).map(({ id, t, m, path: pa, name, kind, len }) => ({ id, t, m, path: pa, name, kind, len })));
  }
  const one = /^\/panel\/api\/log\/(\d+)$/.exec(p);
  if (one) { const e = LOG.find(x => x.id === +one[1]); return e ? json(res, 200, e) : json(res, 404, {}); }
  if (req.method === 'POST' && p === '/panel/api/notifs/simulate') { H.simulateUnseen(+url.searchParams.get('n') || 3); return json(res, 200, { ok: true }); }
  if (req.method === 'POST' && p === '/panel/api/probe') { const files = await H.probe(String(url.searchParams.get('url')), String(url.searchParams.get('tag') || 'probe').replace(/\W/g, '')); return json(res, 200, { files }); }
  if (req.method === 'POST' && p === '/panel/api/messenger/pin') { if (!account) return json(res, 400, { error: 'pas de compte' }); let f = {}; try { f = JSON.parse(body.toString('utf8')); } catch { } return json(res, 200, await H.messengerPin(f.pin)); }
  if (p === '/panel/api/messenger/thread') { if (!account) return json(res, 400, { error: 'pas de compte' }); return json(res, 200, await H.messengerThread(String(url.searchParams.get('href') || ''), +url.searchParams.get('max') || 40)); }
  if (req.method === 'POST' && p === '/panel/api/messenger/test-event') { const k = String(url.searchParams.get('key') || ''); const c = MS.contact(k) || {}; MS.emit({ key: k, mid: null, text: String(url.searchParams.get('text') || 'test'), sender: k, name: c.name || 'Test', ts: Date.now() }); return json(res, 200, { ok: true }); }
  if (req.method === 'POST' && p === '/panel/api/messenger/probe') { if (!account) return json(res, 400, { error: 'pas de compte' }); return json(res, 200, await H.probeMessenger()); }
  if (req.method === 'POST' && p === '/panel/api/feed/level') { require('./lib/feed').level = +url.searchParams.get('v') || 9; return json(res, 200, { level: require('./lib/feed').level }); }
  if (req.method === 'POST' && p === '/panel/api/feed/refresh') { if (!account) return json(res, 400, { ok: false }); const ok = await H.run(); return json(res, 200, { ok, engine: H.status() }); }
  if (req.method === 'POST' && p === '/panel/api/clear') { LOG.length = 0; return json(res, 200, { ok: true }); }
  if (req.method === 'POST' && p === '/panel/api/disconnect') {
    await H.stop(); H.clear(); account = null; saveAccount(); try { fs.rmSync(path.join(DATA, 'chromium'), { recursive: true, force: true }); } catch { }
    return json(res, 200, { ok: true });
  }
  if (req.method === 'POST' && p === '/panel/api/recheck' && account) {
    if (connecting) return json(res, 409, { ok: false, reason: 'busy' });
    connecting = true;
    try { await H.stop(); const r = await require('./lib/fbaccount').check(account.cookies, DATA); H.start(); if (r.ok) { account.viewer = { id: r.id, name: r.name, pic: r.pic }; account.checked = Date.now(); saveAccount(); } return json(res, 200, r); }
    catch (e) { return json(res, 500, { ok: false, reason: 'error', message: e.message }); } finally { connecting = false; }
  }
  if (req.method === 'POST' && p === '/panel/api/connect') {
    let f = {}; try { f = JSON.parse(body.toString('utf8')); } catch { }
    const c = { c_user: String(f.c_user || '').trim(), xs: decodeURIComponent(String(f.xs || '').trim()), datr: String(f.datr || '').trim(), fr: String(f.fr || '').trim() };
    if (!/^\d{5,20}$/.test(c.c_user) || c.xs.length < 10) return json(res, 400, { ok: false, reason: 'format' });
    if (connecting) return json(res, 409, { ok: false, reason: 'busy' });
    connecting = true;
    try {
      await H.stop(); // le profil Chromium ne peut être ouvert qu'une fois
      const r = await require('./lib/fbaccount').check(c, DATA);
      if (r.ok) { account = { cookies: c, viewer: { id: r.id, name: r.name, pic: r.pic }, checked: Date.now() }; saveAccount(); }
      if (account) { H.start(); MS.start(); }
      return json(res, 200, r);
    } catch (e) { return json(res, 500, { ok: false, reason: 'error', message: e.message }); }
    finally { connecting = false; }
  }
  json(res, 404, {});
}

http.createServer((req, res) => {
  const ch = []; req.on('data', c => ch.push(c)); req.on('end', async () => {
    let body = Buffer.concat(ch);
    if (/gzip/.test(req.headers['content-encoding'] || '')) try { body = zlib.gunzipSync(body); } catch { }
    let url; try { url = new URL('http://x' + String(req.url).replace(/^\/+/, '/')); } catch { res.writeHead(400); return res.end(); }
    if (ENGINE && url.pathname === '/_xbridge/status') { // état lu par le panel Brigitte
      if (APP === 'messenger') { const m = MS.status(); return json(res, 200, { harvester: { loggedIn: m.running ? true : null, lastRun: m.at || null, passes: m.procs, collected: m.threads, lastError: m.error }, viewer: account && account.viewer ? account.viewer.name : null }); }
      const g = H.status();
      return json(res, 200, { harvester: { loggedIn: g.loggedIn, lastRun: g.lastOk || g.lastRun || null, passes: g.passes, collected: g.count, lastError: g.lastError }, viewer: account && account.viewer ? account.viewer.name : null });
    }
    if (ENGINE && url.pathname === '/_brigitte/pin' && req.method === 'POST' && req.headers['x-brigitte-internal'] === process.env.BRIGITTE_INTERNAL) {
      // code PIN Messenger tapé dans le panel Brigitte : restauration de l'historique chiffré dans ce moteur (jamais gardé ni journalisé)
      let f = {}; try { f = JSON.parse(body.toString('utf8')); } catch { }
      try { const r = await H.messengerPin(String(f.pin || '')); return json(res, 200, r); } catch (e) { return json(res, 200, { ok: false, reason: 'error', message: e.message }); }
    }
    if (ENGINE && req.headers['x-brigitte-base']) PUBLIC = String(req.headers['x-brigitte-base']); // images : /brigitte/client/<id>/m/…
    if (!ENGINE && url.pathname.startsWith('/panel')) return panel(req, res, url, body).catch(e => json(res, 500, { error: e.message }));
    if (url.pathname === '/ph.jpg') { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); return res.end(PH); }
    if (url.pathname.startsWith('/m/')) return proxyMedia(res, url.pathname.slice(3));
    { const pm = /^\/(\d{5,20})\/picture\/?$/.exec(url.pathname); // photo de profil (Graph) : celle du contact messenger.com
      if (pm) { const c = MS.contact(pm[1]) || {}; const pic = c.pic || (account && account.viewer && String(account.viewer.id) === pm[1] ? account.viewer.pic : null);
        if (pic) return proxyMedia(res, b64(pic)); res.writeHead(302, { Location: '/ph.jpg' }); return res.end(); } }
    // Messenger : photo / vidéo d'un message (messaging.getAttachment?aid=&mid=&preview=&format=binary) depuis le cache du bridge
    if (/messaging\.getAttachment$/i.test(url.pathname) || url.searchParams.get('method') === 'messaging.getAttachment') {
      const f = MS.mediaFile(url.searchParams.get('aid') || '');
      record({ m: req.method, path: url.pathname, name: 'messenger pièce jointe ' + (f ? f.kind : 'absente'), kind: f ? 'served' : 'unknown', len: f ? f.size : 0, params: { aid: url.searchParams.get('aid'), preview: url.searchParams.get('preview') }, resp: '' });
      if (!f || !fs.existsSync(f.path)) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': f.mime, 'Content-Length': fs.statSync(f.path).size, 'Cache-Control': 'max-age=86400' });
      return fs.createReadStream(f.path).pipe(res);
    }
    // requête de l'app
    if (!ENGINE && !isLocal(req) && req.headers.host) PUBLIC = 'http://' + req.headers.host;
    const ua = String(req.headers['user-agent'] || '');
    if (/FBAN\/FBIOS/.test(ua)) lastApp = { t: Date.now(), ip: req.socket.remoteAddress, ver: (/FBAV\/([\d.]+)/.exec(ua) || [])[1], dev: (/FBDV\/([\w,]+)/.exec(ua) || [])[1], ios: (/FBSV\/([\d.]+)/.exec(ua) || [])[1] };
    const ct = String(req.headers['content-type'] || '');
    const mp = /multipart\/form-data/.test(ct) ? multipartFields(body, ct) : null;
    const p = { ...Object.fromEntries(url.searchParams), ...(/x-www-form-urlencoded/.test(ct) ? qs.parse(body.toString('utf8')) : mp || {}) };
    if (mp && mp._files) FILES.set(p, mp._files);
    if (body.length && !Object.keys(p).filter(k => k !== 'token').length) { p._ct = ct; p._raw = body.toString('latin1').slice(0, 20000); }
    delete p.token; // jeton Brigitte ajouté par le tweak
    let r;
    try { r = url.pathname === '/' && p.batch ? await batch(p) : await handle(req.method, url.pathname, p); }
    catch (e) { r = { kind: 'error', name: url.pathname, body: { error: { message: e.message } } }; }
    const out = JSON.stringify(r.body);
    const safe = { ...p }; for (const k of ['access_token', 'password', 'pass', 'credentials']) if (safe[k]) safe[k] = '•••';
    record({ m: req.method, path: url.pathname, name: r.name, kind: r.kind, len: out.length, params: safe, resp: out.length > 60000 ? out.slice(0, 60000) + '…' : out });
    // nom de la requête servie (et « unknown » si le bridge ne la connaît pas) : noté par Brigitte dans le journal des requêtes
    try { res.setHeader('X-BR-Name', encodeURIComponent(`${r.kind}:${r.name || ''}`.slice(0, 400))); } catch { }
    if (r.stream) { // un morceau HTTP (Transfer-Encoding: chunked) par élément
      res.writeHead(200, { 'Content-Type': 'application/json' });
      for (const part of r.stream) res.write(JSON.stringify(part) + '\r\n');
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(out);
  });
}).on('clientError', (e, sock) => sock.destroy()).on('error', e => { console.error('écoute impossible :', e.code || e.message); process.exit(1); }).listen(PORT, process.env.HOST || '0.0.0.0', async () => {
  console.log(ENGINE ? `FBBridge (moteur Brigitte) sur ${process.env.HOST || '0.0.0.0'}:${PORT}` : `FBBridge sur :${PORT} — panneau http://127.0.0.1:${PORT}/panel`);
  if (!account) return;
  if (ENGINE && !account.checked) { // première fois : vérifie la session, lit le nom et la photo, puis lance le moteur
    try { const r = await require('./lib/fbaccount').check(account.cookies, DATA); if (r.ok) { account.viewer = { id: r.id, name: r.name, pic: r.pic }; account.checked = Date.now(); saveAccount(); } console.log('session :', r.ok ? 'ok' : r.reason); }
    catch (e) { console.log('session : erreur', e.message); }
  }
  // moteur Brigitte : Facebook = fil d'actualité, Messenger = page messenger.com seule ; local : les deux
  if (APP !== 'messenger') H.start();
  if (APP !== 'facebook') { MS.setViewer(viewer().id); MS.start(); }
});

process.on('uncaughtException', e => console.error('erreur', e));
// arrêt propre (moteur arrêté ou mis en veille par Brigitte) : Chromium est fermé avant de quitter, sinon ses processus restent en mémoire
let quitting = false;
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => {
  if (quitting) return; quitting = true;
  setTimeout(() => process.exit(0), 6000).unref();
  try { await H.stop(); } catch { }
  process.exit(0);
});
