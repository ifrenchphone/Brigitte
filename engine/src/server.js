import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { cfg } from './config.js';
import { logger } from './log.js';
import { router } from './api.js';
import { mediaRouter, pruneMediaCache } from './media.js';
import { harvester } from './harvester.js';
import { hasAnyKey, generateKey, setCustomKey } from './keys.js';
import { kv } from './db.js';
import { toTwitterXml } from './xml.js';
import { als, baseUrlFromReq } from './reqctx.js';

const log = logger('server');

/**
 * Verrou d'instance unique. Deux XBridge sur le même profil Chromium =
 * fenêtres Chrome qui s'empilent et session corrompue. On écrit un PID et on
 * refuse de démarrer si une autre instance est déjà vivante.
 */
function acquireLock() {
  const lockPath = path.join(cfg.dataDir, 'xbridge.pid');
  try {
    if (fs.existsSync(lockPath)) {
      const oldPid = parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10);
      if (oldPid && oldPid !== process.pid) {
        let alive = false;
        try { process.kill(oldPid, 0); alive = true; } catch { alive = false; }
        if (alive) {
          log.error('─'.repeat(60));
          log.error(`Une autre instance XBridge tourne déjà (PID ${oldPid}).`);
          log.error('Deux instances ouvrent deux Chromium sur le même profil →');
          log.error('fenêtres Chrome en cascade. Arrête l\'autre d\'abord :');
          log.error(`  kill ${oldPid}     (ou : pkill -f 'bin/xbridge.js')`);
          log.error('─'.repeat(60));
          process.exit(1);
        }
      }
    }
    fs.writeFileSync(lockPath, String(process.pid));
    const release = () => { try { if (fs.readFileSync(lockPath, 'utf8').trim() === String(process.pid)) fs.unlinkSync(lockPath); } catch { /* ignore */ } };
    process.on('exit', release);
  } catch (e) {
    log.warn('verrou d\'instance:', e.message);
  }
}

export async function serve({ harvest = true } = {}) {
  acquireLock();

  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);

  // iOS 6 envoie du form-urlencoded ; certains tweaks du JSON.
  app.use(express.urlencoded({ extended: false, limit: '2mb' }));
  app.use(express.json({ limit: '2mb' }));

  // Capture l'adresse par laquelle le client joint le bridge (Host), pour que
  // les URLs d'images renvoyées pointent dessus. Tout le reste de la requête
  // s'exécute dans ce contexte.
  app.use((req, res, next) => als.run({ base: baseUrlFromReq(req) }, next));

  app.use((req, res, next) => {
    const t0 = Date.now();
    res.on('finish', () => {
      const line = `${req.method} ${req.originalUrl.split('?')[0]} -> ${res.statusCode} ${Date.now() - t0}ms`;
      (res.statusCode >= 400 ? log.warn : log.debug)(line);
    });
    // L'app iOS 6 est pointilleuse sur les en-têtes de cache.
    res.set('Cache-Control', 'no-cache, no-store');
    next();
  });

  app.use(mediaRouter);

  // Format XML : Twitter 5.0.3 réclame beaucoup d'endpoints en `.xml`
  // (users/show.xml, verify_credentials.xml, home_timeline.xml…). On réécrit
  // l'extension en `.json` pour retomber sur les routes existantes, et on
  // convertit la réponse en XML v1 à la volée en enveloppant res.json.
  app.use((req, res, next) => {
    if (/\.xml(\?|$)/i.test(req.url)) {
      req.wantXml = true;
      req.url = req.url.replace(/\.xml(\?|$)/i, '.json$1');
      const sendJson = res.json.bind(res);
      res.json = (obj) => {
        try {
          res.set('Content-Type', 'application/xml; charset=utf-8');
          return res.send(toTwitterXml(obj, req.path));
        } catch (e) {
          log.warn('XML:', e.message);
          return sendJson(obj);
        }
      };
    }
    next();
  });

  // Twitter 5.0.3 (dernier build iOS 5/6) parle l'API v1, pas v1.1 : ses
  // chemins commencent par /1/. On les normalise en /1.1/ AVANT le routeur,
  // sinon ils tombent en 404. `search.twitter.com/search.json` (racine
  // distincte à l'époque) est ramené sur /1.1/search/tweets.json.
  app.use((req, res, next) => {
    const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    if (req.path === '/search.json' || req.path === '/search') {
      req.url = '/1.1/search/tweets.json' + qs;
    } else if (req.path.startsWith('/1/')) {
      req.url = '/1.1/' + req.url.slice(3);
    } else if (req.path.startsWith('/2/')) {
      // userstream.twitter.com/2/user.json
      req.url = '/1.1/' + req.url.slice(3);
    } else if (req.path.startsWith('/i/')) {
      // Le build 5.0.3 appelle une famille d'endpoints en préfixe /i/ :
      // /i/activity/about_me (mentions), /i/search/typeahead (recherche de
      // comptes), /i/statuses/:id/activity/summary… On les mappe sur /1.1/.
      req.url = '/1.1/' + req.url.slice(3);
    }
    // L'app appelle aussi « search.json » sous le préfixe d'API (/1/search.json),
    // pas seulement à la racine de search.twitter.com.
    if (/^\/1\.1\/search\.json(\?|$)/.test(req.url)) {
      req.url = '/1.1/search/tweets.json' + qs;
    }
    next();
  });

  app.use(router);

  app.use((req, res) => {
    log.warn('endpoint inconnu:', req.method, req.originalUrl);
    res.status(404).json({ errors: [{ code: 34, message: 'Sorry, that page does not exist.' }] });
  });

  // Brigitte : clé fixe de l'instance (la passerelle remplace le mot de passe xAuth de l'app par cette clé).
  if (process.env.XB_FIXED_KEY) setCustomKey(process.env.XB_FIXED_KEY, 'brigitte');
  if (!hasAnyKey()) {
    const k = generateKey('auto-première-exécution');
    log.warn('─'.repeat(60));
    log.warn('Aucune clé API : une clé a été générée automatiquement.');
    log.warn(`  ${k}`);
    log.warn('À reporter dans le champ « api » du tweak sur l\'iPhone.');
    log.warn('─'.repeat(60));
  }

  if (cfg.openRead) {
    log.info('lecture ouverte activée (OPEN_READ) : les GET sont servis sans '
      + 'token. Mets OPEN_READ=false dans .env pour exiger le mot de passe.');
  }

  await new Promise((resolve) => {
    const srv = app.listen(cfg.port, cfg.host, resolve);
    srv.keepAliveTimeout = 65000;
    srv.headersTimeout = 70000;
  });
  log.info(`XBridge écoute sur http://${cfg.host}:${cfg.port} (public: ${cfg.publicUrl})`);

  if (harvest) {
    await harvester.start();
    if (cfg.screenName) {
      const u = await harvester.userShow(cfg.screenName).catch(() => null);
      if (u) kv.set('self_id', u.id_str);
    }
    harvester.startLoop();
  }

  setInterval(() => pruneMediaCache(512), 30 * 60 * 1000).unref();

  const shutdown = async () => {
    log.info('arrêt…');
    await harvester.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
