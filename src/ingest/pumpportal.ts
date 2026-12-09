import WebSocket from "ws";
import { config } from "../config.js";
import { insertToken, insertTrade } from "../db/index.js";

// Формат сообщений PumpPortal не гарантирован. Для токенов (их мало) храним исходный JSON,
// для сделок (их сотни в минуту) — только нужные поля, чтобы экономить диск.

const tracked = new Map<string, number>(); // mint -> время окончания отслеживания (ms)
let ws: WebSocket | null = null;
let backoff = 1000;
export const counters = { tokens: 0, trades: 0 };

const send = (payload: object) => {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
};

function track(mint: string) {
  if (!config.trackTrades) return;
  if (tracked.size >= config.maxTracked) return;
  tracked.set(mint, Date.now() + config.trackMinutes * 60_000);
  send({ method: "subscribeTokenTrade", keys: [mint] });
}

function sweep() {
  const now = Date.now();
  const expired = [...tracked].filter(([, until]) => until <= now).map(([m]) => m);
  if (!expired.length) return;
  for (const m of expired) tracked.delete(m);
  send({ method: "unsubscribeTokenTrade", keys: expired });
}

function handle(msg: any) {
  if (msg && typeof msg.message === "string") {
    console.log("[pumpportal]", msg.message);
    return;
  }
  if (!msg || typeof msg !== "object" || !msg.mint) return;

  if (msg.txType === "create") {
    insertToken.run({
      mint: msg.mint,
      name: msg.name ?? null,
      symbol: msg.symbol ?? null,
      uri: msg.uri ?? null,
      creator: msg.traderPublicKey ?? null,
      pool: msg.pool ?? null,
      created_at: Date.now(),
      signature: msg.signature ?? null,
      initial_buy_sol: msg.solAmount ?? null,
      initial_buy_tokens: msg.initialBuy ?? null,
      market_cap_sol: msg.marketCapSol ?? null,
      v_sol: msg.vSolInBondingCurve ?? null,
      v_tokens: msg.vTokensInBondingCurve ?? null,
      raw: JSON.stringify(msg),
    });
    counters.tokens++;
    track(msg.mint);
    return;
  }

  if ((msg.txType === "buy" || msg.txType === "sell") && msg.signature) {
    insertTrade.run({
      signature: msg.signature,
      mint: msg.mint,
      wallet: msg.traderPublicKey ?? "",
      side: msg.txType,
      sol_amount: msg.solAmount ?? null,
      token_amount: msg.tokenAmount ?? null,
      market_cap_sol: msg.marketCapSol ?? null,
      v_sol: msg.vSolInBondingCurve ?? null,
      v_tokens: msg.vTokensInBondingCurve ?? null,
      ts: Date.now(),
    });
    counters.trades++;
  }
}

export function startPumpPortal() {
  const url = new URL(config.pumpPortalWs);
  if (config.pumpPortalApiKey) url.searchParams.set("api-key", config.pumpPortalApiKey);
  ws = new WebSocket(url);

  ws.on("open", () => {
    console.log(
      `[pumpportal] connected (сделки: ${config.trackTrades ? "вкл" : "выкл — нет ключа"})`,
    );
    backoff = 1000;
    send({ method: "subscribeNewToken" });
    // после реконнекта подписываемся заново на ещё живые токены
    const keys = [...tracked.keys()];
    if (keys.length) send({ method: "subscribeTokenTrade", keys });
  });

  ws.on("message", (data) => {
    try {
      handle(JSON.parse(data.toString()));
    } catch (e) {
      console.error("[pumpportal] parse/db error:", e);
    }
  });

  ws.on("close", () => {
    console.warn(`[pumpportal] closed, reconnect in ${backoff}ms`);
    setTimeout(startPumpPortal, backoff);
    backoff = Math.min(backoff * 2, 30_000);
  });

  ws.on("error", (e) => console.error("[pumpportal] error:", e.message));
}

setInterval(sweep, 30_000);
