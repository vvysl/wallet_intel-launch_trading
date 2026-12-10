import { db } from "../db/index.js";
import { transaction } from "../db/tx.js";
import { POSITIONS_CTE, PUMP_SUPPLY } from "./positions.js";

// Первая версия фильтров риска. Вес флага = вклад в risk_score (0..1).
export const TOKEN_RULES = {
  sniperWindowS: 5,
  flags: {
    dev_dumped:   { weight: 0.35, test: (r: Row) => r.dev_sold_pct > 50 },
    // дев продал больше, чем купил → получил токены переводом (бандл-кошельки)
    dev_extra_supply: { weight: 0.25, test: (r: Row) => r.dev_sold_pct > 105 },
    serial_dev:   { weight: 0.2,  test: (r: Row) => r.dev_prev_tokens >= 3 },
    sniped:       { weight: 0.2,  test: (r: Row) => r.sniper_pct > 20 },
    concentrated: { weight: 0.15, test: (r: Row) => r.top10_pct > 40 },
    dev_big_buy:  { weight: 0.1,  test: (r: Row) => r.dev_buy_pct > 10 },
  },
};

type Row = {
  mint: string;
  dev_buy_pct: number;
  dev_sold_pct: number;
  dev_prev_tokens: number;
  sniper_pct: number;
  top10_pct: number;
  smart_buyers: number;
  buyers: number;
};

export function evaluateToken(r: Row) {
  const flags: string[] = [];
  let risk = 0;
  for (const [name, f] of Object.entries(TOKEN_RULES.flags)) {
    if (f.test(r)) {
      flags.push(name);
      risk += f.weight;
    }
  }
  return { flags, risk: Math.min(1, risk) };
}

// Риск для токенов из temp.scope.
export function queryTokenRisk(): Row[] {
  const S = PUMP_SUPPLY;
  return db
    .prepare(
      `WITH ${POSITIONS_CTE},
       dev_sells AS (
         SELECT tr.mint, SUM(tr.token_amount) AS sold
         FROM scope_trades tr JOIN scope_tokens t ON t.mint = tr.mint
         WHERE tr.side = 'sell' AND tr.wallet = t.creator
         GROUP BY tr.mint
       ),
       non_dev AS (
         SELECT sp.*, ROW_NUMBER() OVER (PARTITION BY sp.mint ORDER BY sp.first_buy) AS rk
         FROM scored_positions sp WHERE sp.wallet IS NOT sp.creator
       ),
       buyers AS (
         SELECT n.mint,
           TOTAL(CASE WHEN n.entry_delay_s <= ${TOKEN_RULES.sniperWindowS} THEN n.bought_tokens END) AS sniped,
           TOTAL(CASE WHEN n.rk <= 10 THEN n.bought_tokens END) AS top10,
           TOTAL(w.label = 'smart') AS smart_buyers,
           COUNT(*) AS buyers
         FROM non_dev n LEFT JOIN wallet_scores w ON w.wallet = n.wallet
         GROUP BY n.mint
       )
       SELECT t.mint,
         COALESCE(dev.bought_tokens, 0) * 100.0 / ${S} AS dev_buy_pct,
         CASE WHEN COALESCE(dev.bought_tokens, 0) > 0
              THEN COALESCE(ds.sold, 0) * 100.0 / dev.bought_tokens ELSE 0 END AS dev_sold_pct,
         (SELECT COUNT(*) FROM tokens o
           WHERE o.creator = t.creator AND o.mint <> t.mint AND o.created_at < t.created_at) AS dev_prev_tokens,
         COALESCE(b.sniped, 0) * 100.0 / ${S}  AS sniper_pct,
         COALESCE(b.top10, 0) * 100.0 / ${S}   AS top10_pct,
         COALESCE(b.smart_buyers, 0)           AS smart_buyers,
         COALESCE(b.buyers, 0)                 AS buyers
       FROM scope_tokens t
       LEFT JOIN positions dev ON dev.mint = t.mint AND dev.wallet = t.creator
       LEFT JOIN dev_sells ds  ON ds.mint = t.mint
       LEFT JOIN buyers b      ON b.mint = t.mint`,
    )
    .all() as Row[];
}

export function saveTokenRisk(rows: Row[]) {
  const upsert = db.prepare(`
    INSERT OR REPLACE INTO token_risk (mint, dev_buy_pct, dev_sold_pct, dev_prev_tokens, sniper_pct,
      top10_pct, smart_buyers, buyers, flags, risk_score, updated_at)
    VALUES (@mint, @dev_buy_pct, @dev_sold_pct, @dev_prev_tokens, @sniper_pct,
      @top10_pct, @smart_buyers, @buyers, @flags, @risk_score, @updated_at)`);
  const now = Date.now();
  for (const r of rows) {
    const { flags, risk } = evaluateToken(r);
    upsert.run({ ...r, flags: flags.join(","), risk_score: risk, updated_at: now });
  }
}

export function recomputeTokenRisk(): number {
  const rows = queryTokenRisk();
  for (let i = 0; i < rows.length; i += 2000) transaction(() => saveTokenRisk(rows.slice(i, i + 2000)));
  return rows.length;
}
