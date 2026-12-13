import { cfg } from './config.js';
import { logger } from './log.js';
import { openDatabase, sqliteBackend } from './sqlite.js';

const log = logger('db');
export const db = openDatabase(cfg.dbPath);
log.debug(`moteur SQLite : ${sqliteBackend}`);

db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA synchronous = NORMAL');

db.exec(`
CREATE TABLE IF NOT EXISTS tweets (
  id          TEXT PRIMARY KEY,          -- rest_id du tweet
  ts          INTEGER NOT NULL,          -- created_at en ms epoch
  author_id   TEXT,
  screen_name TEXT,
  json        TEXT NOT NULL,             -- objet normalise (legacy X enrichi)
  seen_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tweets_ts ON tweets(ts DESC);
CREATE INDEX IF NOT EXISTS idx_tweets_author ON tweets(screen_name, ts DESC);

CREATE TABLE IF NOT EXISTS buckets (
  bucket   TEXT NOT NULL,                -- home | mentions | self | likes | search:<q>
  tweet_id TEXT NOT NULL,
  ts       INTEGER NOT NULL,
  PRIMARY KEY (bucket, tweet_id)
);
CREATE INDEX IF NOT EXISTS idx_buckets ON buckets(bucket, ts DESC);

CREATE TABLE IF NOT EXISTS users (
  id          TEXT PRIMARY KEY,
  screen_name TEXT,
  json        TEXT NOT NULL,
  seen_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_users_sn ON users(lower(screen_name));

CREATE TABLE IF NOT EXISTS dms (
  id      TEXT PRIMARY KEY,
  ts      INTEGER NOT NULL,
  json    TEXT NOT NULL,
  seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dms_ts ON dms(ts DESC);

CREATE TABLE IF NOT EXISTS api_keys (
  key       TEXT PRIMARY KEY,
  label     TEXT,
  created_at INTEGER NOT NULL,
  last_seen  INTEGER,
  revoked    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS kv (
  k TEXT PRIMARY KEY,
  v TEXT
);
`);

// --- helpers generiques ----------------------------------------------------

export const kv = {
  get(k, def = null) {
    const r = db.prepare('SELECT v FROM kv WHERE k = ?').get(k);
    return r ? JSON.parse(r.v) : def;
  },
  set(k, v) {
    db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
      .run(k, JSON.stringify(v));
  },
};

const upsertTweet = db.prepare(`
  INSERT INTO tweets (id, ts, author_id, screen_name, json, seen_at)
  VALUES (@id, @ts, @author_id, @screen_name, @json, @seen_at)
  ON CONFLICT(id) DO UPDATE SET json = excluded.json, seen_at = excluded.seen_at
`);

const upsertBucket = db.prepare(`
  INSERT INTO buckets (bucket, tweet_id, ts) VALUES (?, ?, ?)
  ON CONFLICT(bucket, tweet_id) DO NOTHING
`);

const upsertUser = db.prepare(`
  INSERT INTO users (id, screen_name, json, seen_at)
  VALUES (@id, @screen_name, @json, @seen_at)
  ON CONFLICT(id) DO UPDATE SET screen_name = excluded.screen_name,
                                json = excluded.json,
                                seen_at = excluded.seen_at
`);

const upsertDm = db.prepare(`
  INSERT INTO dms (id, ts, json, seen_at) VALUES (@id, @ts, @json, @seen_at)
  ON CONFLICT(id) DO UPDATE SET json = excluded.json
`);

export const store = {
  /** @param {object[]} tweets tweets normalises */
  saveTweets(tweets, bucket) {
    if (!tweets?.length) return 0;
    const now = Date.now();
    const tx = db.transaction((list) => {
      for (const t of list) {
        upsertTweet.run({
          id: t.id_str,
          ts: t.ts,
          author_id: t.user?.id_str ?? null,
          screen_name: t.user?.screen_name ?? null,
          json: JSON.stringify(t),
          seen_at: now,
        });
        if (bucket) upsertBucket.run(bucket, t.id_str, t.ts);
      }
    });
    tx(tweets);
    return tweets.length;
  },

  saveUsers(users) {
    if (!users?.length) return 0;
    const now = Date.now();
    const tx = db.transaction((list) => {
      for (const u of list) {
        upsertUser.run({
          id: u.id_str,
          screen_name: u.screen_name ?? null,
          json: JSON.stringify(u),
          seen_at: now,
        });
      }
    });
    tx(users);
    return users.length;
  },

  saveDms(items) {
    if (!items?.length) return 0;
    const now = Date.now();
    const tx = db.transaction((list) => {
      for (const d of list) {
        upsertDm.run({ id: d.id_str, ts: d.ts, json: JSON.stringify(d), seen_at: now });
      }
    });
    tx(items);
    return items.length;
  },

  /**
   * Lit une timeline en respectant la semantique Twitter v1.1
   * (count / since_id / max_id, tri decroissant sur l'id).
   */
  timeline(bucket, { count = 20, sinceId = null, maxId = null } = {}) {
    const where = ['b.bucket = ?'];
    const args = [bucket];
    if (sinceId) { where.push('CAST(b.tweet_id AS INTEGER) > CAST(? AS INTEGER)'); args.push(sinceId); }
    if (maxId) { where.push('CAST(b.tweet_id AS INTEGER) <= CAST(? AS INTEGER)'); args.push(maxId); }
    args.push(Math.min(Math.max(count, 1), 200));
    const rows = db.prepare(`
      SELECT t.json FROM buckets b
      JOIN tweets t ON t.id = b.tweet_id
      WHERE ${where.join(' AND ')}
      ORDER BY CAST(b.tweet_id AS INTEGER) DESC
      LIMIT ?
    `).all(...args);
    return rows.map((r) => JSON.parse(r.json));
  },

  userTimeline(screenName, opts = {}) {
    const { count = 20, sinceId = null, maxId = null } = opts;
    const where = ['lower(t.screen_name) = lower(?)'];
    const args = [screenName];
    if (sinceId) { where.push('CAST(t.id AS INTEGER) > CAST(? AS INTEGER)'); args.push(sinceId); }
    if (maxId) { where.push('CAST(t.id AS INTEGER) <= CAST(? AS INTEGER)'); args.push(maxId); }
    args.push(Math.min(Math.max(count, 1), 200));
    const rows = db.prepare(`
      SELECT json FROM tweets t WHERE ${where.join(' AND ')}
      ORDER BY CAST(t.id AS INTEGER) DESC LIMIT ?
    `).all(...args);
    return rows.map((r) => JSON.parse(r.json));
  },

  tweet(id) {
    const r = db.prepare('SELECT json FROM tweets WHERE id = ?').get(String(id));
    return r ? JSON.parse(r.json) : null;
  },

  userByScreenName(sn) {
    const r = db.prepare('SELECT json FROM users WHERE lower(screen_name) = lower(?)').get(sn);
    return r ? JSON.parse(r.json) : null;
  },

  userById(id) {
    const r = db.prepare('SELECT json FROM users WHERE id = ?').get(String(id));
    return r ? JSON.parse(r.json) : null;
  },

  dms({ count = 20, sinceId = null, maxId = null } = {}) {
    const where = ['1=1'];
    const args = [];
    if (sinceId) { where.push('CAST(id AS INTEGER) > CAST(? AS INTEGER)'); args.push(sinceId); }
    if (maxId) { where.push('CAST(id AS INTEGER) <= CAST(? AS INTEGER)'); args.push(maxId); }
    args.push(Math.min(Math.max(count, 1), 200));
    const rows = db.prepare(`
      SELECT json FROM dms WHERE ${where.join(' AND ')}
      ORDER BY ts DESC LIMIT ?
    `).all(...args);
    return rows.map((r) => JSON.parse(r.json));
  },

  /** Purge : garde les N tweets les plus recents par bucket. */
  prune(retention) {
    const buckets = db.prepare('SELECT DISTINCT bucket FROM buckets').all();
    const del = db.prepare(`
      DELETE FROM buckets WHERE bucket = ? AND tweet_id NOT IN (
        SELECT tweet_id FROM buckets WHERE bucket = ? ORDER BY ts DESC LIMIT ?
      )`);
    let removed = 0;
    for (const { bucket } of buckets) removed += del.run(bucket, bucket, retention).changes;
    removed += db.prepare('DELETE FROM tweets WHERE id NOT IN (SELECT tweet_id FROM buckets)').run().changes;
    if (removed) log.debug(`prune: ${removed} lignes supprimees`);
    return removed;
  },

  stats() {
    const g = (q, ...a) => db.prepare(q).get(...a);
    return {
      tweets: g('SELECT COUNT(*) c FROM tweets').c,
      users: g('SELECT COUNT(*) c FROM users').c,
      dms: g('SELECT COUNT(*) c FROM dms').c,
      buckets: db.prepare('SELECT bucket, COUNT(*) c FROM buckets GROUP BY bucket').all(),
    };
  },
};
