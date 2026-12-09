import { config } from "../config.js";
import { db } from "./index.js";
import { POSITIONS_CTE } from "../analytics/positions.js";

// Удаляем сделки токенов, созданных раньше RETENTION_DAYS дней назад.
// Перед удалением сохраняем итоги позиций в archived_positions — оценки кошельков их учитывают.
export function applyRetention(now = Date.now()) {
  const cutoff = now - config.retentionDays * 86_400_000;
  const old = db.prepare("SELECT COUNT(*) AS n FROM tokens t WHERE created_at < ? AND EXISTS (SELECT 1 FROM trades r WHERE r.mint = t.mint)").get(cutoff) as { n: number };
  if (!old.n) return { tokens: 0, trades: 0 };

  db.exec("BEGIN");
  try {
    db.prepare(
      `INSERT OR REPLACE INTO archived_positions
         (wallet, mint, buy_sol, sell_sol, bought_tokens, net_tokens, first_buy,
          created_at, creator, pnl_sol, entry_delay_s, buy_rank)
       WITH ${POSITIONS_CTE}
       SELECT wallet, mint, buy_sol, sell_sol, bought_tokens, net_tokens, first_buy,
              created_at, creator, pnl_sol, entry_delay_s, buy_rank
       FROM scored_positions WHERE created_at < ?`,
    ).run(cutoff);
    const del = db
      .prepare("DELETE FROM trades WHERE mint IN (SELECT mint FROM tokens WHERE created_at < ?)")
      .run(cutoff);
    db.exec("COMMIT");
    return { tokens: old.n, trades: Number(del.changes) };
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
