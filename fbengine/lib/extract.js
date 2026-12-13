'use strict';
// FBBridge — extraction des publications du fil depuis les réponses GraphQL actuelles de facebook.com (Comet) — leo vza
// Recherche par clés plutôt que par chemins exacts : résiste aux réorganisations de Facebook.

function* walk(o, depth = 0) {
  if (!o || typeof o !== 'object' || depth > 60) return;
  yield o;
  for (const v of Array.isArray(o) ? o : Object.values(o)) if (v && typeof v === 'object') yield* walk(v, depth + 1);
}
const find = (o, pred) => { for (const x of walk(o)) if (pred(x)) return x; return null; };

// Les réponses GraphQL du site sont du JSON par lignes (une ligne par morceau différé)
function parseChunks(text) {
  const out = [];
  for (const line of String(text).split('\n')) { const l = line.trim(); if (!l.startsWith('{')) continue; try { out.push(JSON.parse(l)); } catch { } }
  return out;
}

function story(node) {
  const actor = find(node, x => Array.isArray(x.actors) && x.actors[0] && x.actors[0].name);
  const a = actor ? actor.actors[0] : null;
  const msg = find(node, x => x.message && typeof x.message.text === 'string');
  const ct = find(node, x => typeof x.creation_time === 'number');
  const photos = []; const seen = new Set();
  for (const x of walk(node)) {
    const img = x.photo_image || (x.__typename === 'Photo' && (x.image || x.viewer_image));
    if (img && img.uri && !seen.has(img.uri) && (img.width || 0) >= 200) { seen.add(img.uri); photos.push({ id: x.id || null, uri: img.uri, width: img.width || 0, height: img.height || 0 }); }
  }
  const rc = find(node, x => x.reaction_count && typeof x.reaction_count.count === 'number');
  const cc = find(node, x => (x.comment_rendering_instance && x.comment_rendering_instance.comments) || typeof x.total_comment_count === 'number');
  const sh = find(node, x => x.share_count && typeof x.share_count.count === 'number');
  const url = find(node, x => typeof x.url === 'string' && /facebook\.com\/.+\/(posts|videos|photos)|story_fbid|permalink/.test(x.url));
  const pic = a && (a.profile_picture || (find(node, x => x.profile_picture && x.profile_picture.uri) || {}).profile_picture);
  const att = find(node, x => x.attachments && Array.isArray(x.attachments) && x.attachments[0] && x.attachments[0].styles);
  const link = att && find(att, x => x.title_with_entities || (x.source && x.source.text));
  return {
    id: node.id, post_id: node.post_id || (find(node, x => typeof x.post_id === 'string') || {}).post_id || null,
    actor: a ? { id: a.id, name: a.name, pic: pic && pic.uri || null, type: a.__typename || 'User' } : null,
    text: msg ? msg.message.text : '',
    time: ct ? ct.creation_time : null,
    photos,
    likes: rc ? rc.reaction_count.count : 0,
    comments: cc ? (cc.total_comment_count ?? (cc.comment_rendering_instance.comments.total_count || 0)) : 0,
    shares: sh ? sh.share_count.count : 0,
    url: url ? url.url : null,
    link: link ? { title: (link.title_with_entities && link.title_with_entities.text) || null, source: link.source && link.source.text || null } : null,
    sponsored: !!find(node, x => x.sponsored_data || x.__typename === 'SponsoredData'),
    liked: !!find(node, x => x.viewer_feedback_reaction_info && typeof x.viewer_feedback_reaction_info === 'object'),
  };
}

// Publications (Story) d'une ou plusieurs réponses : edges -> node.__typename === 'Story'
function storiesFrom(chunks) {
  const out = [];
  for (const c of chunks) for (const x of walk(c)) {
    if (x.node && x.node.__typename === 'Story' && x.cursor !== undefined) { try { out.push({ cursor: x.cursor, ...story(x.node) }); } catch { } }
  }
  return out;
}

// Commentaires (nœuds Comment) d'une ou plusieurs réponses : auteur, texte, date, réactions
function commentsFrom(chunks) {
  const out = new Map();
  for (const c of chunks) for (const x of walk(c)) {
    if (x.__typename !== 'Comment' || !x.id || !x.author || !x.author.name) continue;
    const pic = x.author.profile_picture_depth_0 || x.author.profile_picture_depth_1 || x.author.profile_picture || (find(x.author, y => y.uri && /scontent|fbcdn/.test(y.uri)) || {});
    const rc = find(x, y => y.reactors && typeof y.reactors.count === 'number') || find(x, y => y.reaction_count && typeof y.reaction_count.count === 'number');
    const t = find(x, y => typeof y.created_time === 'number');
    const prev = out.get(x.id) || {};
    out.set(x.id, {
      id: x.id, legacy_id: x.legacy_fbid || prev.legacy_id || null,
      author: { id: x.author.id, name: x.author.name, pic: pic && pic.uri || prev.author && prev.author.pic || null, type: x.author.__typename || 'User' },
      text: (x.body && x.body.text) || prev.text || '',
      time: t ? t.created_time : prev.time || null,
      likes: rc ? (rc.reactors ? rc.reactors.count : rc.reaction_count.count) : prev.likes || 0,
      depth: typeof x.depth === 'number' ? x.depth : 0,
    });
  }
  return [...out.values()].filter(c => !c.depth);
}

// Notifications (lignes NotifPageNotificationRow) : texte, date, lien, état vu/lu, expéditeur (1re entité du texte), images
function notificationsFrom(chunks) {
  const out = new Map();
  for (const c of chunks) for (const x of walk(c)) {
    if (x.__typename !== 'NotifPageNotificationRow' || !x.notif || !x.notif.notif_id) continue;
    const n = x.notif, body = n.body || {}, r = (body.ranges || []).find(y => y.entity && y.entity.id) || null;
    const name = r ? String(body.text || '').substr(r.offset || 0, r.length || 0) || r.entity.short_name || '' : '';
    out.set(n.notif_id, {
      id: n.notif_id, text: body.text || '', time: n.creation_time && n.creation_time.timestamp || null, url: n.url || null,
      seen: !/^UNSEEN/.test(n.seen_state || ''), read: /READ$/.test(n.seen_state || '') && !/UNREAD$/.test(n.seen_state || ''),
      type: n.notif_type || '', img: n.notif_image && n.notif_image.uri || null, icon: n.icon_data && n.icon_data.glyph_icon_url || null,
      sender: r ? { id: String(r.entity.id), name, type: r.entity.__typename || 'User' } : null,
    });
  }
  return [...out.values()].sort((a, b) => (b.time || 0) - (a.time || 0));
}

// Personnes d'une page de recherche : objets User avec id, nom et photo (ordre d'apparition), + ligne de contexte si présente
function peopleFrom(chunks) {
  const out = new Map();
  for (const c of chunks) for (const x of walk(c)) {
    if (x.__typename !== 'User' || !x.id || !x.name || !/^\d+$/.test(String(x.id))) continue;
    const pic = x.profile_picture || x.profilePicture || find(x, y => y.uri && /scontent|fbcdn/.test(y.uri));
    const prev = out.get(x.id) || {};
    out.set(x.id, { id: String(x.id), name: x.name, pic: (pic && pic.uri) || prev.pic || null, verified: !!x.is_verified || !!prev.verified, url: x.url || x.profile_url || prev.url || null });
  }
  return [...out.values()];
}

// Entités d'une page de recherche : personnes, groupes et pages (id numérique, nom, photo, ligne de contexte)
function entitiesFrom(chunks) {
  const out = new Map(), TYPES = { User: 'User', Group: 'Group', Page: 'Page' };
  for (const c of chunks) for (const x of walk(c)) {
    const type = TYPES[x.__typename];
    if (!type || !x.id || !x.name || !/^\d+$/.test(String(x.id))) continue;
    const pic = x.profile_picture || x.profilePicture || (x.cover_photo && x.cover_photo.photo && x.cover_photo.photo.image) || find(x, y => y.uri && /scontent|fbcdn/.test(y.uri));
    const prev = out.get(x.id) || {};
    out.set(x.id, { id: String(x.id), name: x.name, type, pic: (pic && pic.uri) || prev.pic || null, verified: !!x.is_verified || !!prev.verified, url: x.url || x.profile_url || prev.url || null });
  }
  return [...out.values()];
}

module.exports = { parseChunks, storiesFrom, story, walk, find, commentsFrom, notificationsFrom, peopleFrom, entitiesFrom };
