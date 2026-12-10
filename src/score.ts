import { db } from "./db/index.js";
import { recomputeAll } from "./analytics/index.js";

// Наблюдатель сам пересчитывает каждые 10 минут; считаем здесь только если оценки устарели.
const last = (db.prepare("SELECT MAX(updated_at) AS t FROM token_risk").get() as { t: number | null }).t ?? 0;
if (process.argv.includes("--force") || Date.now() - last > 15 * 60_000) {
  const r = recomputeAll();
  console.log(`Пересчитано: кошельков ${r.wallets}, живых токенов ${r.tokens}, в архив ${r.finalized} за ${r.ms} мс\n`);
} else {
  console.log(`Оценки посчитаны ${Math.round((Date.now() - last) / 60_000)} мин назад (пересчитать: npm run score -- --force)\n`);
}

const short = (s: string) => `${s.slice(0, 4)}…${s.slice(-4)}`;
const n = (x: number | null, d = 2) => (x === null ? "-" : Number(x.toFixed(d)));

console.log("Метки кошельков (оцениваются только торговавшие в 3+ токенах):");
console.table(
  db.prepare(`SELECT label, COUNT(*) AS wallets FROM wallet_scores GROUP BY label ORDER BY wallets DESC`).all(),
);

console.log("Топ кошельков по оценке (нужно ≥3 токенов):");
console.table(
  (db.prepare(
    `SELECT wallet, label, score, tokens, coverage, win_rate, pnl_sol, avg_entry_delay_s, early_entries
     FROM wallet_scores WHERE score IS NOT NULL ORDER BY score DESC LIMIT 15`,
  ).all() as any[]).map((w) => ({
    wallet: short(w.wallet), label: w.label, score: n(w.score), tokens: w.tokens,
    cover: `${Math.round(w.coverage * 100)}%`,
    win: `${Math.round(w.win_rate * 100)}%`, pnl_sol: n(w.pnl_sol, 3),
    delay_s: n(w.avg_entry_delay_s, 1), early: w.early_entries,
  })),
);

console.log("Свежие токены и риск:");
console.table(
  (db.prepare(
    `SELECT t.symbol, r.* FROM token_risk r JOIN tokens t USING (mint)
     ORDER BY t.created_at DESC LIMIT 15`,
  ).all() as any[]).map((t) => ({
    symbol: t.symbol, mint: short(t.mint), risk: n(t.risk_score), flags: t.flags || "-",
    dev_buy: `${n(t.dev_buy_pct, 1)}%`, dev_sold: t.dev_sold_pct > 100 ? ">100%" : `${n(t.dev_sold_pct, 0)}%`,
    snipers: `${n(t.sniper_pct, 1)}%`, top10: `${n(t.top10_pct, 1)}%`,
    buyers: t.buyers, smart: t.smart_buyers,
  })),
);
