/**
 * Modèle interne -> JSON API Twitter v1.1, tel que l'attend Twitter for iOS 6.
 *
 * Deux points critiques pour l'iPhone 5 :
 *  - `id` est un entier > 2^53 : l'app utilise `id_str`, on renvoie les deux.
 *  - les URLs d'images passent par le proxy du bridge, sinon l'iPhone échoue
 *    au handshake TLS avec pbs.twimg.com (chaîne de certifs trop récente).
 */
import { cfg } from './config.js';
import { currentBase } from './reqctx.js';

const b64url = (s) => Buffer.from(s, 'utf8').toString('base64url');

export function proxied(url) {
  if (!url || !cfg.mediaProxy) return url;
  if (!/^https?:\/\//.test(url)) return url;
  // Base = l'adresse par laquelle l'app a joint le bridge (Host de la requête),
  // sinon PUBLIC_URL en repli. Les images suivent donc l'accès réel (LAN ou WAN).
  const base = currentBase(cfg.publicUrl);
  // Forme lisible /m/<hôte>/<chemin> : l'app peut y remplacer « _normal. » par
  // « _bigger. » (avatars nets en Retina) ou ajouter « :large » (photo plein
  // écran), ce qu'elle ne peut pas faire dans une URL encodée en base64.
  try {
    const u = new URL(url);
    if (!u.search && !u.hash && /^[\w./~-]+$/.test(u.pathname)) {
      return `${base}/m/${u.hostname}${u.pathname}`;
    }
  } catch { /* URL illisible : forme encodée */ }
  return `${base}/media/${b64url(url)}`;
}

// Les ids X dépassent 2^53 : `id` perd forcément en précision, c'est pour ça
// que l'app iOS 6 utilise `id_str`. On garde au moins l'ordre de grandeur.
const num = (s) => {
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
};

function mapEntities(e) {
  if (!e) return { hashtags: [], symbols: [], user_mentions: [], urls: [] };
  const media = (e.media || []).map(mapMedia);
  return {
    hashtags: e.hashtags || [],
    symbols: e.symbols || [],
    user_mentions: (e.user_mentions || []).map((m) => ({
      screen_name: m.screen_name,
      name: m.name,
      id: num(m.id_str || m.id),
      id_str: String(m.id_str || m.id),
      indices: m.indices,
    })),
    urls: (e.urls || []).map((u) => ({
      url: u.url,
      expanded_url: legacyPic(u.expanded_url),
      display_url: legacyPic(u.display_url),
      indices: u.indices,
    })),
    ...(media.length ? { media } : {}),
  };
}

// Twitter 5.0.3 ne reconnaît une photo inline que si le lien est en
// « pic.twitter.com » ; X sert désormais « pic.x.com », que le vieux client
// affiche comme un lien mort. On réécrit le domaine (pas l'URL pbs sous-jacente).
function legacyPic(s) {
  if (!s) return s;
  return String(s).replace(/(^|\/\/)pic\.x\.com\b/gi, '$1pic.twitter.com')
                  .replace(/\bpic\.x\.com\b/gi, 'pic.twitter.com');
}

function mapMedia(m) {
  const httpsUrl = m.media_url_https || m.media_url || '';
  return {
    id: num(m.id_str),
    id_str: String(m.id_str),
    indices: m.indices,
    media_url: proxied(httpsUrl),
    media_url_https: proxied(httpsUrl),
    url: m.url,
    display_url: legacyPic(m.display_url),
    expanded_url: legacyPic(m.expanded_url),
    // Twitter 5.0.3 ne connaît que « photo » : une vidéo ou un GIF y passe
    // en vignette, la lecture se fait par le lien ajouté au texte (videoLinks).
    type: 'photo',
    sizes: m.sizes || {
      thumb: { w: 150, h: 150, resize: 'crop' },
      small: { w: 340, h: 340, resize: 'fit' },
      medium: { w: 600, h: 600, resize: 'fit' },
      large: { w: 1024, h: 1024, resize: 'fit' },
    },
    ...(m.video_info ? { video_info: m.video_info } : {}),
  };
}

/**
 * MP4 lisible par un iPhone sous iOS 6 : H.264 Main jusqu'en 480p environ.
 * X sert ses 720p et plus en profil High, que le décodeur d'iOS 6 refuse,
 * d'où la limite de taille plutôt que « le meilleur débit ».
 */
function playableVariant(m) {
  const mp4 = (m.video_info?.variants || []).filter((v) => v.content_type === 'video/mp4');
  if (!mp4.length) return null;
  const dims = (v) => (v.url.match(/\/(\d+)x(\d+)\//) || []).slice(1).map(Number);
  const fits = mp4.filter((v) => { const [w, h] = dims(v); return w && h && Math.max(w, h) <= 864; });
  const pool = fits.length ? fits : mp4;
  const pick = fits.length
    ? pool.reduce((a, b) => ((b.bitrate || 0) > (a.bitrate || 0) ? b : a))
    : pool.reduce((a, b) => ((b.bitrate || 0) < (a.bitrate || 0) ? b : a));
  return pick.url.split('?')[0];
}

/**
 * Twitter 5.0.3 n'a pas de lecteur pour les vidéos natives de X. On ajoute à
 * la fin du texte un lien « ▶ Vidéo » vers le MP4 (proxifié, avec Range) :
 * l'app l'ouvre dans son navigateur intégré, qui lance le lecteur d'iOS.
 * Les indices X comptent des points de code : on compte pareil.
 */
function videoLinks(t) {
  const media = t.extended_entities?.media || t.entities?.media || [];
  let text = t.text || '';
  const urls = [];
  for (const m of media) {
    if (m.type !== 'video' && m.type !== 'animated_gif') continue;
    const src = playableVariant(m);
    if (!src) continue;
    const url = proxied(src);
    text += '\n';
    const start = [...text].length;
    text += url;
    urls.push({
      url, expanded_url: url,
      display_url: m.type === 'animated_gif' ? '▶ GIF' : '▶ Vidéo',
      indices: [start, start + [...url].length],
    });
  }
  return { text, urls };
}

function withVideoLinks(t) {
  const { text, urls } = videoLinks(t);
  const entities = mapEntities(t.entities);
  if (urls.length) entities.urls = [...entities.urls, ...urls];
  return { text, entities };
}

export function mapUser(u) {
  if (!u) return null;
  return {
    id: num(u.id_str),
    id_str: u.id_str,
    name: u.name,
    screen_name: u.screen_name,
    location: u.location || '',
    description: u.description || '',
    url: u.url || null,
    entities: u.entities || { description: { urls: [] } },
    protected: !!u.protected,
    followers_count: u.followers_count || 0,
    friends_count: u.friends_count || 0,
    listed_count: u.listed_count || 0,
    created_at: u.created_at,
    favourites_count: u.favourites_count || 0,
    utc_offset: null,
    time_zone: null,
    geo_enabled: false,
    verified: !!u.verified,
    statuses_count: u.statuses_count || 0,
    lang: 'fr',
    contributors_enabled: false,
    is_translator: false,
    profile_background_color: 'C0DEED',
    profile_background_image_url: `${cfg.publicUrl}/static/bg.png`,
    profile_background_image_url_https: `${cfg.publicUrl}/static/bg.png`,
    profile_background_tile: false,
    profile_image_url: proxied(u.profile_image_url_https),
    profile_image_url_https: proxied(u.profile_image_url_https),
    ...(u.profile_banner_url ? { profile_banner_url: proxied(u.profile_banner_url) } : {}),
    profile_link_color: '1DA1F2',
    profile_sidebar_border_color: 'C0DEED',
    profile_sidebar_fill_color: 'DDEEF6',
    profile_text_color: '333333',
    profile_use_background_image: true,
    default_profile: true,
    default_profile_image: false,
    following: !!u.following,
    follow_request_sent: false,
    notifications: false,
  };
}

export function mapTweet(t, depth = 0) {
  if (!t) return null;
  const { text, entities } = withVideoLinks(t);
  return {
    created_at: t.created_at,
    id: num(t.id_str),
    id_str: t.id_str,
    text,
    source: t.source,
    truncated: false,
    in_reply_to_status_id: t.in_reply_to_status_id_str ? num(t.in_reply_to_status_id_str) : null,
    in_reply_to_status_id_str: t.in_reply_to_status_id_str,
    in_reply_to_user_id: t.in_reply_to_user_id_str ? num(t.in_reply_to_user_id_str) : null,
    in_reply_to_user_id_str: t.in_reply_to_user_id_str,
    in_reply_to_screen_name: t.in_reply_to_screen_name,
    user: mapUser(t.user),
    geo: null,
    coordinates: null,
    place: null,
    contributors: null,
    ...(depth < 2 && t.retweeted_status
      ? { retweeted_status: mapTweet(t.retweeted_status, depth + 1) } : {}),
    ...(depth < 2 && t.quoted_status
      ? { quoted_status: mapTweet(t.quoted_status, depth + 1),
          quoted_status_id: num(t.quoted_status.id_str),
          quoted_status_id_str: t.quoted_status.id_str,
          quoted_status_permalink: {
            url: `https://twitter.com/${t.quoted_status.user?.screen_name || 'i'}/status/${t.quoted_status.id_str}`,
            expanded: `https://twitter.com/${t.quoted_status.user?.screen_name || 'i'}/status/${t.quoted_status.id_str}`,
            display: `twitter.com/…/${t.quoted_status.id_str}`,
          } } : {}),
    is_quote_status: !!t.is_quote_status,
    retweet_count: t.retweet_count || 0,
    favorite_count: t.favorite_count || 0,
    entities,
    ...(t.extended_entities?.media
      ? { extended_entities: { media: t.extended_entities.media.map(mapMedia) } } : {}),
    favorited: !!t.favorited,
    retweeted: !!t.retweeted,
    possibly_sensitive: !!t.possibly_sensitive,
    lang: t.lang,
  };
}

export const mapTweets = (list) => (list || []).map((t) => mapTweet(t)).filter(Boolean);

export function mapDm(d, resolveUser) {
  const sender = resolveUser(d.sender_id_str) || d.sender_raw;
  const recipient = resolveUser(d.recipient_id_str) || d.recipient_raw;
  return {
    created_at: d.created_at,
    id: num(d.id_str),
    id_str: d.id_str,
    text: d.text,
    entities: mapEntities(d.entities),
    sender_id: num(d.sender_id_str),
    sender_id_str: d.sender_id_str,
    sender_screen_name: sender?.screen_name || '',
    sender: mapUser(sender),
    recipient_id: num(d.recipient_id_str),
    recipient_id_str: d.recipient_id_str,
    recipient_screen_name: recipient?.screen_name || '',
    recipient: mapUser(recipient),
  };
}

/**
 * Résultat de recherche au format LEGACY search.twitter.com (API v1) :
 * champs à plat (from_user, profile_image_url…), pas d'objet `user`. C'est
 * ce que lit Twitter 5.0.3 dans la liste `results` ; sans ça la recherche de
 * tweets reste vide même quand le bridge renvoie des données.
 */
export function mapSearchResult(t) {
  if (!t) return null;
  const u = t.user || {};
  const { text, entities } = withVideoLinks(t);
  return {
    id: num(t.id_str),
    id_str: t.id_str,
    text,
    created_at: t.created_at,
    from_user: u.screen_name || '',
    from_user_name: u.name || u.screen_name || '',
    from_user_id: num(u.id_str),
    from_user_id_str: u.id_str || '0',
    to_user: t.in_reply_to_screen_name || null,
    to_user_id: t.in_reply_to_user_id_str ? num(t.in_reply_to_user_id_str) : 0,
    to_user_id_str: t.in_reply_to_user_id_str || '0',
    profile_image_url: proxied(u.profile_image_url_https),
    profile_image_url_https: proxied(u.profile_image_url_https),
    source: t.source || '<a href="https://x.com">X</a>',
    geo: null,
    iso_language_code: t.lang || 'en',
    metadata: { result_type: 'recent' },
    entities,
  };
}

export const mapSearchResults = (list) => (list || []).map(mapSearchResult).filter(Boolean);

/**
 * Utilisateur au format typeahead de 2012 (search/typeahead.json). L'app
 * construit un dictionnaire de jetons (TwitterWeightedTokenDictionary) à partir
 * de `tokens` et filtre localement pendant la frappe : sans jetons, aucun
 * compte ne remonte. Chaque mot du @ et du nom devient un jeton.
 */
export function mapTypeaheadUser(u, score = 1) {
  const base = mapUser(u);
  if (!base) return null;
  const words = `${u.screen_name || ''} ${u.name || ''}`
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/u)
    .filter(Boolean);
  const tokens = [...new Set([String(u.screen_name || '').toLowerCase(), ...words])]
    .filter(Boolean)
    .map((token) => ({ token }));
  return {
    ...base,
    tokens,
    rounded_score: score,
    social_proof: 0,
    inline: false,
    connecting_user_count: 0,
    connecting_user_ids: [],
  };
}
