import { db } from "./index.js";

// IMMEDIATE: сразу берём право записи, чтобы два процесса не мешали друг другу посередине.
export function transaction<T>(fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const r = fn();
    db.exec("COMMIT");
    return r;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export function setScope(mints: string[]) {
  db.exec("CREATE TEMP TABLE IF NOT EXISTS scope (mint TEXT PRIMARY KEY); DELETE FROM temp.scope;");
  const ins = db.prepare("INSERT OR IGNORE INTO temp.scope (mint) VALUES (?)");
  for (const m of mints) ins.run(m);
}
