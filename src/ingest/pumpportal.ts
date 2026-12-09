import WebSocket from "ws";
import { config } from "../config.js";
import { insertToken } from "../db/index.js";
import { track } from "./tracker.js";

// PumpPortal: только события создания токенов (бесплатно). Дополнительный источник:
// ловит запуски, пропущенные при обрывах узла, и токены других площадок (bonk).
// Основной источник запусков и все сделки — блокчейн (chain.ts).

let backoff = 1000;
export const portalCounters = { tokens: 0 };

function handle(msg: any) {
  if (msg && typeof msg.message === "string") return console.log("[pumpportal]", msg.message);
  if (!msg || msg.txType !== "create" || !msg.mint) return;
  const now = Date.now();
  const r = insertToken.run({
    mint: msg.mint,
    name: msg.name ?? null,
    symbol: msg.symbol ?? null,
    uri: msg.uri ?? null,
    creator: msg.traderPublicKey ?? null,
    pool: msg.pool ?? null,
    created_at: now,
    signature: msg.signature ?? null,
    initial_buy_sol: msg.solAmount ?? null,
    initial_buy_tokens: msg.initialBuy ?? null,
    market_cap_sol: msg.marketCapSol ?? null,
    v_sol: msg.vSolInBondingCurve ?? null,
    v_tokens: msg.vTokensInBondingCurve ?? null,
    raw: JSON.stringify(msg),
  });
  if (r.changes) portalCounters.tokens++;
  track(msg.mint, now);
}

export function startPumpPortal() {
  const ws = new WebSocket(config.pumpPortalWs);
  ws.on("open", () => {
    console.log("[pumpportal] connected (новые токены)");
    backoff = 1000;
    ws.send(JSON.stringify({ method: "subscribeNewToken" }));
  });
  ws.on("message", (d) => {
    try {
      handle(JSON.parse(d.toString()));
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
