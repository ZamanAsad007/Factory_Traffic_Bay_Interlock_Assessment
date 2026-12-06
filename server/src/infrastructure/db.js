import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_MIGRATIONS_DIR = path.join(__dirname, 'migrations');

/**
 * Run all unapplied *.sql migrations from `migrationsDir` in lexicographical order.
 * Each migration executes inside a transaction and is recorded in `schema_migrations`.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {string} [migrationsDir]
 * @returns {string[]} names of newly applied migrations
 */
export function runMigrations(db, migrationsDir = DEFAULT_MIGRATIONS_DIR) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    );
  `);

  if (!fs.existsSync(migrationsDir)) {
    return [];
  }

  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const checkStmt = db.prepare('SELECT 1 FROM schema_migrations WHERE id = ?');
  const insertStmt = db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)');

  const applied = [];
  for (const file of files) {
    if (checkStmt.get(file)) continue;
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    const applyOne = db.transaction(() => {
      db.exec(sql);
      insertStmt.run(file, Date.now());
    });
    applyOne();
    applied.push(file);
  }
  return applied;
}

/**
 * Open a SQLite database in WAL mode with foreign keys enabled, and run migrations.
 *
 * @param {string} dbPath
 * @param {{ migrationsDir?: string }} [options]
 * @returns {import('better-sqlite3').Database}
 */
export function openDatabase(dbPath, options = {}) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  runMigrations(db, options.migrationsDir ?? DEFAULT_MIGRATIONS_DIR);
  return db;
}
