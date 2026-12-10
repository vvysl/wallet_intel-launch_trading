import { config } from "../config.js";
import { db } from "./index.js";
import { transaction } from "./tx.js";

// Удаляем сделки старше RETENTION_DAYS дней. Только у завершённых токенов (finalized = 1):
// их итоги уже в archived_positions и wallet_totals. finalized = 2 — сделки удалены.
export function applyRetention(now = Date.now()) {
  const cutoff = now - config.retentionDays * 86_400_000;
  const pick = db.prepare("SELECT mint FROM tokens WHERE finalized = 1 AND created_at < ? LIMIT 100");
  const del = db.prepare("DELETE FROM trades WHERE mint = ?");
  const mark = db.prepare("UPDATE tokens SET finalized = 2 WHERE mint = ?");
  const total = { tokens: 0, trades: 0 };
  for (;;) {
    const n = transaction(() => {
      const mints = pick.all(cutoff) as { mint: string }[];
      for (const { mint } of mints) {
        total.trades += Number(del.run(mint).changes);
        mark.run(mint);
      }
      return mints.length;
    });
    total.tokens += n;
    if (n < 100) return total;
  }
}
