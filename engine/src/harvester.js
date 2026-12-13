import { chromium } from 'playwright';
import { cfg } from './config.js';
import { logger } from './log.js';
import { store, kv } from './db.js';
import { harvest, harvestDms, harvestDmUsers } from './normalize.js';
import { bus } from './bus.js';

const log = logger('harvest');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Tweets d'un profil : X a renommé UserTweets en UserOriginalsTimeline (2026).
const USER_TWEETS = /\/(UserTweets|UserOriginalsTimeline)\?/;

/** Pages balayées à chaque passe : [url, bucket, scrolls] */
const ROUTES = [
  ['https://x.com/home', 'home', 3],
  ['https://x.com/notifications/mentions', 'mentions', 2],
  ['https://x.com/messages', null, 0],
];

export class Harvester {
  constructor() {
    this.ctx = null;
    this.mainPage = null;
    this.scratch = null;
    this.bucket = null;
    this.waiters = new Set();
    this.timer = null;
    // Deux files : la collecte périodique sur l'onglet principal, et les
    // demandes de l'app (recherche, profil, tweet…) sur l'onglet de travail.
    // Une recherche n'attend donc plus la fin d'une passe complète.
    this.busy = Promise.resolve();
    this.busyScratch = Promise.resolve();
    this.state = {
      running: false,
      loggedIn: false,
      lastRun: null,
      lastError: null,
      passes: 0,
      collected: 0,
    };
  }

  // --- cycle de vie --------------------------------------------------------

  /**
   * Démarre le navigateur une seule fois ; les appels concurrents attendent
   * le même démarrage au lieu de trouver des onglets encore nuls.
   */
  start() {
    if (!this.starting) {
      this.starting = this.launch().catch((e) => { this.starting = null; throw e; });
    }
    return this.starting;
  }

  async launch() {
    log.info('démarrage du navigateur…');
    this.ctx = await chromium.launchPersistentContext(cfg.profileDir, {
      headless: cfg.headless,
      executablePath: cfg.chromiumPath,
      viewport: { width: 1280, height: 1600 },
      userAgent: UA,
      locale: 'fr-FR',
      timezoneId: 'Europe/Paris',
      args: [
        '--disable-blink-features=AutomationControlled',
        '--no-sandbox',
        // Supprime la barre « Chrome ne s'est pas fermé correctement / restaurer »
        // et les fenêtres parasites au lancement.
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-session-crashed-bubble',
        '--hide-crash-restore-bubble',
        '--disable-features=Translate,InfiniteSessionRestore',
        '--disable-infobars',
      ],
    });

    if (cfg.authToken) await this.injectCookies();

    this.ctx.on('response', (res) => this.onResponse(res).catch(() => {}));

    // On ne travaille qu'avec DEUX onglets fixes. Le profil persistant peut en
    // restaurer d'autres au démarrage : on les ferme.
    this.mainPage = this.ctx.pages()[0] || (await this.ctx.newPage());
    for (const p of this.ctx.pages()) {
      if (p !== this.mainPage) await p.close().catch(() => {});
    }
    this.scratch = await this.ctx.newPage();

    // Tout onglet ouvert ENSUITE (popup, lien target=_blank, redirection X…)
    // est un parasite : on le referme aussitôt, sinon Chrome empile un onglet
    // à chaque passe.
    this.ctx.on('page', (p) => {
      if (p !== this.mainPage && p !== this.scratch) {
        p.close().catch(() => {});
      }
    });

    this.state.running = true;
    await this.checkLogin();
    return this;
  }

  async injectCookies() {
    // `expires` obligatoire : un cookie de session n'est pas persisté au disque.
    const expires = Math.floor(Date.now() / 1000) + 365 * 24 * 3600;
    const mk = (name, value, domain) => ({
      name, value, domain, path: '/', httpOnly: name === 'auth_token',
      secure: true, sameSite: 'None', expires,
    });
    const jar = [];
    for (const d of ['.x.com', '.twitter.com']) {
      jar.push(mk('auth_token', cfg.authToken, d));
      if (cfg.ct0) jar.push(mk('ct0', cfg.ct0, d));
    }
    await this.ctx.addCookies(jar);
    log.info('cookies de session injectés depuis .env');
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.state.running = false;
    if (this.ctx) await this.ctx.close().catch(() => {});
    this.ctx = null;
    this.starting = null;
  }

  async checkLogin(page = this.scratch) {
    try {
      await page.goto('https://x.com/home', { waitUntil: 'domcontentloaded', timeout: 45000 });
      await sleep(2500);
      const url = page.url();
      this.state.loggedIn = !/\/(i\/flow\/login|login|\?logout)/.test(url);
      log.info(this.state.loggedIn ? 'session X active' : 'NON connecté à X — lance `xbridge login`');
    } catch (e) {
      this.state.loggedIn = false;
      this.state.lastError = String(e.message || e);
      log.warn('checkLogin:', e.message);
    }
    return this.state.loggedIn;
  }

  // --- interception --------------------------------------------------------

  async onResponse(res) {
    const url = res.url();
    const isGql = url.includes('/i/api/graphql/');
    const isDm = url.includes('/i/api/1.1/dm/');
    if (!isGql && !isDm) return;
    if (res.status() !== 200) return;

    let json;
    try { json = await res.json(); } catch { return; }

    if (isDm) {
      const dms = harvestDms(json, kv.get('self_id'));
      const dmUsers = harvestDmUsers(json);
      if (dmUsers.length) store.saveUsers(dmUsers);
      if (dms.length) { store.saveDms(dms); log.debug(`DM +${dms.length}`); }
      return;
    }

    const { tweets, users } = harvest(json);
    if (users.length) store.saveUsers(users);

    // Les waiters (requêtes à la demande) reçoivent tout, filtré par URL.
    for (const w of this.waiters) {
      if (w.match instanceof RegExp ? w.match.test(url) : url.includes(w.match)) {
        w.tweets.push(...tweets);
        w.users.push(...users);
        if (w.jsons) w.jsons.push(json);
        w.hits += 1;
      }
    }

    if (tweets.length) {
      // Seules les réponses de l'onglet de collecte vont dans les timelines
      // (home, mentions…). Celles de l'onglet de travail sont rangées par la
      // demande qui les a provoquées (recherche, profil…).
      let fromMain = false;
      try { fromMain = res.frame().page() === this.mainPage; } catch { /* page fermée */ }
      const bucket = this.bucketFor(url, fromMain);
      // Tweets réellement nouveaux (pas déjà en base) : à pousser dans le stream.
      const fresh = (bucket === 'home' || bucket === 'mentions')
        ? tweets.filter((t) => !store.tweet(t.id_str))
        : [];
      store.saveTweets(tweets, bucket);
      this.state.collected += tweets.length;
      if (bucket) log.debug(`${bucket} +${tweets.length}`);
      for (const t of fresh) bus.emit('tweet', t);
    }
  }

  bucketFor(url, fromMain = true) {
    if (url.includes('HomeTimeline') || url.includes('HomeLatestTimeline')) return 'home';
    if (url.includes('Notifications')) return 'mentions';
    if (url.includes('Likes')) return 'likes';
    if (!fromMain) return null;
    if (USER_TWEETS.test(url) && this.bucket === 'self') return 'self';
    return this.bucket; // bucket courant de la passe, sinon null (stock brut)
  }

  /**
   * Sérialise les usages du navigateur (une seule navigation à la fois). Une
   * requête de l'app arrivée pendant le démarrage attend que Chromium soit prêt.
   */
  queue(fn) {
    const task = () => this.start().then(fn);
    const run = this.busy.then(task, task);
    this.busy = run.catch(() => {});
    return run;
  }

  /** Comme queue(), pour les demandes de l'app sur l'onglet de travail. */
  queueScratch(fn) {
    const task = () => this.start().then(fn);
    const run = this.busyScratch.then(task, task);
    this.busyScratch = run.catch(() => {});
    return run;
  }

  /**
   * Exécute `fn` en collectant les réponses GraphQL dont l'URL contient `match`.
   */
  async capture(match, fn, { settle = 2500, raw = false } = {}) {
    const w = { match, tweets: [], users: [], hits: 0, ...(raw ? { jsons: [] } : {}) };
    this.waiters.add(w);
    try {
      await fn(w);
      await sleep(settle);
    } finally {
      this.waiters.delete(w);
    }
    return w;
  }

  // --- passe de collecte ---------------------------------------------------

  async pass() {
    return this.queue(async () => {
      for (const [url, bucket, scrolls] of ROUTES) {
        this.bucket = bucket;
        try {
          await this.mainPage.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
          await sleep(3500);
          for (let i = 0; i < scrolls; i++) {
            await this.mainPage.mouse.wheel(0, 2200);
            await sleep(2200);
          }
        } catch (e) {
          log.warn(`route ${url}: ${e.message}`);
          this.state.lastError = `${url}: ${e.message}`;
        }
      }

      // Timeline du compte lui-même
      if (cfg.screenName) {
        this.bucket = 'self';
        try {
          await this.mainPage.goto(`https://x.com/${cfg.screenName}`, {
            waitUntil: 'domcontentloaded', timeout: 45000,
          });
          await sleep(3500);
          await this.mainPage.mouse.wheel(0, 2000);
          await sleep(2000);
        } catch (e) { log.warn(`self timeline: ${e.message}`); }
      }

      this.bucket = null;
      this.state.passes += 1;
      this.state.lastRun = new Date().toISOString();
      store.prune(cfg.retention);

      // Session X tombée : si la dernière passe n'a rien ramené, on revérifie
      // la connexion et on crie clairement plutôt que de tourner à vide.
      const before = this._prevCollected ?? 0;
      const gained = this.state.collected - before;
      this._prevCollected = this.state.collected;
      if (gained === 0) {
        const ok = await this.checkLogin(this.mainPage);
        if (!ok) {
          log.warn('─'.repeat(60));
          log.warn('SESSION X EXPIRÉE — le navigateur est renvoyé vers la page de');
          log.warn('connexion, plus rien n\'est collecté. Réinjecte des cookies frais :');
          log.warn('  node bin/xbridge.js cookies --token <auth_token> --ct0 <ct0>');
          log.warn('puis redémarre. (curl /_xbridge/status -> loggedIn:false)');
          log.warn('─'.repeat(60));
        }
      }

      log.info(`passe #${this.state.passes} terminée — ${this.state.collected} tweets vus au total`);
    });
  }

  startLoop() {
    const tick = () => this.pass().catch((e) => {
      this.state.lastError = String(e.message || e);
      log.error('passe en échec:', e.message);
    });
    tick();
    this.timer = setInterval(tick, cfg.pollIntervalMs);
  }

  // --- opérations à la demande --------------------------------------------

  /**
   * Recherche de tweets. `mode` : 'live' (onglet Récents de X) ou 'top'
   * (onglet Top). `deep` descend plus bas dans les résultats, pour la
   * pagination « tweets plus anciens » de l'app.
   */
  async search(q, count = 20, { mode = 'live', deep = false, bucket = null } = {}) {
    return this.queueScratch(async () => {
      const tab = mode === 'top' ? 'top' : 'live';
      const url = `https://x.com/search?q=${encodeURIComponent(q)}&src=typed_query&f=${tab}`;
      const w = await this.capture('SearchTimeline', async () => {
        await this.scratch.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await sleep(3000);
        await this.scrollDown(this.scratch, deep ? 6 : 2, 2000, 1400);
      }, { settle: 1500 });
      const results = searchResults(w.tweets);
      store.saveTweets(results, bucket || `search:${tab}:${q.toLowerCase()}`);
      return results.slice(0, count);
    });
  }

  /** Descend la page en déclenchant le chargement paresseux. */
  /**
   * Tendances de l'onglet Explorer de X (celles du pays du compte), dans
   * l'ordre affiché. Lues dans les réponses GraphQL (TimelineTrend), sinon
   * dans la page elle-même.
   */
  async trends() {
    return this.queueScratch(async () => {
      // ExplorePage (tendances du haut) puis GenericTimelineById (la liste
      // complète de l'onglet) arrivent ~5 s après le chargement.
      const w = await this.capture(/\/(ExplorePage|GenericTimelineById)\?/, async (w) => {
        await this.scratch.goto('https://x.com/explore/tabs/trending', {
          waitUntil: 'domcontentloaded', timeout: 30000,
        });
        await this.waitHits(w, 2, 15000);
      }, { settle: 300, raw: true });

      const found = new Map();
      const walk = (node) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) { for (const x of node) walk(x); return; }
        if (node.__typename === 'TimelineTrend' && node.name) {
          let query = node.name;
          try {
            const u = new URL(String(node.trend_url?.url || '').replace(/^twitter:\/\/search\/?/, 'https://x.com/search'));
            query = u.searchParams.get('query') || u.searchParams.get('q') || query;
            // X double-encode parfois la requête (%2522…) : on décode jusqu'au texte.
            for (let i = 0; i < 3 && /%[0-9a-f]{2}/i.test(query); i++) query = decodeURIComponent(query);
          } catch { /* lien illisible : on cherche le nom */ }
          if (!found.has(node.name)) {
            found.set(node.name, {
              name: node.name, query,
              context: node.trend_metadata?.domain_context || '',
              volume: node.trend_metadata?.meta_description || '',
            });
          }
          return;
        }
        for (const k of Object.keys(node)) walk(node[k]);
      };
      // L'onglet Tendances (GenericTimelineById, arrivé en second) d'abord,
      // dans son ordre ; puis ce qu'ExplorePage ajoute en plus.
      walk([...w.jsons].reverse());
      if (found.size) return [...found.values()];

      const cells = await this.scratch.$$eval('[data-testid="trend"]',
        (els) => els.map((e) => e.innerText.split('\n').map((l) => l.trim()).filter(Boolean)));
      return cells.map((lines) => {
        // « 1 | · | Trending in France | #Nom | 12,3 k posts » : le nom est
        // la dernière ligne qui n'est ni un rang, ni un contexte, ni un volume.
        const name = lines.filter((l) => !/^\d+$|·|\b(posts?|Tweets?)$/i.test(l)).pop() || lines[0];
        return { name, query: name, context: lines.find((l) => l.includes('·')) || '', volume: '' };
      }).filter((t) => t.name);
    });
  }

  /** Attend que `w` ait reçu au moins `n` réponses de X, au plus `max` ms. */
  async waitHits(w, n = 1, max = 15000) {
    const end = Date.now() + max;
    while (w.hits < n && Date.now() < end) await sleep(150);
    return w.hits >= n;
  }

  async scrollDown(page, times = 3, dy = 2200, wait = 1600) {
    for (let i = 0; i < times; i++) {
      await page.mouse.wheel(0, dy);
      await sleep(wait);
    }
  }

  /**
   * Recherche de comptes (onglet « Personnes » de X), dans l'ordre de
   * pertinence de X. `deep` charge davantage de résultats (pages suivantes).
   */
  async searchUsers(q, count = 20, { deep = false } = {}) {
    return this.queueScratch(async () => {
      const url = `https://x.com/search?q=${encodeURIComponent(q)}&src=typed_query&f=user`;
      const w = await this.capture('SearchTimeline', async () => {
        await this.scratch.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await sleep(3000);
        await this.scrollDown(this.scratch, deep ? 6 : 2, 1600, 1400);
      }, { settle: 1500 });
      if (w.users.length) store.saveUsers(w.users);
      return w.users.slice(0, count);
    });
  }

  /**
   * Tweets d'un compte. `deep` (pagination « voir plus ancien ») descend
   * beaucoup plus loin dans le profil pour charger l'historique.
   */
  async userTimeline(screenName, count = 20, { deep = false } = {}) {
    return this.queueScratch(async () => {
      // On rend la main dès la première page de tweets reçue (~20 tweets),
      // au lieu d'attendre des délais fixes : l'app abandonne vers 30 s.
      const w = await this.capture(USER_TWEETS, async (w) => {
        await this.scratch.goto(`https://x.com/${encodeURIComponent(screenName)}`, {
          waitUntil: 'domcontentloaded', timeout: 30000,
        });
        await this.waitHits(w, 1, 15000);
        if (deep) await this.scrollDown(this.scratch, 10, 2400);
      }, { settle: deep ? 2000 : 300 });
      store.saveTweets(w.tweets, null);
      return w.tweets
        .filter((t) => t.user?.screen_name?.toLowerCase() === screenName.toLowerCase())
        .slice(0, count);
    });
  }

  async userShow(screenName) {
    return this.queueScratch(async () => {
      const w = await this.capture('UserBy', async () => {
        await this.scratch.goto(`https://x.com/${encodeURIComponent(screenName)}`, {
          waitUntil: 'domcontentloaded', timeout: 45000,
        });
        await sleep(3000);
      });
      store.saveUsers(w.users);
      return w.users.find((u) => u.screen_name?.toLowerCase() === screenName.toLowerCase()) || null;
    });
  }

  /**
   * Détail d'un tweet + son fil (réponses, tweet cité). On scrolle pour tirer
   * le contexte et les réponses, pas seulement le tweet cliqué.
   */
  async statusShow(id) {
    return this.queueScratch(async () => {
      const w = await this.capture('TweetDetail', async () => {
        await this.scratch.goto(`https://x.com/i/status/${id}`, {
          waitUntil: 'domcontentloaded', timeout: 45000,
        });
        await sleep(3000);
        await this.scrollDown(this.scratch, 3, 2000);
      }, { settle: 2500 });
      store.saveTweets(w.tweets, null);
      return w.tweets.find((t) => t.id_str === String(id)) || null;
    });
  }

  /** Publie un tweet via l'interface web (composer). */
  async postTweet(text, inReplyTo = null) {
    return this.queueScratch(async () => {
      const url = inReplyTo
        ? `https://x.com/i/status/${inReplyTo}`
        : 'https://x.com/compose/post';

      const w = await this.capture('CreateTweet', async () => {
        await this.scratch.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await sleep(3000);

        if (inReplyTo) {
          const replyBox = this.scratch.locator('[data-testid="tweetTextarea_0"]').first();
          await replyBox.click({ timeout: 20000 });
        }

        const box = this.scratch.locator('[data-testid="tweetTextarea_0"]').first();
        await box.waitFor({ state: 'visible', timeout: 20000 });
        await box.click();
        await box.type(text, { delay: 12 });
        await sleep(700);

        const btn = this.scratch.locator(
          '[data-testid="tweetButton"], [data-testid="tweetButtonInline"]'
        ).first();
        await btn.waitFor({ state: 'visible', timeout: 15000 });
        await btn.click();
        await sleep(2500);
      }, { settle: 3000 });

      const posted = w.tweets.find((t) => t.text?.trim().startsWith(text.slice(0, 40).trim()))
        || w.tweets[0] || null;
      if (posted) store.saveTweets([posted], 'self');
      return posted;
    });
  }

  /** Like / unlike via la page du tweet. */
  async toggleLike(id, like = true) {
    return this.queueScratch(async () => {
      await this.scratch.goto(`https://x.com/i/status/${id}`, {
        waitUntil: 'domcontentloaded', timeout: 45000,
      });
      await sleep(2500);
      const sel = like ? '[data-testid="like"]' : '[data-testid="unlike"]';
      const btn = this.scratch.locator(`article ${sel}`).first();
      await btn.waitFor({ state: 'visible', timeout: 12000 });
      await btn.click();
      await sleep(1500);
      const t = store.tweet(id);
      if (t) { t.favorited = like; store.saveTweets([t], null); }
      return t;
    });
  }

  /** Retweet / annulation. */
  async toggleRetweet(id, on = true) {
    return this.queueScratch(async () => {
      await this.scratch.goto(`https://x.com/i/status/${id}`, {
        waitUntil: 'domcontentloaded', timeout: 45000,
      });
      await sleep(2500);
      const trigger = on ? '[data-testid="retweet"]' : '[data-testid="unretweet"]';
      await this.scratch.locator(`article ${trigger}`).first().click({ timeout: 12000 });
      await sleep(900);
      const confirm = on ? '[data-testid="retweetConfirm"]' : '[data-testid="unretweetConfirm"]';
      await this.scratch.locator(confirm).first().click({ timeout: 8000 }).catch(() => {});
      await sleep(1500);
      const t = store.tweet(id);
      if (t) { t.retweeted = on; store.saveTweets([t], null); }
      return t;
    });
  }
}

/**
 * Ne garde que les vrais résultats d'une recherche. Le parcours GraphQL ramène
 * aussi les tweets cités et les originaux des retweets, qui apparaîtraient
 * sinon comme des résultats à part, hors sujet.
 */
export function searchResults(tweets) {
  const nested = new Set();
  for (const t of tweets) {
    if (t.quoted_status?.id_str) nested.add(t.quoted_status.id_str);
    if (t.retweeted_status?.id_str) nested.add(t.retweeted_status.id_str);
  }
  const seen = new Set();
  return tweets.filter((t) => {
    if (nested.has(t.id_str) || seen.has(t.id_str)) return false;
    seen.add(t.id_str);
    return true;
  });
}

export const harvester = new Harvester();
