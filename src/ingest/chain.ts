import WebSocket from "ws";
import { config } from "../config.js";
import { db, insertToken, insertTrade } from "../db/index.js";
import { PUMP_PROGRAM, parseCreates, parseTrades } from "./pumpfun-logs.js";
import { isTracked, touch, track } from "./tracker.js";

// Сделки pump.fun напрямую из блокчейна: logsSubscribe на программу.
// Приходят сделки по ВСЕМ токенам; сохраняем только отслеживаемые.
// Отсюда же берём запуски новых токенов: PumpPortal присылает лишь ~20% из них.

export const chainCounters = { messages: 0, saved: 0, reconnects: 0, tokens: 0 };

type Row = Parameters<typeof insertTrade.run>[0];
let queue: Row[] = [];
let ws: WebSocket | null = null;
let backoff = 1000;
let lastMessageAt = Date.now();

function onMessage(raw: WebSocket.RawData) {
  lastMessageAt = Date.now();
  const msg = JSON.parse(raw.toString());
  if (msg.error) return console.error("[chain] rpc error:", msg.error.message);
  const v = msg.params?.result?.value;
  if (!v || v.err) return; // неудачные транзакции пропускаем
  chainCounters.messages++;
  const now = Date.now();
  // Создание идёт раньше сделок в той же транзакции (стартовая покупка дева),
  // поэтому сначала регистрируем токен, потом разбираем сделки.
  for (const c of parseCreates(v.logs)) {
    const r = insertToken.run({
      mint: c.mint, name: c.name, symbol: c.symbol, uri: c.uri, creator: c.creator,
      pool: "pump", created_at: now, signature: v.signature,
      // стартовая покупка дева придёт отдельной сделкой из этой же транзакции
      initial_buy_sol: null, initial_buy_tokens: null, market_cap_sol: null,
      v_sol: null, v_tokens: null, raw: null,
    });
    if (r.changes) chainCounters.tokens++;
    track(c.mint, now);
  }
  parseTrades(v.logs).forEach((t, i) => {
    if (!isTracked(t.mint)) return;
    touch(t.mint, now);
    queue.push({
      signature: i === 0 ? v.signature : `${v.signature}:${i}`,
      mint: t.mint,
      wallet: t.wallet,
      side: t.side,
      sol_amount: t.solAmount,
      token_amount: t.tokenAmount,
      market_cap_sol: (t.vSol / t.vTokens) * 1e9,
      v_sol: t.vSol,
      v_tokens: t.vTokens,
      ts: now,
    });
  });
}

// Пишем пачками раз в секунду — так база справляется с потоком.
function flush() {
  if (!queue.length) return;
  const batch = queue;
  queue = [];
  try {
    db.exec("BEGIN IMMEDIATE");
    for (const r of batch) insertTrade.run(r);
    db.exec("COMMIT");
    chainCounters.saved += batch.length;
  } catch (e) {
    if (db.isTransaction) db.exec("ROLLBACK");
    queue = batch.concat(queue); // не теряем пачку: запишем в следующий раз
    console.error("[chain] db error (повторю):", (e as Error).message);
  }
}

export function startChain() {
  ws = new WebSocket(config.rpcWs);
  lastMessageAt = Date.now();

  ws.on("open", () => {
    console.log(`[chain] connected: ${new URL(config.rpcWs).host}`);
    backoff = 1000;
    ws!.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "logsSubscribe",
        params: [{ mentions: [PUMP_PROGRAM] }, { commitment: "confirmed" }],
      }),
    );
  });

  ws.on("message", (d) => {
    try {
      onMessage(d);
    } catch (e) {
      console.error("[chain] parse error:", e);
    }
  });

  ws.on("close", () => {
    chainCounters.reconnects++;
    setTimeout(startChain, backoff);
    backoff = Math.min(backoff * 2, 30_000);
  });

  ws.on("error", (e) => console.error("[chain] error:", e.message));
}

setInterval(flush, 1000);

// Публичный узел иногда «молча» перестаёт слать данные — переподключаемся сами.
// В норме сообщения идут сотнями в секунду, поэтому 20 с тишины — точно обрыв.
const SILENCE_MS = 20_000;
setInterval(() => {
  if (Date.now() - lastMessageAt > SILENCE_MS && ws) {
    console.warn(`[chain] нет данных ${SILENCE_MS / 1000} с, переподключаюсь`);
    lastMessageAt = Date.now();
    ws.terminate();
  }
}, 5_000);
