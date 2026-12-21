import type { ResumeStore } from './feed.ts';

// Pass an exclusive bun:sqlite Database on trusted, private local storage.
interface Database {
  exec(sql: string): void;
  query<Row = { pair: string }>(sql: string): { get(...args: string[]): Row | null; run(...args: string[]): void };
}

export function sqliteResume(db: Database): ResumeStore {
  db.exec(`PRAGMA synchronous=FULL;
    PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS reprise_views(owner TEXT NOT NULL, target TEXT PRIMARY KEY, pair TEXT NOT NULL)`);
  let owner = '';
  return {
    bind(scope) {
      db.query('DELETE FROM reprise_views WHERE owner <> ?').run(scope);
      owner = scope;
    },
    load(key) {
      const row = db.query('SELECT pair FROM reprise_views WHERE owner = ? AND target = ?').get(owner, key);
      if (row) return JSON.parse(row.pair);
    },
    save(key, value) {
      if (value) db.query('INSERT OR REPLACE INTO reprise_views VALUES (?, ?, ?)').run(owner, key, JSON.stringify(value));
      else db.query('DELETE FROM reprise_views WHERE target = ?').run(key);
    },
    clear() { db.exec('DELETE FROM reprise_views'); },
  };
}
