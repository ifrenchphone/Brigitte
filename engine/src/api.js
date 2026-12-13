import express from 'express';
import { cfg } from './config.js';
import { logger } from './log.js';
import { store, kv, db } from './db.js';
import { checkKey, extractKey, hasAnyKey, generateKey, listKeys } from './keys.js';
import { harvester } from './harvester.js';
import { mapTweet, mapTweets, mapUser, mapDm, mapSearchResults, mapTypeaheadUser } from './mapv1.js';
import { bus } from './bus.js';

const log = logger('api');
export const router = express.Router();

// --- helpers ---------------------------------------------------------------

const qp = (req) => ({
  count: parseInt(req.query.count, 10) || 20,
  sinceId: req.query.since_id ? String(req.query.since_id) : null,
  maxId: req.query.max_id ? String(req.query.max_id) : null,
});

const err = (res, code, message, http = 400) =>
  res.status(http).json({ errors: [{ code, message }] });

const resolveUser = (id) => store.userById(id);

function selfUser() {
  if (!cfg.screenName) return null;
  return store.userByScreenName(cfg.screenName);
}

// --- authentification ------------------------------------------------------

/**
 * L'app iOS 6 signe en OAuth 1.0a avec un consumer secret qu'on ne partage
 * pas : on ne vérifie donc pas la signature, seulement la clé XBridge
 * (champ « api » du tweak, ou mot de passe xAuth).
 */
// Format d'une clé XBridge : xb_ suivi d'au moins 16 caractères de l'alphabet.
const KEY_SHAPE = /^xb_[a-z0-9]{16,}$/;

export function auth(req, res, next) {
  const key = extractKey(req);

  // Clé exacte présente en base : cas nominal.
  if (checkKey(key)) { req.apiKey = key; return next(); }

  // Tolérant (défaut) : tout token BIEN FORMÉ (xb_…) est accepté même s'il
  // n'est plus dans la base. Indispensable en pratique : regénérer la clé
  // (chaque install en crée une neuve) laisse l'app avec un ancien token
  // xb_ mémorisé au login, sinon rejeté en boucle en 401. Deviner un xb_ +
  // 24 caractères aléatoires reste hors de portée, donc l'accès reste fermé
  // aux requêtes sans token. Mettre STRICT_AUTH=true pour exiger la base.
  if (key && KEY_SHAPE.test(key) && !cfg.strictAuth) {
    req.apiKey = key;
    return next();
  }

  // Lecture ouverte : l'app iOS 6 ne signe pas toujours ses requêtes (host
  // custom sans OAuth). On sert donc les GET sans token. Les écritures (POST)
  // restent protégées. Désactivable via OPEN_READ=false.
  if (cfg.openRead && req.method === 'GET') return next();

  if (!hasAnyKey()) {
    log.warn('aucune clé API définie — accès ouvert ! lance `xbridge keygen`');
    return next();
  }

  // Diagnostic : dire POURQUOI ça rejette (aucun token vs token mal formé).
  const auth = req.headers.authorization || '';
  log.warn(key
    ? `auth refusée : token « ${String(key).slice(0, 10)}… » non reconnu`
    : `auth refusée : aucun token dans la requête (Authorization: ${auth.slice(0, 24) || 'absent'})`);
  return err(res, 215, 'Bad Authentication data.', 401);
}

// --- OAuth / xAuth ---------------------------------------------------------

router.post('/oauth/request_token', (req, res) => {
  res.type('text/plain').send(
    'oauth_token=xbridge-request-token&oauth_token_secret=xbridge&oauth_callback_confirmed=true'
  );
});

/**
 * xAuth : l'app envoie x_auth_username / x_auth_password.
 * Le mot de passe attendu est la clé XBridge. On renvoie cette même clé comme
 * oauth_token, donc toutes les requêtes suivantes sont authentifiées.
 */
router.post('/oauth/access_token', (req, res) => {
  const body = req.body || {};
  const pass = String(body.x_auth_password || body.password || '').trim();
  const user = selfUser();
  const screenName = String(body.x_auth_username || cfg.screenName || 'me').replace(/^@/, '');

  if (hasAnyKey() && !checkKey(pass)) {
    return res.status(401).type('text/plain').send('Invalid xAuth credentials.');
  }
  const token = checkKey(pass) ? pass : (listKeys()[0]?.key || generateKey('auto'));

  res.type('text/plain').send(
    `oauth_token=${encodeURIComponent(token)}` +
    `&oauth_token_secret=${encodeURIComponent(token)}` +
    `&user_id=${encodeURIComponent(user?.id_str || '0')}` +
    `&screen_name=${encodeURIComponent(user?.screen_name || screenName)}` +
    `&x_auth_expires=0`
  );
});

// --- timelines -------------------------------------------------------------

router.get('/1.1/statuses/home_timeline.json', auth, (req, res) => {
  const tweets = store.timeline('home', qp(req));
  if (!tweets.length) harvester.pass().catch(() => {});
  res.json(mapTweets(tweets));
});

router.get('/1.1/statuses/mentions_timeline.json', auth, (req, res) => {
  const opts = qp(req);
  let tweets = store.timeline('mentions', opts);
  if (cfg.screenName) {
    const needle = `@${cfg.screenName.toLowerCase()}`;
    tweets = tweets.filter((t) => t.text?.toLowerCase().includes(needle)
      || t.entities?.user_mentions?.some(
        (m) => m.screen_name?.toLowerCase() === cfg.screenName.toLowerCase()));
  }
  res.json(mapTweets(tweets));
});

router.get('/1.1/statuses/user_timeline.json', auth, async (req, res) => {
  const opts = qp(req);
  let sn = String(req.query.screen_name || '').replace(/^@/, '');
  const uid = req.query.user_id ? String(req.query.user_id) : null;

  // Clic sur un profil dans le feed : l'app envoie souvent user_id, pas
  // screen_name. On résout le @ depuis le cache pour pouvoir aller chercher
  // ses tweets en direct.
  if (!sn && uid) {
    const u = store.userById(uid);
    if (u) sn = u.screen_name;
  }
  if (!sn) sn = cfg.screenName || '';
  if (!sn) return err(res, 25, 'screen_name or user_id required');

  let tweets = store.userTimeline(sn, opts);
  // Le cache ne contient souvent que les quelques tweets du compte vus dans
  // le feed : on recharge le profil depuis X s'il n'a pas été chargé depuis
  // PROFILE_TTL. Pagination « voir plus ancien » (max_id) sans assez
  // d'historique : on descend en profondeur dans le profil.
  const key = sn.toLowerCase();
  const stale = Date.now() - (profileFetchedAt.get(key) || 0) > PROFILE_TTL;
  const needDeep = !!opts.maxId && tweets.length < opts.count;
  if ((stale && !opts.maxId) || needDeep) {
    try {
      await fetchProfile(sn, Math.max(opts.count, 40), needDeep);
      tweets = store.userTimeline(sn, opts);
    } catch (e) { log.warn('user_timeline live:', e.message); }
  }
  res.json(mapTweets(tweets));
});

// L'app demande souvent le même profil plusieurs fois d'affilée (profil,
// onglet tweets, rafraîchissement) : un seul chargement X par compte.
const PROFILE_TTL = 5 * 60_000;
const profileFetchedAt = new Map();
const profileInflight = new Map();
function fetchProfile(sn, count, deep) {
  const key = `${sn.toLowerCase()}:${deep}`;
  if (!profileInflight.has(key)) {
    const job = harvester.userTimeline(sn, count, { deep })
      .then((r) => { profileFetchedAt.set(sn.toLowerCase(), Date.now()); return r; })
      .finally(() => profileInflight.delete(key));
    profileInflight.set(key, job);
  }
  return profileInflight.get(key);
}

// Twitter 5.0.3 : favorites/list n'existe pas encore, l'app appelle
// favorites.json (+ favorites/create|destroy/:id).
router.get(['/1.1/favorites/list.json', '/1.1/favorites.json'], auth, (req, res) => {
  res.json(mapTweets(store.timeline('likes', qp(req))));
});

// --- endpoints propres au build v1 (relevés dans le binaire) ---------------

// Les « mentions » de cette version passent par activity/about_me.
router.get(['/1.1/activity/about_me.json', '/1.1/activity/about_me/top_tweets.json'],
  auth, (req, res) => {
    const opts = qp(req);
    let tweets = store.timeline('mentions', opts);
    if (cfg.screenName) {
      const sn = cfg.screenName.toLowerCase();
      tweets = tweets.filter((t) => t.text?.toLowerCase().includes(`@${sn}`)
        || t.entities?.user_mentions?.some((m) => m.screen_name?.toLowerCase() === sn));
    }
    res.json(mapTweets(tweets));
  });

router.get(['/1.1/activity/by_friends.json', '/1.1/activity/by_me.json', '/1.1/activity/by_user.json'],
  auth, (req, res) => res.json(mapTweets(store.timeline('home', qp(req)))));

// Variantes historiques de la timeline (retweets_of_me, etc.).
router.get(['/1.1/statuses/retweeted_to_me.json', '/1.1/statuses/retweeted_by_me.json',
  '/1.1/statuses/following_timeline.json', '/1.1/statuses/media_timeline.json'],
  auth, (req, res) => res.json(mapTweets(store.timeline('home', qp(req)))));

router.get('/1.1/statuses/retweets_of_me.json', auth, (req, res) => {
  const self = cfg.screenName?.toLowerCase();
  const t = store.timeline('self', qp(req)).filter((x) => x.retweet_count > 0);
  res.json(mapTweets(t));
});

// activity/summary d'un tweet : compteurs seuls, l'app s'en contente.
router.get(['/1.1/statuses/:id/activity/summary.json', '/1.1/statuses/:id/activity.json'],
  auth, (req, res) => {
    const t = store.tweet(String(req.params.id));
    res.json({
      favoriters: [], repliers: [], retweeters: [],
      favoriters_count: t?.favorite_count || 0,
      repliers_count: t?.reply_count || 0,
      retweeters_count: t?.retweet_count || 0,
    });
  });

// Limites d'API : tout à plat, jamais bloquant.
router.get(['/1.1/account/rate_limit_status.json', '/1.1/application/rate_limit_status.json'],
  auth, (req, res) => {
    const reset = Math.floor(Date.now() / 1000) + 900;
    res.json({
      rate_limit_context: { access_token: 'xbridge' },
      remaining_hits: 150, hourly_limit: 150, reset_time_in_seconds: reset,
      reset_time: new Date(reset * 1000).toUTCString(),
      resources: {},
    });
  });

// Config client « decider » (mobile.twitter.com/ios/decider.json) : flags de
// fonctionnalités. Un objet vide suffit, l'app applique ses défauts.
router.get(['/ios/decider.json', '/1.1/ios/decider.json'], (req, res) => res.json({}));
router.get('/mobile_client_api', (req, res) => res.json({}));

router.get('/1.1/account/generate.json', auth, (req, res) => res.json(mapUser(selfUser()) || {}));
router.get('/1.1/account/push_destinations.json', auth, (req, res) => res.json({ enabled: false }));
router.get('/1.1/account/profile_banner.json', auth, (req, res) => res.json({ sizes: {} }));
router.get('/1.1/help/languages.json', (req, res) =>
  res.json([{ code: 'fr', name: 'French', status: 'production', local_name: 'Français' }]));
// --- tendances et onglet Découvrir -----------------------------------------

const TRENDS_TTL = 10 * 60_000;
let trendsCache = { at: 0, list: [] };

/** Tendances X en cache ; rechargées en fond quand elles ont plus de 10 min. */
async function currentTrends() {
  const load = () => once('trends', async () => {
    const list = await harvester.trends();
    if (list.length) trendsCache = { at: Date.now(), list };
    log.debug(`tendances : ${list.length}`);
    return trendsCache.list;
  });
  if (!trendsCache.list.length) {
    try { await load(); } catch (e) { log.warn('trends:', e.message); }
  } else if (Date.now() - trendsCache.at > TRENDS_TTL) {
    load().catch((e) => log.warn('trends (fond):', e.message));
  }
  return trendsCache.list;
}

// Format v1 (trends/:woeid.json) : `query` est encodé comme dans une URL,
// c'est ce que l'app recolle telle quelle dans sa recherche.
async function trendsResponse(woeid) {
  const list = await currentTrends();
  const now = new Date().toISOString();
  return [{
    trends: list.map((t) => ({
      name: t.name,
      query: encodeURIComponent(t.query),
      url: `http://twitter.com/search?q=${encodeURIComponent(t.query)}`,
      promoted_content: null,
      events: null,
    })),
    as_of: now, created_at: now,
    locations: [{ name: 'France', woeid: woeid || 23424819 }],
  }];
}

// Tweets d'aperçu d'une tendance : ceux déjà trouvés par une recherche.
// Les premières tendances sans aperçu sont cherchées en fond, pour la
// prochaine ouverture de l'onglet.
const DISCOVER_PREVIEW = 4;
function trendPreview(t, i) {
  const bucket = `search:live:${t.query.toLowerCase()}`;
  const tweets = store.timeline(bucket, { count: 3 });
  if (!tweets.length && i < DISCOVER_PREVIEW) {
    once(`${bucket}:false`, async () => {
      await harvester.search(t.query, 20, { mode: 'live', deep: false, bucket });
      kv.set(`fetched:${bucket}`, Date.now());
    }).catch((e) => log.warn('aperçu tendance:', e.message));
  }
  return tweets;
}

/**
 * Onglet Découvrir de Twitter 5.0.3 (discoveryWithJSON:) : une liste
 * `stories`. Chaque tendance devient une story « topic » : titre, requête
 * de recherche au toucher, et tweets cités en preuve sociale. Les champs
 * sont servis à plat et sous `data`, l'app prend ceux qu'elle connaît.
 */
async function discoveryResponse() {
  const list = await currentTrends();
  const stories = list.slice(0, 15).map((t, i) => {
    const statuses = mapTweets(trendPreview(t, i));
    const topic = { title: t.name, query: t.query, topic: t.name };
    return {
      type: 'topic',
      score: Number((1 - i * 0.03).toFixed(2)),
      ...topic,
      data: topic,
      ...(statuses.length ? {
        social_proof: {
          social_proof_type: 'referenced_by',
          referenced_by: { global_count: statuses.length, statuses },
        },
      } : {}),
    };
  });
  return { stories, related_queries: [], metadata: {} };
}

router.get(['/1.1/discovery.json', '/1.1/discover/universal.json'], auth, async (req, res) => {
  res.json(await discoveryResponse());
});
router.get('/1.1/events.json', auth, (req, res) => res.json([]));

router.get('/1.1/statuses/show/:id.json', auth, async (req, res) => {
  const id = String(req.params.id);
  let t = store.tweet(id);
  if (!t) { try { t = await harvester.statusShow(id); } catch { /* ignore */ } }
  if (!t) return err(res, 144, 'No status found with that ID.', 404);
  res.json(mapTweet(t));
});

router.get('/1.1/statuses/retweets/:id.json', auth, (req, res) => res.json([]));

router.get('/1.1/statuses/lookup.json', auth, (req, res) => {
  const ids = String(req.query.id || '').split(',').map((s) => s.trim()).filter(Boolean);
  res.json(mapTweets(ids.map((id) => store.tweet(id)).filter(Boolean)));
});

// --- recherche -------------------------------------------------------------

/**
 * Une seule navigation par recherche identique en cours : si l'app répète la
 * requête (double appui, rafraîchissement), elle attend la même promesse.
 */
const inflight = new Map();
function once(key, fn) {
  if (inflight.has(key)) return inflight.get(key);
  const p = Promise.resolve().then(fn).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

// result_type de l'API v1 : « recent » = onglet Récents de X, « popular » et
// « mixed » = onglet Top. Sans paramètre, on garde Récents.
function searchMode(req) {
  const rt = String(req.query.result_type || '').toLowerCase();
  return rt === 'popular' || rt === 'mixed' ? 'top' : 'live';
}

router.get('/1.1/search/tweets.json', auth, async (req, res) => {
  const q = String(req.query.q || '').trim();
  const count = Math.min(parseInt(req.query.count || req.query.rpp, 10) || 20, 100);
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const { sinceId, maxId } = qp(req);
  if (!q) return res.json({ statuses: [], results: [], search_metadata: {} });

  const mode = searchMode(req);
  const bucket = `search:${mode}:${q.toLowerCase()}`;
  const fetchedKey = `fetched:${bucket}`;
  const read = () => store.timeline(bucket, { count: count * page, sinceId, maxId })
    .slice((page - 1) * count);
  const live = (deep) => once(`${bucket}:${deep}`, async () => {
    await harvester.search(q, count, { mode, deep, bucket });
    kv.set(fetchedKey, Date.now());
  });

  const fetchedAt = kv.get(fetchedKey, 0);
  const stale = Date.now() - fetchedAt > cfg.searchTtlMs;
  const older = !!maxId || page > 1;
  let tweets = read();
  try {
    if (!fetchedAt || (stale && sinceId)) {
      // Première recherche, ou « tirer pour rafraîchir » sur un cache périmé.
      await live(false);
      tweets = read();
    } else if (older && tweets.length < count) {
      // L'app demande des tweets plus anciens que ce qu'on a : on descend.
      await live(true);
      tweets = read();
    } else if (stale) {
      // Cache servi tout de suite, rafraîchi en arrière-plan pour la suite.
      live(false).catch((e) => log.warn('search (fond):', e.message));
    }
  } catch (e) { log.warn('search:', e.message); }
  log.debug(`search « ${q} » ${mode} page=${page} max_id=${maxId || '-'} -> ${tweets.length}`);

  const mapped = mapTweets(tweets);
  const maxIdStr = mapped[0]?.id_str || '0';
  // v1.1 lit {statuses} (format complet), la v1 de Twitter 5.0.3 lit {results}
  // au format PLAT (from_user…). On sert les deux, chaque build prend le sien.
  res.json({
    statuses: mapped,
    results: mapSearchResults(tweets),
    max_id: Number(maxIdStr) || 0,
    max_id_str: maxIdStr,
    since_id: 0,
    since_id_str: '0',
    page,
    results_per_page: count,
    query: q,
    completed_in: 0.05,
    search_metadata: { query: q, count: mapped.length, completed_in: 0.05, since_id: 0, max_id: 0, max_id_str: maxIdStr },
  });
});

// Recherche de comptes : typeahead (frappe) et users/search (résultats).

/**
 * Pertinence d'un compte pour une saisie, façon recherche Twitter :
 * @ exact > début du @ > début d'un mot du nom > contenu dans le @ ou le nom >
 * présent seulement dans la bio. À score égal, les comptes les plus suivis.
 */
function userScore(u, q) {
  const sn = String(u.screen_name || '').toLowerCase();
  const name = String(u.name || '').toLowerCase();
  if (sn === q) return 100;
  if (sn.startsWith(q)) return 80;
  if (name.startsWith(q) || name.split(/\s+/).some((w) => w.startsWith(q))) return 60;
  if (sn.includes(q) || name.includes(q)) return 40;
  if (String(u.description || '').toLowerCase().includes(q)) return 5;
  return 0;
}

function localUsers(q, limit) {
  const needle = q.toLowerCase();
  const rows = db.prepare(
    'SELECT json FROM users WHERE lower(screen_name) LIKE ? OR lower(json) LIKE ? LIMIT 400'
  ).all(`%${needle}%`, `%${needle}%`).map((r) => JSON.parse(r.json));
  return rows
    .map((u) => ({ u, score: userScore(u, needle) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || (b.u.followers_count || 0) - (a.u.followers_count || 0))
    .slice(0, limit);
}

/**
 * Recherche X en arrière-plan pendant la frappe. Une seule à la fois, et
 * seule la dernière saisie compte : taper « elonm » ne lance pas cinq
 * navigations à la suite. Les saisies déjà cherchées récemment sont sautées.
 */
const recentUserSearches = new Map();
let typeaheadRunning = false;
let typeaheadNext = null;

function searchedRecently(q) {
  const at = recentUserSearches.get(q);
  return at && Date.now() - at < 10 * 60 * 1000;
}

function typeaheadLive(q) {
  if (q.length < 2 || searchedRecently(q)) return;
  typeaheadNext = q;
  if (typeaheadRunning) return;
  typeaheadRunning = true;
  (async () => {
    while (typeaheadNext) {
      const next = typeaheadNext;
      typeaheadNext = null;
      if (searchedRecently(next)) continue;
      try {
        await once(`users:${next}:false`, () => harvester.searchUsers(next, 20));
        recentUserSearches.set(next, Date.now());
      } catch (e) { log.warn('typeahead live:', e.message); }
    }
    typeaheadRunning = false;
  })();
}

const truthy = (v) => /^(1|true|yes)$/i.test(String(v || ''));

router.get('/1.1/search/typeahead.json', auth, (req, res) => {
  const q = String(req.query.q || req.query.query || '').trim().replace(/^@/, '').toLowerCase();
  const count = Math.min(parseInt(req.query.count, 10) || 10, 50);

  // Mode prefetch : l'app télécharge une liste de comptes et filtre ensuite
  // elle-même pendant la frappe. On lui donne les comptes vus récemment.
  if (truthy(req.query.prefetch) || !q) {
    const limit = Math.min(parseInt(req.query.count, 10) || 400, 1000);
    const users = db.prepare('SELECT json FROM users ORDER BY seen_at DESC LIMIT ?').all(limit)
      .map((r) => mapTypeaheadUser(JSON.parse(r.json))).filter(Boolean);
    return res.json({ num_results: users.length, users, topics: [], hashtags: [] });
  }

  // Réponse immédiate avec ce qu'on connaît ; X est interrogé en fond si c'est
  // maigre, et la frappe suivante profite des comptes trouvés.
  const ranked = localUsers(q, count);
  if (ranked.length < 5) typeaheadLive(q);
  const users = ranked.map(({ u, score }) => mapTypeaheadUser(u, score)).filter(Boolean);
  res.json({ num_results: users.length, users, topics: [], hashtags: [] });
});

router.get('/1.1/users/search.json', auth, async (req, res) => {
  const q = String(req.query.q || req.query.query || '').trim().replace(/^@/, '').toLowerCase();
  if (!q) return res.json([]);
  const count = Math.min(parseInt(req.query.count || req.query.per_page, 10) || 20, 50);
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const wanted = count * page;

  let ranked = localUsers(q, wanted);
  // Résultats complets demandés (bouton Rechercher) : on attend X si on n'a
  // pas assez de comptes, ou si on ne l'a pas interrogé récemment.
  if (ranked.length < wanted || !searchedRecently(q)) {
    const deep = page > 1;
    try {
      await once(`users:${q}:${deep}`, () => harvester.searchUsers(q, wanted, { deep }));
      recentUserSearches.set(q, Date.now());
      ranked = localUsers(q, wanted);
    } catch (e) { log.warn('users/search live:', e.message); }
  }
  res.json(ranked.slice((page - 1) * count).map(({ u }) => mapUser(u)));
});

// --- endpoints supplémentaires réclamés par le build 5.0.3 (vus en logs) ---

// Recommandations « Qui suivre » : liste vide, non bloquant.
router.get('/1.1/users/recommendations.json', auth, (req, res) => res.json([]));

// Résultats liés sous un tweet (related_results) : rien de pertinent à servir.
router.get('/1.1/related_results/show/:id.json', auth, (req, res) =>
  res.json([{ results: [], annotations: [], score: 0, groupName: '' }]));

// Amis (friends.json, forme cursorée v1) : on renvoie les comptes connus.
router.get('/1.1/friends.json', auth, (req, res) => {
  const rows = db.prepare('SELECT json FROM users LIMIT 100').all();
  res.json({
    users: rows.map((r) => mapUser(JSON.parse(r.json))),
    next_cursor: 0, next_cursor_str: '0', previous_cursor: 0, previous_cursor_str: '0',
  });
});

// Trends par woeid (/1/trends/:woeid.json) : celles de l'onglet Explorer de X.
router.get('/1.1/trends/:woeid([0-9]+).json', auth, async (req, res) => {
  res.json(await trendsResponse(Number(req.params.woeid)));
});

// --- comptes / utilisateurs ------------------------------------------------

router.get('/1.1/account/verify_credentials.json', auth, async (req, res) => {
  let u = selfUser();
  // Ton profil (donc ton avatar) n'est pas encore en base : on va le chercher
  // en direct sur X plutôt que de renvoyer une fiche vide sans photo.
  if (!u && cfg.screenName) {
    try { u = await harvester.userShow(cfg.screenName); } catch { /* ignore */ }
  }
  if (!u) {
    return res.json(mapUser({
      id_str: '0', screen_name: cfg.screenName || 'xbridge', name: cfg.screenName || 'XBridge',
      created_at: 'Mon Jan 01 00:00:00 +0000 2007', description: 'XBridge — collecte en cours',
      profile_image_url_https: '', followers_count: 0, friends_count: 0, statuses_count: 0,
    }));
  }
  res.json(mapUser(u));
});

router.get('/1.1/users/show.json', auth, async (req, res) => {
  const sn = String(req.query.screen_name || '').replace(/^@/, '');
  const id = req.query.user_id ? String(req.query.user_id) : null;
  let u = id ? store.userById(id) : (sn ? store.userByScreenName(sn) : null);
  if (!u && sn) { try { u = await harvester.userShow(sn); } catch { /* ignore */ } }
  if (!u) return err(res, 50, 'User not found.', 404);
  res.json(mapUser(u));
});

router.get('/1.1/users/lookup.json', auth, (req, res) => {
  const sns = String(req.query.screen_name || '').split(',').filter(Boolean);
  const ids = String(req.query.user_id || '').split(',').filter(Boolean);
  const out = [
    ...sns.map((s) => store.userByScreenName(s.trim())),
    ...ids.map((i) => store.userById(i.trim())),
  ].filter(Boolean);
  res.json(out.map(mapUser));
});


router.get('/1.1/account/settings.json', auth, (req, res) => {
  const u = selfUser();
  res.json({
    protected: false, screen_name: u?.screen_name || cfg.screenName,
    always_use_https: true, use_cookie_personalization: false,
    language: 'fr', discoverable_by_email: false, geo_enabled: false,
    sleep_time: { enabled: false, end_time: null, start_time: null },
    time_zone: { name: 'Paris', tzinfo_name: 'Europe/Paris', utc_offset: 7200 },
    trend_location: [{ name: 'France', woeid: 23424819 }],
  });
});

// --- amis / abonnés (stubs suffisants pour l'app) --------------------------

router.get('/1.1/friends/ids.json', auth, (req, res) =>
  res.json({ ids: [], next_cursor: 0, next_cursor_str: '0', previous_cursor: 0 }));
router.get('/1.1/followers/ids.json', auth, (req, res) =>
  res.json({ ids: [], next_cursor: 0, next_cursor_str: '0', previous_cursor: 0 }));
router.get('/1.1/friends/list.json', auth, (req, res) =>
  res.json({ users: [], next_cursor: 0, next_cursor_str: '0' }));

// followers.json / followers/list.json (forme cursored v1) : comptes connus.
router.get(['/1.1/followers.json', '/1.1/followers/list.json'], auth, (req, res) => {
  const rows = db.prepare('SELECT json FROM users LIMIT 100').all();
  res.json({
    users: rows.map((r) => mapUser(JSON.parse(r.json))),
    next_cursor: 0, next_cursor_str: '0', previous_cursor: 0, previous_cursor_str: '0',
  });
});

// Enregistrement des notifications push : accusé de réception neutre.
router.all('/1.1/account/push_destinations.json', auth, (req, res) => res.json({ enabled: false }));
router.all('/1.1/account/push_destinations/device.json', auth, (req, res) => res.json({ enabled: false }));
router.all('/1.1/account/push_destinations/destroy.json', auth, (req, res) => res.json({ enabled: false }));
router.get('/1.1/friendships/lookup.json', auth, (req, res) => res.json([]));
router.get('/1.1/friendships/show.json', auth, (req, res) => res.json({
  relationship: { source: { following: false, followed_by: false }, target: {} },
}));

// --- user stream -----------------------------------------------------------
//
// Twitter 5.0.3 ouvre une connexion longue sur userstream.twitter.com/2/user.json
// et en dépend pour le temps réel (TwitterAPI(UserStream)). Le vrai user stream
// est mort côté X ; on le simule : un préambule `friends`, des keep-alive
// réguliers (l'app coupe sans trafic), et chaque nouveau tweet collecté poussé
// en JSON-ligne au fil de l'eau.
router.get(['/2/user.json', '/1.1/user.json', '/user.json'], auth, (req, res) => {
  req.socket.setTimeout(0);
  req.socket.setNoDelay(true);
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Transfer-Encoding': 'chunked',
    Connection: 'keep-alive',
  });

  const self = selfUser();
  res.write(JSON.stringify({ friends: [] }) + '\r\n');
  if (self) {
    res.write(JSON.stringify({
      event: 'user_update', source: mapUser(self), target: mapUser(self),
      created_at: new Date().toUTCString(),
    }) + '\r\n');
  }

  const onTweet = (t) => {
    try { res.write(JSON.stringify(mapTweet(t)) + '\r\n'); } catch { /* socket fermé */ }
  };
  bus.on('tweet', onTweet);

  // Keep-alive : ligne vide toutes les 20 s, comme le vrai stream.
  const ka = setInterval(() => { try { res.write('\r\n'); } catch { /* ignore */ } }, 20_000);

  const close = () => { clearInterval(ka); bus.removeListener('tweet', onTweet); };
  req.on('close', close);
  req.on('error', close);
  log.debug('user stream ouvert');
});

// --- messages privés -------------------------------------------------------

router.get('/1.1/direct_messages.json', auth, (req, res) => {
  const self = selfUser();
  const list = store.dms(qp(req)).filter((d) => !self || d.recipient_id_str === self.id_str);
  res.json(list.map((d) => mapDm(d, resolveUser)));
});

router.get('/1.1/direct_messages/sent.json', auth, (req, res) => {
  const self = selfUser();
  const list = store.dms(qp(req)).filter((d) => self && d.sender_id_str === self.id_str);
  res.json(list.map((d) => mapDm(d, resolveUser)));
});

// --- écritures -------------------------------------------------------------

router.post('/1.1/statuses/update.json', auth, async (req, res) => {
  if (!cfg.allowWrites) return err(res, 220, 'Writes disabled on this bridge.', 403);
  const text = String(req.body?.status || '').trim();
  if (!text) return err(res, 170, 'Missing required parameter: status.');
  const replyTo = req.body?.in_reply_to_status_id
    ? String(req.body.in_reply_to_status_id) : null;
  try {
    const posted = await harvester.postTweet(text, replyTo);
    const self = selfUser();
    res.json(mapTweet(posted || {
      id_str: String(Date.now()), ts: Date.now(),
      created_at: new Date().toUTCString(), text, user: self,
      entities: {}, retweet_count: 0, favorite_count: 0, lang: 'fr',
    }));
  } catch (e) {
    log.error('update:', e.message);
    err(res, 187, `Post failed: ${e.message}`, 500);
  }
});

const writeAction = (fn) => async (req, res) => {
  if (!cfg.allowWrites) return err(res, 220, 'Writes disabled on this bridge.', 403);
  const id = String(req.params.id || req.body?.id || req.query.id || '');
  if (!id) return err(res, 144, 'Missing id.');
  try {
    const t = await fn(id);
    res.json(mapTweet(t || store.tweet(id)) || {});
  } catch (e) {
    log.warn('action:', e.message);
    res.json(mapTweet(store.tweet(id)) || {});
  }
};

router.post('/1.1/favorites/create.json', auth, writeAction((id) => harvester.toggleLike(id, true)));
router.post('/1.1/favorites/destroy.json', auth, writeAction((id) => harvester.toggleLike(id, false)));
router.post('/1.1/statuses/retweet/:id.json', auth, writeAction((id) => harvester.toggleRetweet(id, true)));
router.post('/1.1/statuses/destroy/:id.json', auth, writeAction((id) => store.tweet(id)));

// --- endpoints que l'app appelle au démarrage ------------------------------

router.get('/1.1/help/configuration.json', (req, res) => res.json({
  characters_reserved_per_media: 24,
  max_media_per_upload: 1,
  photo_size_limit: 3145728,
  short_url_length: 23,
  short_url_length_https: 23,
  non_username_paths: ['about', 'account', 'search', 'settings'],
  photo_sizes: { thumb: { h: 150, w: 150, resize: 'crop' }, large: { h: 2048, w: 1024, resize: 'fit' } },
}));

router.get('/1.1/help/settings.json', (req, res) => res.json({}));
router.get('/1.1/help/languages.json', (req, res) => res.json([{ code: 'fr', name: 'French', status: 'production' }]));
router.get('/1.1/trends/place.json', auth, async (req, res) => {
  res.json(await trendsResponse(Number(req.query.id)));
});
router.get('/1.1/trends/available.json', auth, (req, res) =>
  res.json([{ name: 'France', woeid: 23424819, country: 'France', countryCode: 'FR',
    placeType: { code: 12, name: 'Country' }, parentid: 1, url: '' }]));
router.get('/1.1/saved_searches/list.json', auth, (req, res) => res.json([]));
router.get('/1.1/lists/list.json', auth, (req, res) => res.json([]));
router.get('/1.1/blocks/ids.json', auth, (req, res) =>
  res.json({ ids: [], next_cursor: 0, next_cursor_str: '0' }));
router.get('/1.1/mutes/users/ids.json', auth, (req, res) =>
  res.json({ ids: [], next_cursor: 0, next_cursor_str: '0' }));
router.post('/1.1/account/update_profile.json', auth, (req, res) => res.json(mapUser(selfUser())));

// --- administration du bridge ---------------------------------------------

router.get('/_xbridge/status', (req, res) => {
  res.json({
    ok: true,
    version: '1.1.0',
    public_url: cfg.publicUrl,
    screen_name: cfg.screenName || null,
    keys: listKeys().map((k) => ({ ...k, key: `${k.key.slice(0, 8)}…` })),
    harvester: harvester.state,
    store: store.stats(),
    self_known: !!selfUser(),
  });
});

router.post('/_xbridge/refresh', auth, (req, res) => {
  harvester.pass().catch(() => {});
  res.json({ ok: true, queued: true });
});

router.get('/_xbridge/health', (req, res) => res.type('text/plain').send('ok'));
