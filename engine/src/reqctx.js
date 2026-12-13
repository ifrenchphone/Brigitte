import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Contexte par requête. On y stocke l'URL de base par laquelle l'app a
 * réellement joint le bridge (dérivée de l'en-tête Host), pour que les URLs
 * d'images renvoyées pointent vers CETTE adresse — LAN, IP publique ou
 * domaine — au lieu d'un PUBLIC_URL figé. C'est ce qui fait marcher les
 * photos aussi bien en local qu'à distance sans reconfigurer quoi que ce soit.
 */
export const als = new AsyncLocalStorage();

/** URL de base (schéma + hôte:port) telle que le client la voit, ou null. */
export function baseUrlFromReq(req) {
  const h = req.headers || {};
  // Brigitte : la passerelle multi-clients donne l'URL publique exacte du bridge (avec son préfixe /brigitte/client/<id>).
  if (process.env.BRIGITTE_INTERNAL && h['x-brigitte-internal'] === process.env.BRIGITTE_INTERNAL && /^https?:\/\/[^\s]+$/.test(String(h['x-brigitte-base'] || ''))) return String(h['x-brigitte-base']).replace(/\/+$/, '');
  const proto = String(h['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
  const host = h['x-forwarded-host'] || h.host;
  if (!host) return null;
  return `${proto}://${host}`;
}

/** Base courante depuis le contexte, sinon le fallback fourni. */
export function currentBase(fallback) {
  return als.getStore()?.base || fallback;
}
