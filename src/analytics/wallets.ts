import { db } from "../db/index.js";
import { transaction } from "../db/tx.js";
import { POSITIONS_CTE } from "./positions.js";

// Пороги — первая версия, подкручиваем по мере накопления данных и бэктеста.
export const WALLET_RULES = {
  minTokensForScore: 3, // меньше — оценке нельзя верить, такие кошельки не оцениваем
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

// Позиции только по обычным токенам: в mayhem цена скачет без сделок, и PnL там не показывает умение.
export const regularOnly = (source: string) =>
  `(SELECT * FROM ${source} WHERE mint NOT IN (SELECT mint FROM tokens WHERE mayhem = 1))`;

// Сводка по кошелькам из набора позиций. Свои токены дева не учитываются во времени входа:
// там он всегда «мгновенный».
export const aggregatePositions = (source: string) => `
  SELECT wallet,
    COUNT(*)          AS tokens,
    SUM(pnl_sol > 0)  AS wins,
    SUM(pnl_sol)      AS pnl_sol,
    SUM(buy_sol)      AS invested_sol,
    TOTAL(CASE WHEN wallet IS NOT creator THEN MAX(entry_delay_s, 0) END) AS delay_sum,
    COUNT(CASE WHEN wallet IS NOT creator THEN entry_delay_s END)         AS delay_n,
    TOTAL(wallet IS NOT creator AND buy_rank <= ${WALLET_RULES.earlyRank}) AS early_entries
  FROM ${source}
  GROUP BY wallet`;

// Оцениваем только кошельки, у которых что-то могло измениться: торговавшие в живых токенах
// (temp.scope) и те, чьи позиции только что ушли в архив (temp.touched).
// Итог = накопленные суммы по завершённым токенам (wallet_totals) + живые позиции.
export function recomputeWalletScores(): number {
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS touched (wallet TEXT PRIMARY KEY);
    DROP TABLE IF EXISTS temp.live;
  `);
  db.exec(`
    CREATE TEMP TABLE live AS
    WITH ${POSITIONS_CTE} ${aggregatePositions(regularOnly("scored_positions"))};
    CREATE UNIQUE INDEX temp.idx_live ON live(wallet);
    INSERT OR IGNORE INTO temp.touched SELECT wallet FROM temp.live;
  `);

  const { total } = db.prepare("SELECT COUNT(*) AS total FROM tokens WHERE mayhem = 0").get() as { total: number };
  const rows = db
    .prepare(
      `WITH merged AS (
         SELECT w.wallet,
           COALESCE(a.tokens, 0)        + COALESCE(l.tokens, 0)        AS tokens,
           COALESCE(a.wins, 0)          + COALESCE(l.wins, 0)          AS wins,
           COALESCE(a.pnl_sol, 0)       + COALESCE(l.pnl_sol, 0)       AS pnl_sol,
           COALESCE(a.invested_sol, 0)  + COALESCE(l.invested_sol, 0)  AS invested_sol,
           COALESCE(a.delay_sum, 0)     + COALESCE(l.delay_sum, 0)     AS delay_sum,
           COALESCE(a.delay_n, 0)       + COALESCE(l.delay_n, 0)       AS delay_n,
           COALESCE(a.early_entries, 0) + COALESCE(l.early_entries, 0) AS early_entries
         FROM temp.touched w
         LEFT JOIN wallet_totals a ON a.wallet = w.wallet
         LEFT JOIN temp.live l     ON l.wallet = w.wallet
       )
       SELECT wallet, tokens, wins, pnl_sol, invested_sol, early_entries,
         delay_sum / NULLIF(delay_n, 0) AS avg_entry_delay_s,
         (SELECT COUNT(*) FROM tokens t WHERE t.creator = merged.wallet) AS created_tokens,
         tokens * 1.0 / ? AS coverage
       FROM merged WHERE tokens >= ${WALLET_RULES.minTokensForScore}`,
    )
    .all(Math.max(total, 1)) as Row[];

  const upsert = db.prepare(`
    INSERT OR REPLACE INTO wallet_scores (wallet, tokens, wins, win_rate, pnl_sol, invested_sol,
      avg_entry_delay_s, early_entries, created_tokens, coverage, label, score, updated_at)
    VALUES (@wallet, @tokens, @wins, @win_rate, @pnl_sol, @invested_sol,
      @avg_entry_delay_s, @early_entries, @created_tokens, @coverage, @label, @score, @updated_at)`);

  // небольшими порциями, чтобы наблюдатель мог писать сделки между ними
  const now = Date.now();
  for (let i = 0; i < rows.length; i += 2000) {
    transaction(() => {
      for (const r of rows.slice(i, i + 2000)) {
        const { winRate, score, label } = scoreWallet(r);
        upsert.run({ ...r, win_rate: winRate, score, label, updated_at: now });
      }
    });
  }
  db.exec("DELETE FROM temp.touched; DROP TABLE temp.live;");
  return rows.length;
}
