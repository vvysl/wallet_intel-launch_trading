import "dotenv/config";

const pumpPortalApiKey = process.env.PUMPPORTAL_API_KEY?.trim() || "";

export const config = {
  pumpPortalWs: process.env.PUMPPORTAL_WS ?? "wss://pumpportal.fun/api/data",
  // Ключ PumpPortal с балансом >= 0.02 SOL открывает подписку на сделки
  pumpPortalApiKey,
  dbPath: process.env.DB_PATH ?? "data/wallet-intel.db",
  trackMinutes: Number(process.env.TRACK_MINUTES ?? 30),
  // Сделки включаются, если задан ключ (можно выключить явно: TRACK_TRADES=false)
  trackTrades: process.env.TRACK_TRADES
    ? process.env.TRACK_TRADES === "true"
    : pumpPortalApiKey !== "",
  maxTracked: Number(process.env.MAX_TRACKED ?? 300),
};
