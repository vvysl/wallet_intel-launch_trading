// Симулятор копирования с задержкой.
// Без заглядывания в будущее: «хорош ли кошелёк» решается только по сделкам ДО сигнала.
import { db } from "./db/index.js";

const ASSUME = {
  sizeSol: 0.1,       // размер нашей позиции
  feePct: 0.0125,     // комиссия площадки за сторону (предположение)
  tipSol: 0.0005,     // приоритетная комиссия/чаевые за сторону (предположение)
  maxHoldS: 120,      // выходим не позже
  minPrevTokens: 3,   // кошелёк уже торговал хотя бы в N других токенах
  minWinRate: 0.6,
  botCoverage: 0.15,  // доля всех токенов, выше которой это «покупаю всё»
};

type Trade = { mint: string; wallet: string; side: string; sol: number; tok: number; v_sol: number | null; v_tok: number | null; ts: number };
const trades = db.prepare(
  `SELECT mint, wallet, side, sol_amount AS sol, token_amount AS tok, v_sol, v_tokens AS v_tok, ts
   FROM trades ORDER BY ts`,
).all() as Trade[];
const tokens = db.prepare("SELECT mint, creator, created_at, v_sol, v_tokens AS v_tok FROM tokens ORDER BY created_at").all() as
  { mint: string; creator: string; created_at: number; v_sol: number; v_tok: number }[];
const creatorOf = new Map(tokens.map((t) => [t.mint, t.creator]));

// история цен по токенам
const prices = new Map<string, { ts: number; p: number; vsol: number }[]>();
const addPrice = (mint: string, ts: number, vs: number | null, vt: number | null) => {
  if (!vs || !vt) return;
  if (!prices.has(mint)) prices.set(mint, []);
  prices.get(mint)!.push({ ts, p: vs / vt, vsol: vs });
};
for (const t of tokens) addPrice(t.mint, t.created_at, t.v_sol, t.v_tok);
for (const t of trades) addPrice(t.mint, t.ts, t.v_sol, t.v_tok);
for (const a of prices.values()) a.sort((x, y) => x.ts - y.ts);
const priceAt = (mint: string, ts: number) => {
  let last;
  for (const x of prices.get(mint) ?? []) {
    if (x.ts > ts) break;
    last = x;
  }
  return last;
};

type Signal = { mint: string; wallet: string; ts: number };

// Идём по времени и копим статистику кошельков; сигнал = первая подходящая покупка в токене.
function findSignals(kind: "good" | "any"): Signal[] {
  const pos = new Map<string, Map<string, { buy: number; sell: number; held: number }>>();
  const signalled = new Set<string>();
  const out: Signal[] = [];
  let created = 0;
  for (const t of trades) {
    while (created < tokens.length && tokens[created]!.created_at <= t.ts) created++;
    const mine = pos.get(t.wallet) ?? new Map();
    pos.set(t.wallet, mine);

    if (t.side === "buy" && !mine.has(t.mint) && !signalled.has(t.mint) && t.wallet !== creatorOf.get(t.mint) && creatorOf.has(t.mint)) {
      let ok = kind === "any";
      if (!ok && mine.size >= ASSUME.minPrevTokens && !(mine.size >= 10 && mine.size / created >= ASSUME.botCoverage)) {
        let wins = 0, pnl = 0;
        for (const [m, p] of mine) {
          const v = p.sell + Math.max(p.held, 0) * (priceAt(m, t.ts)?.p ?? 0) - p.buy;
          pnl += v;
          if (v > 0) wins++;
        }
        ok = pnl > 0 && wins / mine.size >= ASSUME.minWinRate;
      }
      if (ok) {
        signalled.add(t.mint);
        out.push({ mint: t.mint, wallet: t.wallet, ts: t.ts });
      }
    }

    const p = mine.get(t.mint) ?? { buy: 0, sell: 0, held: 0 };
    if (t.side === "buy") { p.buy += t.sol; p.held += t.tok; }
    else { p.sell += t.sol; p.held -= t.tok; }
    mine.set(t.mint, p);
  }
  return out;
}

// Результат одной копии в долях от вложенного (с комиссиями и нашим влиянием на цену).
function simulate(s: Signal, delayS: number): number | null {
  const entry = priceAt(s.mint, s.ts + delayS * 1000);
  if (!entry) return null;
  const leaderSell = trades.find((t) => t.mint === s.mint && t.wallet === s.wallet && t.side === "sell" && t.ts > s.ts);
  const exitTs = Math.min(leaderSell ? leaderSell.ts + delayS * 1000 : Infinity, s.ts + ASSUME.maxHoldS * 1000);
  const exit = priceAt(s.mint, Math.max(exitTs, s.ts + delayS * 1000))!;
  const { sizeSol, feePct, tipSol } = ASSUME;
  const bought = (sizeSol * (1 - feePct)) / (entry.p * (1 + sizeSol / entry.vsol));
  const value = bought * exit.p;
  const back = value * (1 - value / exit.vsol) * (1 - feePct);
  return (back - sizeSol - 2 * tipSol) / sizeSol;
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const hours = (trades.at(-1)!.ts - trades[0]!.ts) / 3_600_000;
console.log(`Данные: ${hours.toFixed(2)} ч, токенов ${tokens.length}, сделок ${trades.length}`);

for (const [kind, title] of [["good", "Копируем «хорошие» кошельки"], ["any", "Для сравнения: копируем первого попавшегося"]] as const) {
  const signals = findSignals(kind);
  console.log(`\n${title}: сигналов ${signals.length}, разных кошельков ${new Set(signals.map((s) => s.wallet)).size}`);
  console.table(
    [0, 0.5, 1, 3, 10].map((d) => {
      const r = signals.map((s) => simulate(s, d)).filter((x): x is number => x !== null).sort((a, b) => a - b);
      if (!r.length) return { delay_s: d };
      const sum = r.reduce((a, b) => a + b, 0);
      return {
        delay_s: d,
        trades: r.length,
        win: pct(r.filter((x) => x > 0).length / r.length),
        avg: pct(sum / r.length),
        median: pct(r[Math.floor(r.length / 2)]!),
        avg_without_best: pct((sum - r.at(-1)!) / Math.max(r.length - 1, 1)),
        total_sol: Number((sum * ASSUME.sizeSol).toFixed(3)),
      };
    }),
  );
}
console.log("\nДопущения:", ASSUME);
