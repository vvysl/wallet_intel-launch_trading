import { db } from "../db/index.js";
import { POSITIONS_CTE } from "./positions.js";

// Пороги — первая версия, подкручиваем по мере накопления данных и бэктеста.
export const WALLET_RULES = {
  minTokensForScore: 3, // меньше — оценке нельзя верить
  smartMinTokens: 10,
  // Кошелёк, зашедший в слишком большую долю всех токенов, — бот «покупаю всё подряд»
  botMinTokens: 10,
  botMinCoverage: 0.15,
  smartMinScore: 0.6,
  sniperMaxDelayS: 3, // средний вход быстрее 3 секунд → бот-снайпер
  serialCreatorTokens: 2, // создал 2+ токена → серийный дев
  earlyRank: 10,
};

type Row = {
  wallet: string;
  tokens: number;
  wins: number;
  pnl_sol: number;
  invested_sol: number;
  avg_entry_delay_s: number | null;
  early_entries: number;
  created_tokens: number;
  coverage: number; // доля всех увиденных токенов, в которых кошелёк торговал
};

export function scoreWallet(r: Row) {
  const R = WALLET_RULES;
  const winRate = r.tokens ? r.wins / r.tokens : 0;
  let score: number | null = null;
  if (r.tokens >= R.minTokensForScore) {
    const pnlPart = (Math.tanh(r.pnl_sol / 2) + 1) / 2; // 0 SOL → 0.5
    const earlyPart = r.early_entries / r.tokens;
    score = 0.45 * winRate + 0.35 * pnlPart + 0.2 * earlyPart;
  }

  let label = "trader";
  if (r.created_tokens >= R.serialCreatorTokens) label = "creator";
  else if (r.tokens >= R.botMinTokens && r.coverage >= R.botMinCoverage) label = "bot";
  else if (
    r.tokens >= R.minTokensForScore &&
    r.avg_entry_delay_s !== null &&
    r.avg_entry_delay_s <= R.sniperMaxDelayS
  )
    label = "sniper";
  else if (
    score !== null &&
    r.tokens >= R.smartMinTokens &&
    score >= R.smartMinScore &&
    r.pnl_sol > 0
  )
    label = "smart";
  else if (r.tokens < R.minTokensForScore) label = "new";

  return { winRate, score, label };
}

export function recomputeWalletScores(): number {
  const rows = db
    .prepare(
      `WITH ${POSITIONS_CTE}
       SELECT sp.wallet,
         COUNT(*)                                   AS tokens,
         SUM(sp.pnl_sol > 0)                        AS wins,
         SUM(sp.pnl_sol)                            AS pnl_sol,
         SUM(sp.buy_sol)                            AS invested_sol,
         -- свои токены дева не считаем: там вход всегда «мгновенный»
         AVG(CASE WHEN sp.wallet <> sp.creator THEN MAX(sp.entry_delay_s, 0) END) AS avg_entry_delay_s,
         SUM(sp.wallet <> sp.creator AND sp.buy_rank <= ${WALLET_RULES.earlyRank}) AS early_entries,
         (SELECT COUNT(*) FROM tokens t WHERE t.creator = sp.wallet) AS created_tokens,
         COUNT(*) * 1.0 / (SELECT COUNT(*) FROM tokens)            AS coverage
       FROM scored_positions sp
       GROUP BY sp.wallet`,
    )
    .all() as Row[];

  const upsert = db.prepare(`
    INSERT INTO wallet_scores (wallet, tokens, wins, win_rate, pnl_sol, invested_sol,
      avg_entry_delay_s, early_entries, created_tokens, coverage, label, score, updated_at)
    VALUES (@wallet, @tokens, @wins, @win_rate, @pnl_sol, @invested_sol,
      @avg_entry_delay_s, @early_entries, @created_tokens, @coverage, @label, @score, @updated_at)
    ON CONFLICT(wallet) DO UPDATE SET
      tokens=excluded.tokens, wins=excluded.wins, win_rate=excluded.win_rate,
      pnl_sol=excluded.pnl_sol, invested_sol=excluded.invested_sol,
      avg_entry_delay_s=excluded.avg_entry_delay_s, early_entries=excluded.early_entries,
      created_tokens=excluded.created_tokens, coverage=excluded.coverage, label=excluded.label,
      score=excluded.score, updated_at=excluded.updated_at`);

  const now = Date.now();
  db.exec("BEGIN");
  try {
    for (const r of rows) {
      const { winRate, score, label } = scoreWallet(r);
      upsert.run({ ...r, win_rate: winRate, score, label, updated_at: now });
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  return rows.length;
}
