// Проверка фильтра риска: правда ли токены с флагами потом ведут себя хуже чистых?
// Флаги считаются по тому, что было видно в момент проверки, исход — по следующим минутам.
//
//   npm run risk                      проверка через 30 с и 5 мин после запуска, исход за 30 мин
//   npm run risk -- --days 7          за другой период (по умолчанию 7 дней)
//   npm run risk -- --horizon 10      исход за другое число минут
//   npm run risk -- --min-buyers 10   только токены, где к проверке столько покупателей
//   npm run risk -- --mayhem          только mayhem-токены (по умолчанию только обычные)
import { riskFlags, type LiveToken } from "./analytics/risk-now.js";
import { TOKEN_RULES } from "./analytics/tokens.js";
import { db, markMayhem } from "./db/index.js";

const arg = (name: string, fallback: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : fallback;
};
const days = arg("days", 7);
const horizonMin = arg("horizon", 30);
const minBuyers = arg("min-buyers", 5);
const mayhem = process.argv.includes("--mayhem") ? 1 : 0;
const CHECK_AGES_S = [30, 300];
const GAP_MS = 60_000; // тишина по всем токенам дольше этого — дыра в записи
// SOL в кривой в момент проверки: у только что созданного токена 30.
// Сравнивать надо внутри диапазона: чем выше уже выросла цена, тем больше ей куда падать.
const LEVELS = [
  { title: "почти не вырос (до 35 SOL)", max: 35 },
  { title: "подрос (35–50 SOL)", max: 50 },
  { title: "сильно вырос (от 50 SOL)", max: Infinity },
];

type Token = LiveToken & {
  mint: string;
  createdAt: number;
  vsol: number;
  price?: number;
  buyers: number;
  check?: { price: number; vsol: number; flags: string[]; peak: number };
};
type Outcome = { vsol: number; flags: string[]; change: number; peak: number };

type TokenRow = { mint: string; creator: string; created_at: number; v_sol: number | null; v_tokens: number | null; initial_buy_tokens: number | null; mayhem: number };
type TradeRow = { mint: string; wallet: string; side: string; sol: number; tok: number; v_sol: number | null; v_tokens: number | null; ts: number };

markMayhem();
const last = (db.prepare("SELECT MAX(ts) AS t FROM trades").get() as { t: number | null }).t;
if (!last) {
  console.log("Сделок в базе пока нет — сначала запустите наблюдатель (npm run watch).");
  process.exit(0);
}
const since = last - days * 86_400_000;
const first = (db.prepare("SELECT MIN(ts) AS t FROM trades WHERE ts >= ?").get(since) as { t: number }).t;

function collect(ageS: number) {
  const tokens = new Map<string, Token>();
  const creators = new Map<string, number>();
  const toCheck: Token[] = []; // обе очереди идут в порядке создания токенов
  const toFinish: Token[] = [];
  const gaps: [number, number][] = [];
  const outcomes: Outcome[] = [];
  let checked = 0, finished = 0, inGap = 0;

  const tokenRows = db
    .prepare(
      `SELECT mint, creator, created_at, v_sol, v_tokens, initial_buy_tokens, mayhem FROM tokens
       WHERE created_at >= ? ORDER BY created_at`,
    )
    .iterate(since) as IterableIterator<TokenRow>;
  let nextToken = tokenRows.next();

  const addTokensUntil = (ts: number) => {
    while (!nextToken.done && nextToken.value.created_at <= ts) {
      const r = nextToken.value;
      const devPrevTokens = creators.get(r.creator) ?? 0;
      creators.set(r.creator, devPrevTokens + 1);
      nextToken = tokenRows.next();
      if (r.mayhem !== mayhem) continue;
      const token: Token = {
        mint: r.mint,
        creator: r.creator,
        createdAt: r.created_at,
        devPrevTokens,
        devInitialTokens: r.initial_buy_tokens ?? 0,
        sniperTokens: 0,
        positions: new Map(),
        buyers: 0,
        vsol: r.v_sol ?? 30,
        price: r.v_sol && r.v_tokens ? r.v_sol / r.v_tokens : undefined,
      };
      tokens.set(r.mint, token);
      toCheck.push(token);
      toFinish.push(token);
    }
  };

  // Снимаем состояние в момент проверки и закрываем исходы, чей срок прошёл до `now`.
  const advance = (now: number) => {
    for (; checked < toCheck.length && toCheck[checked]!.createdAt + ageS * 1000 < now; checked++) {
      const t = toCheck[checked]!;
      if (t.price && t.buyers >= minBuyers) {
        t.check = { price: t.price, vsol: t.vsol, flags: riskFlags(t.mint, t), peak: t.price };
      }
      t.positions = new Map(); // дальше нужна только цена
    }
    const life = ageS * 1000 + horizonMin * 60_000;
    for (; finished < toFinish.length && toFinish[finished]!.createdAt + life < now; finished++) {
      const t = toFinish[finished]!;
      tokens.delete(t.mint);
      if (!t.check) continue;
      if (gaps.some(([from, to]) => from < t.createdAt + life && to > t.createdAt)) {
        inGap++;
        continue;
      }
      const { price, vsol, flags, peak } = t.check;
      outcomes.push({ vsol, flags, change: t.price! / price - 1, peak: peak / price - 1 });
    }
  };

  const trades = db
    .prepare(
      `SELECT mint, wallet, side, sol_amount AS sol, token_amount AS tok, v_sol, v_tokens, ts
       FROM trades WHERE ts >= ? ORDER BY ts`,
    )
    .iterate(since) as IterableIterator<TradeRow>;

  let prevTs = first;
  for (const tr of trades) {
    if (tr.ts - prevTs > GAP_MS) gaps.push([prevTs, tr.ts]);
    prevTs = tr.ts;
    addTokensUntil(tr.ts);
    advance(tr.ts);
    const t = tokens.get(tr.mint);
    if (!t) continue;

    if (tr.v_sol && tr.v_tokens) {
      t.price = tr.v_sol / tr.v_tokens;
      t.vsol = tr.v_sol;
      if (t.check && t.price > t.check.peak) t.check.peak = t.price;
    }
    if (t.check || tr.ts > t.createdAt + ageS * 1000) continue;

    let p = t.positions.get(tr.wallet);
    if (!p) t.positions.set(tr.wallet, (p = { buy: 0, bought: 0, held: 0 }));
    if (tr.side === "buy") {
      if (p.buy === 0 && tr.wallet !== t.creator) t.buyers++;
      p.buy += tr.sol;
      p.bought += tr.tok;
      p.held += tr.tok;
      if (tr.wallet !== t.creator && tr.ts - t.createdAt <= TOKEN_RULES.sniperWindowS * 1000) t.sniperTokens += tr.tok;
    } else {
      p.held -= tr.tok;
    }
  }
  return { outcomes, inGap, gaps };
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

function summary(rows: Outcome[]) {
  if (!rows.length) return { токенов: 0, "упал вдвое": "—", "вырастал вдвое": "—", медиана: "—", среднее: "—" };
  const changes = rows.map((r) => r.change).sort((a, b) => a - b);
  return {
    токенов: rows.length,
    "упал вдвое": pct(rows.filter((r) => r.change <= -0.5).length / rows.length),
    "вырастал вдвое": pct(rows.filter((r) => r.peak >= 1).length / rows.length),
    медиана: pct(changes[Math.floor(changes.length / 2)]!),
    среднее: pct(changes.reduce((a, b) => a + b, 0) / changes.length),
  };
}

console.log(`Данные: ${((last - first) / 3_600_000).toFixed(2)} ч. Исход — за ${horizonMin} мин после проверки.`);
console.log(`Токены: ${mayhem ? "только mayhem" : "только обычные (без mayhem)"}`);
console.log(`Берутся токены с ${minBuyers}+ покупателями к моменту проверки.`);

for (const ageS of CHECK_AGES_S) {
  const { outcomes, inGap, gaps } = collect(ageS);
  const gapMin = gaps.reduce((a, [from, to]) => a + (to - from), 0) / 60_000;
  console.log(`\n=== Проверка через ${ageS} с после запуска: токенов ${outcomes.length}` +
    ` (пропущено из-за дыр в записи: ${inGap}, дыр ${gaps.length} на ${gapMin.toFixed(0)} мин)`);

  const groups: [string, (o: Outcome) => boolean][] = [
    ["все", () => true],
    ["без флагов", (o) => !o.flags.length],
    ["есть флаги", (o) => o.flags.length > 0],
    ...Object.keys(TOKEN_RULES.flags).map(
      (f) => [`флаг ${f}`, (o: Outcome) => o.flags.includes(f)] as [string, (o: Outcome) => boolean],
    ),
  ];
  console.table(groups.map(([title, match]) => ({ группа: title, ...summary(outcomes.filter(match)) })));

  console.log("То же при одинаковом уровне цены на момент проверки:");
  console.table(
    LEVELS.flatMap((level, i) => {
      const rows = outcomes.filter((o) => o.vsol < level.max && o.vsol >= (LEVELS[i - 1]?.max ?? 0));
      return [
        { уровень: level.title, группа: "без флагов", ...summary(rows.filter((o) => !o.flags.length)) },
        { уровень: level.title, группа: "есть флаги", ...summary(rows.filter((o) => o.flags.length)) },
      ];
    }),
  );
}
console.log("\nФильтр полезен, если у токенов с флагами «упал вдвое» заметно выше, чем у чистых на том же уровне цены,");
console.log("и это повторяется на новых днях. Группы меньше ~100 токенов ни о чём не говорят.");
