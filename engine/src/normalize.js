/**
 * Normalisation des réponses GraphQL de x.com vers un modèle interne
 * très proche de l'objet « legacy » de l'API v1.1 — c'est justement ce que
 * X transporte encore dans ses payloads, ce qui rend la conversion fiable.
 *
 * La stratégie est volontairement structure-agnostique : on parcourt le JSON
 * en profondeur et on ramasse tout objet portant __typename === 'Tweet' /
 * 'User'. Ça survit aux réorganisations d'entries que X fait régulièrement
 * (HomeTimeline, UserTweets, SearchTimeline, Notifications... même code).
 */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const p2 = (n) => String(n).padStart(2, '0');

/** ms epoch -> "Wed Sep 02 10:28:02 +0000 2026" (format attendu par iOS 6) */
export function twitterDate(ms) {
  const d = new Date(ms);
  return `${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${p2(d.getUTCDate())} ` +
    `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())} +0000 ${d.getUTCFullYear()}`;
}

const toMs = (v) => {
  if (!v) return Date.now();
  const n = typeof v === 'number' ? v : Date.parse(v);
  return Number.isFinite(n) ? n : Date.now();
};

function unwrap(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.__typename === 'TweetWithVisibilityResults' && node.tweet) return node.tweet;
  if (node.__typename === 'TweetTombstone') return null;
  return node;
}

const isTweetNode = (n) => n && typeof n === 'object' && n.__typename === 'Tweet' && n.rest_id && n.legacy;
const isUserNode = (n) => n && typeof n === 'object' && n.__typename === 'User' && n.rest_id;

// --- utilisateur -----------------------------------------------------------

export function normalizeUser(node) {
  const n = unwrap(node);
  if (!isUserNode(n)) return null;
  const l = n.legacy || {};
  const core = n.core || {};
  const screenName = core.screen_name || l.screen_name || '';
  const avatar = n.avatar?.image_url || l.profile_image_url_https || '';
  const createdAt = core.created_at || l.created_at;

  return {
    id_str: String(n.rest_id),
    screen_name: screenName,
    name: core.name || l.name || screenName,
    created_at: twitterDate(toMs(createdAt)),
    description: l.description || n.profile_bio?.description || '',
    url: l.url || null,
    location: l.location || n.location?.location || '',
    protected: !!(l.protected ?? n.privacy?.protected),
    verified: !!(l.verified || n.is_blue_verified || n.verification?.verified),
    followers_count: l.followers_count ?? n.relationship_counts?.followers ?? 0,
    friends_count: l.friends_count ?? n.relationship_counts?.following ?? 0,
    // Format 2026 : compteurs sortis de `legacy` (tweet_counts, action_counts).
    statuses_count: l.statuses_count ?? n.tweet_counts?.tweets ?? 0,
    favourites_count: l.favourites_count ?? n.action_counts?.favorites_count ?? 0,
    listed_count: l.listed_count ?? 0,
    profile_image_url_https: avatar,
    profile_banner_url: l.profile_banner_url || n.banner?.image_url || null,
    following: !!(l.following ?? n.relationship_perspectives?.following),
    entities: l.entities || undefined,
  };
}

// --- tweet -----------------------------------------------------------------

function noteText(n) {
  const t = n.note_tweet?.note_tweet_results?.result;
  return t?.text ? { text: t.text, entities: t.entity_set } : null;
}

export function normalizeTweet(node, depth = 0) {
  const n = unwrap(node);
  if (!isTweetNode(n) || depth > 3) return null;

  const l = n.legacy;
  const user = normalizeUser(n.core?.user_results?.result);
  const long = noteText(n);
  const text = long?.text ?? l.full_text ?? '';
  const ts = toMs(l.created_at);

  const rtSource = l.retweeted_status_result?.result;
  const retweeted_status = rtSource ? normalizeTweet(rtSource, depth + 1) : null;
  const quoted_status = n.quoted_status_result?.result
    ? normalizeTweet(n.quoted_status_result.result, depth + 1)
    : null;

  return {
    id_str: String(n.rest_id),
    ts,
    created_at: twitterDate(ts),
    text,
    display_text_range: l.display_text_range,
    entities: long?.entities || l.entities || { hashtags: [], symbols: [], user_mentions: [], urls: [] },
    extended_entities: l.extended_entities || undefined,
    source: l.source || '<a href="https://x.com" rel="nofollow">X</a>',
    lang: l.lang || 'und',
    in_reply_to_status_id_str: l.in_reply_to_status_id_str || null,
    in_reply_to_user_id_str: l.in_reply_to_user_id_str || null,
    in_reply_to_screen_name: l.in_reply_to_screen_name || null,
    conversation_id_str: l.conversation_id_str || String(n.rest_id),
    is_quote_status: !!l.is_quote_status,
    quoted_status_id_str: l.quoted_status_id_str || null,
    retweet_count: l.retweet_count ?? 0,
    favorite_count: l.favorite_count ?? 0,
    reply_count: l.reply_count ?? 0,
    quote_count: l.quote_count ?? 0,
    favorited: !!l.favorited,
    retweeted: !!l.retweeted,
    possibly_sensitive: !!l.possibly_sensitive,
    user,
    retweeted_status: retweeted_status || undefined,
    quoted_status: quoted_status || undefined,
  };
}

// --- parcours en profondeur ------------------------------------------------

/**
 * @returns {{tweets: object[], users: object[]}}
 */
export function harvest(json) {
  const tweets = new Map();
  const users = new Map();
  const seen = new Set();

  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) { for (const x of node) walk(x); return; }

    const u = unwrap(node);
    if (isTweetNode(u)) {
      const t = normalizeTweet(u);
      if (t?.user) {
        tweets.set(t.id_str, t);
        if (t.retweeted_status) tweets.set(t.retweeted_status.id_str, t.retweeted_status);
      }
    } else if (isUserNode(u)) {
      const nu = normalizeUser(u);
      if (nu?.screen_name) users.set(nu.id_str, nu);
    }

    for (const k of Object.keys(node)) walk(node[k]);
  };

  walk(json);

  for (const t of tweets.values()) {
    if (t.user) users.set(t.user.id_str, t.user);
    if (t.retweeted_status?.user) users.set(t.retweeted_status.user.id_str, t.retweeted_status.user);
  }

  return { tweets: [...tweets.values()], users: [...users.values()] };
}

// --- messages privés (endpoints REST internes /i/api/1.1/dm/...) -----------

export function harvestDms(json, selfId) {
  const out = [];
  const conv = json?.inbox_initial_state || json?.user_events || json;
  const entries = conv?.entries || [];
  const usersById = conv?.users || {};

  for (const e of entries) {
    const m = e.message;
    if (!m?.message_data) continue;
    const d = m.message_data;
    const ts = Number(d.time || m.time || Date.now());
    const senderId = String(d.sender_id ?? m.message_data?.sender_id ?? '');
    const parts = String(m.conversation_id || '').split('-');
    const recipientId = String(d.recipient_id ?? parts.find((p) => p && p !== senderId) ?? selfId ?? '');

    out.push({
      id_str: String(m.id),
      ts,
      created_at: twitterDate(ts),
      text: d.text || '',
      entities: d.entities || { hashtags: [], symbols: [], user_mentions: [], urls: [] },
      sender_id_str: senderId,
      recipient_id_str: recipientId,
      sender_raw: usersById[senderId] || null,
      recipient_raw: usersById[recipientId] || null,
    });
  }
  return out;
}

/** Utilisateurs présents dans les payloads DM (format REST legacy). */
export function harvestDmUsers(json) {
  const conv = json?.inbox_initial_state || json?.user_events || json;
  const usersById = conv?.users || {};
  return Object.values(usersById).map((u) => ({
    id_str: String(u.id_str || u.id),
    screen_name: u.screen_name || '',
    name: u.name || u.screen_name || '',
    created_at: twitterDate(toMs(u.created_at)),
    description: u.description || '',
    url: u.url || null,
    location: u.location || '',
    protected: !!u.protected,
    verified: !!u.verified,
    followers_count: u.followers_count ?? 0,
    friends_count: u.friends_count ?? 0,
    statuses_count: u.statuses_count ?? 0,
    favourites_count: u.favourites_count ?? 0,
    listed_count: 0,
    profile_image_url_https: u.profile_image_url_https || '',
    profile_banner_url: u.profile_banner_url || null,
    following: !!u.following,
  })).filter((u) => u.id_str && u.screen_name);
}
