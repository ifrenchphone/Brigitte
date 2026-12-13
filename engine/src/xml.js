/**
 * Sérialisation au format XML de l'API Twitter v1.
 *
 * Twitter 5.0.3 (iOS 5/6) réclame une partie des endpoints en `.xml`
 * (users/show.xml, verify_credentials.xml, home_timeline.xml, friends.xml…).
 * Sans réponse XML, l'app ne charge ni le profil ni certaines vues et
 * boucle sur la requête. On reprend les conventions historiques de l'API v1 :
 *
 *   - un utilisateur seul        -> <user>…</user>
 *   - un tweet seul              -> <status>…</status>
 *   - une liste de tweets        -> <statuses type="array"><status>…</status>…</statuses>
 *   - une liste d'utilisateurs   -> <users type="array"><user>…</user>…</users>
 *   - friends/followers cursored -> <users_list><users type="array">…</users>
 *                                   <next_cursor>…</next_cursor>…</users_list>
 *   - tableau générique          -> <array type="array"><item>…</item>…</array>
 *   - objet générique            -> <hash>…</hash>
 */

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Nom d'élément pour les items d'un tableau porté par la clé `key`.
function itemTag(key) {
  const map = {
    statuses: 'status', users: 'user', media: 'media',
    urls: 'url', hashtags: 'hashtag', user_mentions: 'user_mention',
    symbols: 'symbol', ids: 'id',
  };
  if (map[key]) return map[key];
  if (key && key.endsWith('s')) return key.slice(0, -1); // pluriel -> singulier
  return 'item';
}

function node(key, val) {
  if (val === null || val === undefined) return `<${key}/>`;

  if (Array.isArray(val)) {
    const tag = itemTag(key);
    const inner = val.map((v) => node(tag, v)).join('');
    return `<${key} type="array">${inner}</${key}>`;
  }

  if (typeof val === 'object') {
    const inner = Object.keys(val).map((k) => node(k, val[k])).join('');
    return `<${key}>${inner}</${key}>`;
  }

  if (typeof val === 'boolean') return `<${key}>${val ? 'true' : 'false'}</${key}>`;
  if (typeof val === 'number') return `<${key}>${val}</${key}>`;
  return `<${key}>${esc(val)}</${key}>`;
}

const DECL = '<?xml version="1.0" encoding="UTF-8"?>\n';

/** Devine la racine à partir de la forme de l'objet et du chemin. */
export function toTwitterXml(obj, pathHint = '') {
  const p = pathHint.toLowerCase();

  // Réponse d'erreur : <errors><error>…</error></errors> (ou <hash>).
  if (obj && obj.errors) {
    const items = (Array.isArray(obj.errors) ? obj.errors : [obj.errors])
      .map((e) => `<error>${esc(e.message || e)}</error>`).join('');
    return DECL + `<errors>${items}</errors>`;
  }

  if (Array.isArray(obj)) {
    const looksUser = obj[0] && obj[0].screen_name !== undefined && obj[0].text === undefined;
    const key = looksUser ? 'users' : 'statuses';
    return DECL + node(key, obj);
  }

  if (obj && typeof obj === 'object') {
    // friends/followers cursored -> <users_list>
    if (Array.isArray(obj.users) && ('next_cursor' in obj || 'next_cursor_str' in obj)) {
      return DECL + node('users_list', obj);
    }
    // curseur d'ids
    if (Array.isArray(obj.ids)) return DECL + node('id_list', obj);

    // objet unique : user vs status
    if (obj.screen_name !== undefined && obj.text === undefined) return DECL + node('user', obj);
    if (obj.text !== undefined) return DECL + node('status', obj);

    if (p.includes('verify_credentials') || p.includes('users/show') || p.includes('account'))
      return DECL + node('user', obj);

    return DECL + node('hash', obj);
  }

  return DECL + node('hash', { value: obj });
}
