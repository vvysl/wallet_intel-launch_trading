// Симулятор копирования с задержкой.
// Без заглядывания в будущее: «хорош ли кошелёк» решается только по сделкам ДО сигнала.
// Один проход по сделкам в порядке времени; в памяти только токены последних часов.
//
//   npm run backtest              последние 3 дня
//   npm run backtest -- --days 7  последние 7 дней
import { config } from "./config.js";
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
const DELAYS = [0, 0.5, 1, 3, 10];
const KINDS = ["good", "any"] as const;
type Kind = (typeof KINDS)[number];

const daysArg = process.argv.indexOf("--days");
const days = daysArg > 0 ? Number(process.argv[daysArg + 1]) : 3;

type Position = { buy: number; sell: number; held: number };
type Order = { kind: Kind; delay: number; leader: string; ts: number; entry?: { p: number; vsol: number }; sellTs?: number };
type Mint = {
  creator: string;
  createdAt: number;
  price?: { p: number; vsol: number };
  positions: Map<string, Position>; // по кошелькам
  orders: Order[];
  signalled: Set<Kind>;
};
type Wallet = { n: number; wins: number; pnl: number; open: Set<string> };

const mints = new Map<string, Mint>();
const wallets = new Map<string, Wallet>();
const results = new Map<string, number[]>();
const leaders: Record<Kind, Set<string>> = { good: new Set(), any: new Set() };
const signals: Record<Kind, number> = { good: 0, any: 0 };
let createdCount = 0;

// Результат одной копии в долях от вложенного (с комиссиями и нашим влиянием на цену).
function profit(entry: { p: number; vsol: number }, exit: { p: number; vsol: number }) {
  const { sizeSol, feePct, tipSol } = ASSUME;
  const bought = (sizeSol * (1 - feePct)) / (entry.p * (1 + sizeSol / entry.vsol));
  const value = bought * exit.p;
  const back = value * (1 - value / exit.vsol) * (1 - feePct);
  return (back - sizeSol - 2 * tipSol) / sizeSol;
}

// Исполняем всё, чьё время прошло до `now`, по последней цене, известной на тот момент.
function settle(m: Mint, now: number) {
  if (!m.orders.length || !m.price) return;
  m.orders = m.orders.filter((o) => {
    const entryTs = o.ts + o.delay * 1000;
    if (!o.entry && now > entryTs) o.entry = m.price;
    if (!o.entry) return true;
    const planned = Math.min(
      o.sellTs !== undefined ? o.sellTs + o.delay * 1000 : Infinity,
      o.ts + ASSUME.maxHoldS * 1000,
    );
    if (now <= Math.max(planned, entryTs)) return true;
    const key = `${o.kind}:${o.delay}`;
    if (!results.has(key)) results.set(key, []);
    results.get(key)!.push(profit(o.entry, m.price!));
    return false;
  });
}

const wallet = (id: string) => {
  let w = wallets.get(id);
  if (!w) wallets.set(id, (w = { n: 0, wins: 0, pnl: 0, open: new Set() }));
  return w;
};

const value = (p: Position, m: Mint) => p.sell + Math.max(p.held, 0) * (m.price?.p ?? 0) - p.buy;

// Токен вышел из окна слежки: сворачиваем позиции в итоги кошельков и забываем его.
function close(id: string, m: Mint) {
  settle(m, Infinity);
  for (const [wid, p] of m.positions) {
    if (p.buy <= 0) continue;
    const w = wallet(wid);
    const v = value(p, m);
    w.n++;
    w.pnl += v;
    if (v > 0) w.wins++;
    w.open.delete(id);
  }
  mints.delete(id);
}

function isGood(id: string) {
  const w = wallets.get(id);
  if (!w) return false;
  const n = w.n + w.open.size;
  if (n < ASSUME.minPrevTokens) return false;
  if (n >= 10 && n / createdCount >= ASSUME.botCoverage) return false;
  let wins = w.wins, pnl = w.pnl;
  for (const mintId of w.open) {
    const m = mints.get(mintId)!;
    const v = value(m.positions.get(id)!, m);
    pnl += v;
    if (v > 0) wins++;
  }
  return pnl > 0 && wins / n >= ASSUME.minWinRate;
}

const last = (db.prepare("SELECT MAX(ts) AS t FROM trades").get() as { t: number | null }).t;
if (!last) {
  console.log("Сделок в базе пока нет — сначала запустите наблюдатель (npm run watch).");
  process.exit(0);
}
const since = last - days * 86_400_000;

const tokenRows = db
  .prepare(
    `SELECT mint, creator, created_at, v_sol, v_tokens FROM tokens
     WHERE created_at >= ? ORDER BY created_at`,
  )
  .iterate(since) as IterableIterator<{ mint: string; creator: string; created_at: number; v_sol: number | null; v_tokens: number | null }>;
let nextToken = tokenRows.next();

const addTokensUntil = (ts: number) => {
  while (!nextToken.done && nextToken.value.created_at <= ts) {
    const t = nextToken.value;
    mints.set(t.mint, {
      creator: t.creator,
      createdAt: t.created_at,
      price: t.v_sol && t.v_tokens ? { p: t.v_sol / t.v_tokens, vsol: t.v_sol } : undefined,
      positions: new Map(),
      orders: [],
      signalled: new Set(),
    });
    createdCount++;
    nextToken = tokenRows.next();
  }
};

const trades = db
  .prepare(
    `SELECT mint, wallet, side, sol_amount AS sol, token_amount AS tok, v_sol, v_tokens, ts
     FROM trades WHERE ts >= ? ORDER BY ts`,
  )
  .iterate(since) as IterableIterator<{ mint: string; wallet: string; side: string; sol: number; tok: number; v_sol: number | null; v_tokens: number | null; ts: number }>;

const windowMs = config.trackMaxHours * 3_600_000 + 10 * 60_000;
let count = 0, first = 0, nextSweep = 0;

for (const t of trades) {
  addTokensUntil(t.ts);
  first ||= t.ts;
  count++;
  if (t.ts >= nextSweep) {
    for (const [id, m] of mints) if (t.ts - m.createdAt > windowMs) close(id, m);
    nextSweep = t.ts + 10 * 60_000;
  }
  const m = mints.get(t.mint);
  if (!m) continue; // токен создан до начала окна

  settle(m, t.ts); // сначала всё, что должно было исполниться до этой сделки

  const prev = m.positions.get(t.wallet);
  if (t.side === "buy" && !prev && t.wallet !== m.creator) {
    for (const kind of KINDS) {
      if (m.signalled.has(kind) || (kind === "good" && !isGood(t.wallet))) continue;
      m.signalled.add(kind);
      signals[kind]++;
      leaders[kind].add(t.wallet);
      for (const delay of DELAYS) m.orders.push({ kind, delay, leader: t.wallet, ts: t.ts });
    }
  }

  if (t.v_sol && t.v_tokens) m.price = { p: t.v_sol / t.v_tokens, vsol: t.v_sol };

  if (t.side === "sell") {
    for (const o of m.orders) if (o.leader === t.wallet && o.sellTs === undefined && t.ts > o.ts) o.sellTs = t.ts;
  }

  const p = prev ?? { buy: 0, sell: 0, held: 0 };
  if (t.side === "buy") {
    p.buy += t.sol;
    p.held += t.tok;
    wallet(t.wallet).open.add(t.mint);
  } else {
    p.sell += t.sol;
    p.held -= t.tok;
  }
  m.positions.set(t.wallet, p);
}
addTokensUntil(last);
for (const m of mints.values()) settle(m, Infinity);

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
console.log(`Данные: ${((last - first) / 3_600_000).toFixed(2)} ч, токенов ${createdCount}, сделок ${count}`);

for (const [kind, title] of [["good", "Копируем «хорошие» кошельки"], ["any", "Для сравнения: копируем первого попавшегося"]] as const) {
  console.log(`\n${title}: сигналов ${signals[kind]}, разных кошельков ${leaders[kind].size}`);
  console.table(
    DELAYS.map((d) => {
      const r = (results.get(`${kind}:${d}`) ?? []).sort((a, b) => a - b);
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
