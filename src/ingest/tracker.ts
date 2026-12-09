import { config } from "../config.js";
import { db } from "../db/index.js";

// Какие токены сейчас отслеживаем и до какого времени.
type Entry = { createdAt: number; lastTradeAt: number };
const tracked = new Map<string, Entry>();

export function track(mint: string, createdAt: number) {
  if (!tracked.has(mint)) tracked.set(mint, { createdAt, lastTradeAt: createdAt });
}

export function isTracked(mint: string) {
  return tracked.has(mint);
}

export function touch(mint: string, ts: number) {
  const e = tracked.get(mint);
  if (e && ts > e.lastTradeAt) e.lastTradeAt = ts;
}

export function trackedCount() {
  return tracked.size;
}

export function expire(now = Date.now()) {
  const base = config.trackMinutes * 60_000;
  const idle = config.trackIdleMinutes * 60_000;
  const max = config.trackMaxHours * 3_600_000;
  let removed = 0;
  for (const [mint, e] of tracked) {
    const age = now - e.createdAt;
    if (age > max || (age > base && now - e.lastTradeAt > idle)) {
      tracked.delete(mint);
      removed++;
    }
  }
  return removed;
}

// После перезапуска восстанавливаем список по базе, чтобы не потерять ещё живые токены.
export function restore() {
  const since = Date.now() - config.trackMaxHours * 3_600_000;
  const rows = db
    .prepare(
      `SELECT t.mint, t.created_at, COALESCE(MAX(r.ts), t.created_at) AS last_ts
       FROM tokens t LEFT JOIN trades r USING (mint)
       WHERE t.created_at >= ? GROUP BY t.mint`,
    )
    .all(since) as { mint: string; created_at: number; last_ts: number }[];
  for (const r of rows) tracked.set(r.mint, { createdAt: r.created_at, lastTradeAt: r.last_ts });
  expire();
  return tracked.size;
}
