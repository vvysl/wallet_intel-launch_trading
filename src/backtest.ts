// Симулятор: сравнивает правила входа и выхода при разной задержке.
// Без заглядывания в будущее: в момент сигнала известно только то, что было ДО него.
// Первая часть периода — «подбор», остаток — «проверка»: правилу, выбранному на подборе,
// верим только если оно в плюсе и на проверке.
// Один проход по сделкам в порядке времени; в памяти только токены последних часов.
//
//   npm run backtest                 последние 3 дня
//   npm run backtest -- --days 7     последние 7 дней
//   npm run backtest -- --delay 0.5  задержка, для которой печатается общая таблица (по умолчанию 1 с)
//   npm run backtest -- --split 0.5  доля периода на подбор (по умолчанию 0.6)
import { PUMP_SUPPLY } from "./analytics/positions.js";
import { evaluateToken, TOKEN_RULES } from "./analytics/tokens.js";
import { config } from "./config.js";
import { db } from "./db/index.js";

const ASSUME = {
  sizeSol: 0.1,       // размер нашей позиции
  feePct: 0.0125,     // комиссия площадки за сторону (предположение)
  tipSol: 0.0005,     // приоритетная комиссия/чаевые за сторону (предположение)
  minPrevTokens: 3,   // «хороший»: уже торговал хотя бы в N других токенах
  minWinRate: 0.6,
  botCoverage: 0.15,  // доля всех токенов, выше которой это «покупаю всё»
  slowHoldS: 60,      // «медленный»: первую продажу делает не раньше чем через N секунд…
  slowShare: 0.7,     // …в такой доле случаев (минимум 3 продажи)
  consensusS: 60,     // окно, в которое должны купить несколько хороших кошельков
  filterAgeS: 15,     // фильтр риска без кошельков смотрим не раньше этого возраста токена
};
const DELAYS = [0, 0.5, 1, 3, 10];
const MIN_TRADES = 100; // меньше сделок на части периода — выводов не делаем

const ENTRIES = [
  { id: "any", title: "первый попавшийся" },
  { id: "good", title: "хороший кошелёк" },
  { id: "good2", title: "2 хороших за минуту" },
  { id: "good3", title: "3 хороших за минуту" },
  { id: "slow", title: "хороший и медленный" },
  { id: "good_clean", title: "хороший + чистый токен" },
  { id: "any15", title: "первый после 15 с" },
  { id: "clean15", title: "чистый токен после 15 с" },
] as const;
type EntryId = (typeof ENTRIES)[number]["id"];

type Exit = { title: string; maxHoldS: number; followLeader?: boolean; tp?: number; sl?: number; trail?: number };
const EXITS: Exit[] = [
  { title: "за лидером, до 120 с", maxHoldS: 120, followLeader: true },
  { title: "через 30 с", maxHoldS: 30 },
  { title: "через 10 мин", maxHoldS: 600 },
  { title: "+50% / −20%, до 10 мин", maxHoldS: 600, tp: 0.5, sl: 0.2 },
  { title: "откат 25% от пика, до 10 мин", maxHoldS: 600, trail: 0.25 },
];

const arg = (name: string, fallback: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : fallback;
};
const days = arg("days", 3);
const mainDelay = arg("delay", 1);
const split = arg("split", 0.6);
if (!DELAYS.includes(mainDelay)) {
  console.log(`--delay: одно из ${DELAYS.join(", ")}`);
  process.exit(1);
}

type Price = { p: number; vsol: number };
type Position = { buy: number; sell: number; held: number; bought: number; firstBuy?: number; sold?: boolean };
type Order = {
  exit: Exit;
  delay: number;
  stats: Stats;
  leader: string;
  ts: number;
  entry?: Price;
  peak?: number;
  sellTs?: number;
};
type Mint = {
  creator: string;
  createdAt: number;
  devPrevTokens: number;
  devInitialTokens: number;
  sniperTokens: number;
  price?: Price;
  positions: Map<string, Position>; // по кошелькам
  orders: Order[];
  signalled: Set<EntryId>;
  goodBuys: number[]; // время покупок хороших кошельков
};
type Wallet = { n: number; wins: number; pnl: number; sells: number; slowSells: number; open: Set<string> };
type Stats = { n: number; wins: number; sum: number; best: number };

const mints = new Map<string, Mint>();
const wallets = new Map<string, Wallet>();
const creators = new Map<string, number>();
const results = new Map<string, Stats>();
const signals = new Map<EntryId, number>();
let createdCount = 0;

const statsFor = (entry: EntryId, exit: number, delay: number, part: number) => {
  const key = `${entry}:${exit}:${delay}:${part}`;
  let s = results.get(key);
  if (!s) results.set(key, (s = { n: 0, wins: 0, sum: 0, best: -Infinity }));
  return s;
};

// Результат одной копии в долях от вложенного (с комиссиями и нашим влиянием на цену).
function profit(entry: Price, exit: Price) {
  const { sizeSol, feePct, tipSol } = ASSUME;
  const bought = (sizeSol * (1 - feePct)) / (entry.p * (1 + sizeSol / entry.vsol));
  const value = bought * exit.p;
  const back = value * (1 - value / exit.vsol) * (1 - feePct);
  return (back - sizeSol - 2 * tipSol) / sizeSol;
}

// Исполняем всё, чьё время прошло до `now`, по последней цене, известной на тот момент.
function settle(m: Mint, now: number) {
  if (!m.orders.length || !m.price) return;
  let kept = 0;
  for (const o of m.orders) {
    const entryTs = o.ts + o.delay * 1000;
    if (!o.entry && now > entryTs) {
      o.entry = m.price;
      o.peak = m.price.p;
    }
    if (o.entry) {
      const planned = Math.min(
        o.sellTs !== undefined ? o.sellTs + o.delay * 1000 : Infinity,
        o.ts + o.exit.maxHoldS * 1000,
      );
      if (now > Math.max(planned, entryTs)) {
        const r = profit(o.entry, m.price);
        o.stats.n++;
        o.stats.sum += r;
        if (r > 0) o.stats.wins++;
        if (r > o.stats.best) o.stats.best = r;
        continue;
      }
    }
    m.orders[kept++] = o;
  }
  m.orders.length = kept;
}

// Стоп, тейк и откат от пика срабатывают по новой цене; продажа — с той же задержкой.
function checkTriggers(m: Mint, now: number) {
  const price = m.price!.p;
  for (const o of m.orders) {
    if (!o.entry || o.sellTs !== undefined) continue;
    const { tp, sl, trail } = o.exit;
    if (price > o.peak!) o.peak = price;
    const change = price / o.entry.p - 1;
    if ((tp && change >= tp) || (sl && change <= -sl) || (trail && price <= o.peak! * (1 - trail))) o.sellTs = now;
  }
}

const wallet = (id: string) => {
  let w = wallets.get(id);
  if (!w) wallets.set(id, (w = { n: 0, wins: 0, pnl: 0, sells: 0, slowSells: 0, open: new Set() }));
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

function isSlow(id: string) {
  const w = wallets.get(id)!;
  return w.sells >= 3 && w.slowSells / w.sells >= ASSUME.slowShare;
}

// Те же флаги риска, что и в оценке токенов, но по состоянию на момент сигнала.
function isClean(mintId: string, m: Mint) {
  const dev = m.positions.get(m.creator);
  const devBought = Math.max(dev?.bought ?? 0, m.devInitialTokens);
  const devSold = dev ? Math.max(devBought - dev.held, 0) : 0;
  let first10 = 0, seen = 0;
  for (const [wid, p] of m.positions) {
    if (wid === m.creator || p.buy <= 0) continue;
    first10 += p.bought;
    if (++seen === 10) break;
  }
  return !evaluateToken({
    mint: mintId,
    dev_buy_pct: (devBought * 100) / PUMP_SUPPLY,
    dev_sold_pct: devBought > 0 ? (devSold * 100) / devBought : 0,
    dev_prev_tokens: m.devPrevTokens,
    sniper_pct: (m.sniperTokens * 100) / PUMP_SUPPLY,
    top10_pct: (first10 * 100) / PUMP_SUPPLY,
    smart_buyers: 0,
    buyers: seen,
  }).flags.length;
}

const range = db.prepare("SELECT MAX(ts) AS t FROM trades").get() as { t: number | null };
if (!range.t) {
  console.log("Сделок в базе пока нет — сначала запустите наблюдатель (npm run watch).");
  process.exit(0);
}
const last = range.t;
const since = last - days * 86_400_000;
const first = (db.prepare("SELECT MIN(ts) AS t FROM trades WHERE ts >= ?").get(since) as { t: number }).t;
const splitTs = first + (last - first) * split;

// Открываем виртуальные позиции: каждое правило входа срабатывает на токене один раз.
function signal(m: Mint, entry: EntryId, leader: string, ts: number) {
  if (m.signalled.has(entry)) return;
  m.signalled.add(entry);
  signals.set(entry, (signals.get(entry) ?? 0) + 1);
  const part = ts < splitTs ? 0 : 1;
  EXITS.forEach((exit, i) => {
    for (const delay of DELAYS) m.orders.push({ exit, delay, leader, ts, stats: statsFor(entry, i, delay, part) });
  });
}

function onNewBuyer(mintId: string, m: Mint, id: string, ts: number) {
  const aged = ts - m.createdAt >= ASSUME.filterAgeS * 1000;
  signal(m, "any", id, ts);
  if (aged) {
    signal(m, "any15", id, ts);
    if (!m.signalled.has("clean15") && isClean(mintId, m)) signal(m, "clean15", id, ts);
  }
  if (!isGood(id)) return;
  signal(m, "good", id, ts);
  if (isSlow(id)) signal(m, "slow", id, ts);
  if (!m.signalled.has("good_clean") && isClean(mintId, m)) signal(m, "good_clean", id, ts);
  m.goodBuys.push(ts);
  const recent = m.goodBuys.filter((t) => ts - t <= ASSUME.consensusS * 1000).length;
  if (recent >= 2) signal(m, "good2", id, ts);
  if (recent >= 3) signal(m, "good3", id, ts);
}

const tokenRows = db
  .prepare(
    `SELECT mint, creator, created_at, v_sol, v_tokens, initial_buy_tokens FROM tokens
     WHERE created_at >= ? ORDER BY created_at`,
  )
  .iterate(since) as IterableIterator<{ mint: string; creator: string; created_at: number; v_sol: number | null; v_tokens: number | null; initial_buy_tokens: number | null }>;
let nextToken = tokenRows.next();

const addTokensUntil = (ts: number) => {
  while (!nextToken.done && nextToken.value.created_at <= ts) {
    const t = nextToken.value;
    const devPrevTokens = creators.get(t.creator) ?? 0;
    creators.set(t.creator, devPrevTokens + 1);
    mints.set(t.mint, {
      creator: t.creator,
      createdAt: t.created_at,
      devPrevTokens,
      devInitialTokens: t.initial_buy_tokens ?? 0,
      sniperTokens: 0,
      price: t.v_sol && t.v_tokens ? { p: t.v_sol / t.v_tokens, vsol: t.v_sol } : undefined,
      positions: new Map(),
      orders: [],
      signalled: new Set(),
      goodBuys: [],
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
let count = 0, nextSweep = 0;

for (const t of trades) {
  addTokensUntil(t.ts);
  count++;
  if (t.ts >= nextSweep) {
    for (const [id, m] of mints) if (t.ts - m.createdAt > windowMs) close(id, m);
    nextSweep = t.ts + 10 * 60_000;
  }
  const m = mints.get(t.mint);
  if (!m) continue; // токен создан до начала окна

  settle(m, t.ts); // сначала всё, что должно было исполниться до этой сделки

  const prev = m.positions.get(t.wallet);
  if (t.side === "buy" && !prev && t.wallet !== m.creator) onNewBuyer(t.mint, m, t.wallet, t.ts);

  if (t.v_sol && t.v_tokens) {
    m.price = { p: t.v_sol / t.v_tokens, vsol: t.v_sol };
    checkTriggers(m, t.ts);
  }

  if (t.side === "sell") {
    for (const o of m.orders)
      if (o.exit.followLeader && o.leader === t.wallet && o.sellTs === undefined && t.ts > o.ts) o.sellTs = t.ts;
  }

  const p: Position = prev ?? { buy: 0, sell: 0, held: 0, bought: 0 };
  if (t.side === "buy") {
    p.buy += t.sol;
    p.held += t.tok;
    p.bought += t.tok;
    p.firstBuy ??= t.ts;
    wallet(t.wallet).open.add(t.mint);
    if (t.wallet !== m.creator && p.firstBuy - m.createdAt <= TOKEN_RULES.sniperWindowS * 1000) m.sniperTokens += t.tok;
  } else {
    p.sell += t.sol;
    p.held -= t.tok;
    if (p.firstBuy !== undefined && !p.sold) {
      p.sold = true;
      const w = wallet(t.wallet);
      w.sells++;
      if (t.ts - p.firstBuy >= ASSUME.slowHoldS * 1000) w.slowSells++;
    }
  }
  m.positions.set(t.wallet, p);
}
addTokensUntil(last);
for (const m of mints.values()) settle(m, Infinity);

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const avg = (s: Stats) => (s.n ? s.sum / s.n : NaN);
const avgNoBest = (s: Stats) => (s.n > 1 ? (s.sum - s.best) / (s.n - 1) : NaN);
const show = (s: Stats, x: number) => (s.n ? pct(x) : "—");
const row = (s: Stats[]) => ({
  "подбор: сделок": s[0]!.n,
  "подбор: среднее": show(s[0]!, avg(s[0]!)),
  "проверка: сделок": s[1]!.n,
  "проверка: в плюс": show(s[1]!, s[1]!.wins / s[1]!.n),
  "проверка: среднее": show(s[1]!, avg(s[1]!)),
  "проверка: без лучшей": show(s[1]!, avgNoBest(s[1]!)),
});

const variants = ENTRIES.flatMap((entry) =>
  EXITS.map((exit, i) => ({
    entry,
    exit,
    at: (delay: number) => [0, 1].map((part) => statsFor(entry.id, i, delay, part)),
  })),
);

const hours = (ms: number) => (ms / 3_600_000).toFixed(2);
console.log(`Данные: ${hours(last - first)} ч, токенов ${createdCount}, сделок ${count}`);
console.log(`Подбор: первые ${hours(splitTs - first)} ч, проверка: остальные ${hours(last - splitTs)} ч`);
console.log("Сигналов:", ENTRIES.map((e) => `${e.title} — ${signals.get(e.id) ?? 0}`).join("; "));

// Сначала варианты с достаточным числом сделок, внутри — по результату на подборе.
const ranked = variants
  .map((v) => ({ ...v, s: v.at(mainDelay) }))
  .sort((a, b) => {
    const enough = Number(b.s[0]!.n >= MIN_TRADES) - Number(a.s[0]!.n >= MIN_TRADES);
    return enough || (avg(b.s[0]!) || -Infinity) - (avg(a.s[0]!) || -Infinity);
  });

console.log(`\nВсе варианты при задержке ${mainDelay} с (результат на сделку после комиссий):`);
console.table(ranked.map((v) => ({ вход: v.entry.title, выход: v.exit.title, ...row(v.s) })));

const top = ranked.filter((v) => v.s[0]!.n >= MIN_TRADES).slice(0, 3);
top.forEach((v, i) => {
  console.log(`\nМесто ${i + 1} на подборе: «${v.entry.title}», выход ${v.exit.title} — по всем задержкам:`);
  console.table(DELAYS.map((d) => ({ "задержка, с": d, ...row(v.at(d)) })));
});

const survived = ranked.filter(
  ({ s }) => s[0]!.n >= MIN_TRADES && s[1]!.n >= MIN_TRADES && avg(s[0]!) > 0 && avgNoBest(s[1]!) > 0,
);
console.log(
  survived.length
    ? `\nВ плюсе и на подборе, и на проверке (без лучшей сделки): ${survived.map((v) => `«${v.entry.title}» + ${v.exit.title}`).join("; ")}.` +
        `\nВариантов перебрано ${variants.length}, поэтому одиночный плюс может быть случайным — перепроверьте на новых днях.`
    : `\nНи один из ${variants.length} вариантов не в плюсе и на подборе, и на проверке при задержке ${mainDelay} с (минимум ${MIN_TRADES} сделок).`,
);
console.log("\nДопущения:", ASSUME);
