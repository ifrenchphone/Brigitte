/**
 * Couche SQLite portable.
 *
 * Node ≥ 22.5 embarque `node:sqlite` (stable depuis Node 24) : aucune
 * compilation, donc rien à casser quand une nouvelle version de Node change
 * l'API V8 — c'est exactement ce qui arrive à better-sqlite3 sur Node 26
 * (`GetPrototype`, `PropertyCallbackInfo::This` supprimés, pas de binaire
 * précompilé).
 *
 * On l'utilise en priorité, et on retombe sur better-sqlite3 pour les Node
 * plus anciens où `node:sqlite` n'existe pas ou reste derrière un flag.
 * L'interface exposée est celle de better-sqlite3 (exec / prepare / run / get
 * / all / transaction), le reste du code ne voit pas la différence.
 */

let backend = null;
let DatabaseSync = null;
let BetterSqlite3 = null;

// SQLITE_BACKEND=better-sqlite3 force le repli (utile pour tester).
const forced = process.env.SQLITE_BACKEND || '';

try {
  if (forced === 'better-sqlite3') throw new Error('repli forcé');
  ({ DatabaseSync } = await import('node:sqlite'));
  backend = 'node:sqlite';
} catch {
  try {
    BetterSqlite3 = (await import('better-sqlite3')).default;
    backend = 'better-sqlite3';
  } catch {
    throw new Error(
      'Aucun moteur SQLite disponible.\n' +
      "  • Node ≥ 24 : `node:sqlite` est intégré, vérifie ta version (node -v).\n" +
      '  • Node 22   : lance avec --experimental-sqlite, ou installe better-sqlite3 :\n' +
      '                npm install better-sqlite3\n' +
      '  • Node 20   : npm install better-sqlite3'
    );
  }
}

export const sqliteBackend = backend;

const n = (v) => (typeof v === 'bigint' ? Number(v) : v);

/** Adapte node:sqlite à l'interface better-sqlite3 utilisée par le projet. */
class NodeSqliteAdapter {
  constructor(path) {
    this.raw = new DatabaseSync(path);
  }

  exec(sql) { this.raw.exec(sql); }

  prepare(sql) {
    const st = this.raw.prepare(sql);
    const clean = (args) => args.map((a) => (a === undefined ? null : a));
    return {
      run: (...a) => {
        const r = st.run(...clean(a));
        return { changes: n(r?.changes ?? 0), lastInsertRowid: n(r?.lastInsertRowid ?? 0) };
      },
      get: (...a) => st.get(...clean(a)),
      all: (...a) => st.all(...clean(a)),
    };
  }

  /** better-sqlite3 fournit db.transaction(fn) -> fonction ; on la rejoue. */
  transaction(fn) {
    return (...args) => {
      this.raw.exec('BEGIN');
      try {
        const out = fn(...args);
        this.raw.exec('COMMIT');
        return out;
      } catch (e) {
        try { this.raw.exec('ROLLBACK'); } catch { /* déjà annulé */ }
        throw e;
      }
    };
  }

  close() { this.raw.close(); }
}

export function openDatabase(path) {
  if (backend === 'node:sqlite') return new NodeSqliteAdapter(path);
  const db = new BetterSqlite3(path);
  return db;
}
