import { config } from "../config.js";
import { db } from "../db/index.js";
import { setScope, transaction } from "../db/tx.js";
import { POSITIONS_CTE } from "./positions.js";
import { queryTokenRisk, saveTokenRisk } from "./tokens.js";
import { aggregatePositions, regularOnly } from "./wallets.js";

// Токен, за которым слежка точно закончена, считается один раз и навсегда:
// позиции уходят в archived_positions, суммы по кошелькам — в wallet_totals.
// Дальше его сделки в расчётах не участвуют, поэтому пересчёт не растёт вместе с базой.
const BATCH = 100; // маленькие порции — право записи держим недолго

export function finalizeTokens(now = Date.now()): number {
  const cutoff = now - config.trackMaxHours * 3_600_000 - 10 * 60_000;
  const pick = db.prepare(
    "SELECT mint FROM tokens WHERE finalized = 0 AND created_at < ? ORDER BY created_at LIMIT ?",
  );
  db.exec("CREATE TEMP TABLE IF NOT EXISTS touched (wallet TEXT PRIMARY KEY)");
  let done = 0;
  for (;;) {
    const n = transaction(() => {
      const mints = (pick.all(cutoff, BATCH) as { mint: string }[]).map((r) => r.mint);
      if (!mints.length) return 0;
      setScope(mints);
      saveTokenRisk(queryTokenRisk());
      db.exec(`
        DROP TABLE IF EXISTS temp.closing;
        CREATE TEMP TABLE closing AS
        WITH ${POSITIONS_CTE}
        SELECT wallet, mint, buy_sol, sell_sol, bought_tokens, net_tokens, first_buy,
               created_at, creator, pnl_sol, entry_delay_s, buy_rank
        FROM scored_positions;

        INSERT OR IGNORE INTO archived_positions SELECT * FROM temp.closing;
        INSERT OR IGNORE INTO temp.touched SELECT wallet FROM temp.closing;

        INSERT INTO wallet_totals (wallet, tokens, wins, pnl_sol, invested_sol, delay_sum, delay_n, early_entries)
        SELECT * FROM (${aggregatePositions(regularOnly("temp.closing"))}) WHERE true
        ON CONFLICT(wallet) DO UPDATE SET
          tokens = tokens + excluded.tokens, wins = wins + excluded.wins,
          pnl_sol = pnl_sol + excluded.pnl_sol, invested_sol = invested_sol + excluded.invested_sol,
          delay_sum = delay_sum + excluded.delay_sum, delay_n = delay_n + excluded.delay_n,
          early_entries = early_entries + excluded.early_entries;

        UPDATE tokens SET finalized = 1 WHERE mint IN (SELECT mint FROM temp.scope);
        DROP TABLE temp.closing;
      `);
      return mints.length;
    });
    done += n;
    if (n < BATCH) return done;
  }
}
