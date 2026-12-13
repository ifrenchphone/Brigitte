'use strict';
// FBBridge — publications du cache -> objets « Story » du schéma GraphQL de Facebook iOS 11.0 (2014) — leo vza
// Chaque source est une fonction (champ demandé) -> valeur ; les champs inconnus valent null (l'app les ignore).

module.exports = function feedSchema({ media }) {
  const sizeOf = f => { const c = f.calls.find(x => x.n === 'size'); const n = c && parseInt(c.args[0], 10); return n > 0 ? n : 200; };
  const img = (uri, w, h) => ({ uri: uri ? media(uri) : null, width: w || 200, height: h || 200, scale: 2, name: null });

  function actor(a) {
    return f => {
      switch (f.name) {
        case '__type__': return { name: a.type === 'Page' ? 'Page' : 'User' };
        case 'id': case 'cache_id': return String(a.id);
        case 'name': return a.name;
        case 'profile_picture': { const s = sizeOf(f); return img(a.pic, s, s); }
        case 'structured_name': return { text: a.name, parts: [] };
        case 'url': return 'https://m.facebook.com/' + a.id;
        case 'friendship_status': return a.type === 'Page' ? null : 'ARE_FRIENDS';
        case 'subscribe_status': return 'IS_SUBSCRIBED';
        case 'is_verified': case 'does_viewer_like': case 'has_viewer_saved': case 'is_owned': return false;
        case 'category_names': return [];
        default: return null;
      }
    };
  }

  function photo(p, s) {
    return f => {
      switch (f.name) {
        case '__type__': return { name: 'Photo' };
        case 'id': return String(p.id || s.id + '_p');
        case 'image': return img(p.uri, p.width, p.height);
        case 'width': return p.width || 200;
        case 'height': return p.height || 200;
        case 'created_time': case 'modified_time': return s.time || Math.floor(s.seen / 1000);
        case 'focus': return { x: 0.5, y: 0.5 };
        case 'is_playable': case 'is_disturbing': case 'can_viewer_add_tags': case 'is_viewer_suggested_tagger': return false;
        case 'tags': case 'face_boxes': return { edges: [], count: 0 };
        default: return null;
      }
    };
  }

  function attachments(s) {
    if (s.photos && s.photos.length) {
      // albums : une seule photo pour l'instant (la mise en page « album » de l'app donnait CALayer position NaN)
      const one = true;
      return [f => {
        switch (f.name) {
          case 'style_list': return one ? ['photo'] : ['album'];
          case 'media': return photo(s.photos[0], s);
          case 'subattachments': return one ? [] : s.photos.map(p => (g => g.name === 'media' ? photo(p, s) : g.name === 'style_list' ? ['photo'] : g.name === 'url' ? s.url : null));
          case 'url': return s.url;
          case 'deduplication_key': return s.id;
          case 'title': case 'subtitle': return null;
          case 'action_links': case 'properties': return [];
          default: return null;
        }
      }];
    }
    if (s.link && s.linkPhoto) { // carte de lien seulement avec une image : sans, l'app divise 0 par 0 (CALayer position NaN)
      return [f => {
        switch (f.name) {
          case 'style_list': return ['share'];
          case 'title': return s.link.title || '';
          case 'source': return s.link.source ? { text: s.link.source } : null;
          case 'description': return { text: '', ranges: [], aggregated_ranges: [] };
          case 'url': return s.url;
          case 'deduplication_key': return s.id;
          case 'action_links': case 'properties': case 'subattachments': return [];
          default: return null;
        }
      }];
    }
    return [];
  }

  // Phrases J'aime : seulement le nombre, jamais les noms
  function likeSentence(s, viewerLikes) {
    const n = Math.max(0, (s.likes || 0) - (s.liked ? 1 : 0));
    const t = viewerLikes ? (n ? `Vous et ${n} autre${n > 1 ? 's' : ''} personne${n > 1 ? 's' : ''} aimez ça.` : 'Vous aimez ça.') : (n ? `${n} personne${n > 1 ? 's' : ''} aime${n > 1 ? 'nt' : ''} ça.` : '');
    return { text: t, ranges: [], aggregated_ranges: [] };
  }
  function feedback(s) {
    return f => {
      switch (f.name) {
        case 'id': return 'fb_' + s.id;
        case 'legacy_api_post_id': return s.post_id || s.id;
        case 'likers': return { count: s.likes || 0 };
        case 'top_level_comments': return { count: s.comments || 0 };
        case 'comments': return { count: s.comments || 0, edges: [] };
        case 'reshares': return { count: s.shares || 0 };
        case 'can_viewer_comment': case 'can_viewer_like': return true;
        case 'does_viewer_like': return !!s.liked;
        case 'can_viewer_comment_with_photo': case 'can_viewer_subscribe': case 'is_viewer_subscribed': case 'supports_ranked_comments': return false;
        case 'viewer_likes_sentence': return likeSentence(s, true);
        case 'viewer_does_not_like_sentence': return likeSentence(s, false);
        case 'seen_by': return { count: 0, seen_by_everyone: false, page_info: { has_next_page: false, has_previous_page: false, start_cursor: null, end_cursor: null } };
        default: return null;
      }
    };
  }

  // Niveau de test (FB_STORY_LEVEL / panneau) : 1 = squelette, 2 = + auteurs, 3 = + texte, 4 = + réactions, 5 = + pièces jointes, 9 = tout
  const LEVELS = { 1: ['__type__', 'id', 'cache_id', 'creation_time'], 2: ['actors'], 3: ['message', 'url'], 4: ['feedback', 'privacy_scope', 'shareable', 'seen_state'], 5: ['attachments'], 6: ['legacy_api_story_id', 'legacy_story_hideable_id', 'can_viewer_delete', 'can_viewer_edit', 'has_comprehensive_title', 'substory_count'], 7: ['substories', 'with', 'actions', 'attached_action_links', 'inline_activities'], 8: ['negative_feedback_actions', 'story_reaction_units'] };
  const allowed = lvl => { const a = new Set(); for (const [k, v] of Object.entries(LEVELS)) if (+k <= lvl) v.forEach(x => a.add(x)); return a; };
  function story(s) {
    const lvl = +(module.exports.level || 9), A = lvl >= 9 ? null : allowed(lvl);
    return f => {
      if (A && !A.has(f.name)) return null;
      switch (f.name) {
        case '__type__': return { name: 'Story' };
        case 'id': case 'cache_id': return String(s.id);
        case 'legacy_api_story_id': case 'legacy_story_hideable_id': return s.post_id || null;
        case 'creation_time': return s.time || Math.floor(s.seen / 1000);
        case 'url': return s.url;
        case 'actors': return s.actor ? [actor(s.actor)] : [];
        case 'message': { const t = [s.text, s.photos && s.photos.length > 1 ? '+' + (s.photos.length - 1) + ' photo' + (s.photos.length > 2 ? 's' : '') : '', s.link && s.link.title && !(s.photos && s.photos.length) ? '→ ' + s.link.title + (s.link.source ? ' (' + s.link.source + ')' : '') : ''].filter(Boolean).join('\n\n');
          return t ? { text: t, ranges: [], aggregated_ranges: [], image_ranges: [] } : null; }
        case 'attachments': return attachments(s);
        case 'feedback': return feedback(s);
        case 'privacy_scope': return { can_viewer_edit: false, icon_image: { name: 'everyone', uri: null }, label: 'Public' };
        case 'shareable': return g => g.name === '__type__' ? { name: 'Story' } : g.name === 'id' || g.name === 'cache_id' ? String(s.id) : null;
        case 'seen_state': return 'SEEN';
        case 'can_viewer_delete': case 'can_viewer_edit': case 'has_comprehensive_title': return false;
        case 'substory_count': return 0;
        // negative_feedback_actions / story_reaction_units : une liste vide est refusée (FBGraphQLTypeCheckingErrorDomain 5) -> null
        case 'negative_feedback_actions': case 'story_reaction_units': return null;
        case 'substories': case 'with': case 'actions': case 'attached_action_links': case 'inline_activities': return f.sel && f.sel.some(x => x.name === 'edges') ? { edges: [], count: 0 } : [];
        default: return null;
      }
    };
  }

  // news_feed.first(count).after(cursor) : curseur = "c:<index>"
  function newsFeed(stories, params) {
    const start = Math.max(0, parseInt(String(params.startCursor || '').replace(/^c:/, ''), 10) || 0);
    const count = Math.max(1, Math.min(25, parseInt(params.count, 10) || 10));
    const page = stories.slice(start, start + count);
    const more = start + count < stories.length;
    return f => {
      switch (f.name) {
        case 'edges': return page.map(s => (g => g.name === 'node' ? story(s) : g.name === 'deduplication_key' ? String(s.id) : g.name === 'sort_key' ? String(s.time || 0) : g.name === 'cursor' ? 'c:' + start : null));
        case 'page_info': return { has_next_page: more, has_previous_page: start > 0, start_cursor: 'c:' + start, end_cursor: 'c:' + (start + page.length) };
        case 'debug_info': return null;
        default: return null;
      }
    };
  }

  const sentence = t => ({ text: t, ranges: [], aggregated_ranges: [] });
  function comment(c, s) {
    return f => {
      switch (f.name) {
        case '__type__': return { name: 'Comment' };
        case 'id': case 'cache_id': return String(c.id);
        case 'author': return actor(c.author);
        case 'body': return { text: c.text || '', ranges: [], aggregated_ranges: [] };
        case 'created_time': return c.time || (s.time || 0);
        case 'can_viewer_delete': case 'can_viewer_edit': case 'is_marked_as_spam': return false;
        case 'edit_history': return { count: 0 };
        case 'interesting_repliers': return { edges: [] };
        case 'attachments': return [];
        case 'feedback': return g => {
          switch (g.name) {
            case 'id': return 'cfb_' + c.id;
            case 'legacy_api_post_id': return c.legacy_id || null;
            case 'likers': return { count: c.likes || 0 };
            case 'top_level_comments': return { count: 0, edges: [], page_info: { has_next_page: false, has_previous_page: false, start_cursor: null, end_cursor: null } };
            case 'can_viewer_like': case 'can_viewer_comment': return true;
            case 'does_viewer_like': case 'can_viewer_comment_with_photo': case 'can_viewer_subscribe': case 'is_viewer_subscribed': case 'supports_ranked_comments': return false;
            case 'viewer_likes_sentence': return sentence('Vous aimez ça.');
            case 'viewer_does_not_like_sentence': return sentence('');
            default: return null;
          }
        };
        default: return null;
      }
    };
  }
  // node(fb_<id>) des requêtes de commentaires : le feedback de la publication avec ses commentaires
  function feedbackWithComments(s, comments, params) {
    const base = feedback(s), count = Math.max(1, Math.min(50, parseInt(params.count, 10) || 10));
    return f => {
      switch (f.name) {
        case '__type__': return { name: 'Feedback' };
        case 'top_level_comments': return g => {
          switch (g.name) {
            case 'count': return Math.max(s.comments || 0, comments.length);
            case 'edges': return comments.slice(0, count).map(c => (h => h.name === 'node' ? comment(c, s) : h.name === 'cursor' ? String(c.id) : null));
            case 'nodes': return comments.slice(0, count).map(c => comment(c, s));
            case 'page_info': return { has_next_page: false, has_previous_page: false, start_cursor: null, end_cursor: null };
            default: return null;
          }
        };
        default: return base(f);
      }
    };
  }

  // likers : seulement le total (pas la liste des personnes)
  function likersOnly(s) {
    const base = feedback(s);
    return f => {
      if (f.name === 'likers') return { count: s.likes || 0, edges: [], nodes: [], page_info: { has_next_page: false, has_previous_page: false, start_cursor: null, end_cursor: null } };
      if (f.name === '__type__') return { name: 'Feedback' };
      return base(f);
    };
  }
  return { story, newsFeed, feedbackWithComments, likersOnly };
};
