import "dotenv/config";

const num = (v: string | undefined, d: number) => (v && !Number.isNaN(Number(v)) ? Number(v) : d);

export const config = {
  // Новые токены (бесплатно)
  pumpPortalWs: process.env.PUMPPORTAL_WS ?? "wss://pumpportal.fun/api/data",
  // Сделки читаем из блокчейна: websocket узла Solana (по умолчанию публичный)
  rpcWs: process.env.RPC_WS ?? "wss://api.mainnet-beta.solana.com",
  dbPath: process.env.DB_PATH ?? "data/wallet-intel.db",

  // Сколько следим за токеном:
  //  - всегда первые TRACK_MINUTES минут;
  //  - дальше, пока по нему были сделки за последние TRACK_IDLE_MINUTES минут;
  //  - но не дольше TRACK_MAX_HOURS часов от создания.
  trackMinutes: num(process.env.TRACK_MINUTES, 30),
  trackIdleMinutes: num(process.env.TRACK_IDLE_MINUTES, 10),
  trackMaxHours: num(process.env.TRACK_MAX_HOURS, 6),

  // Как часто пересчитывать оценки (отдельным процессом)
  recomputeMinutes: num(process.env.RECOMPUTE_MINUTES, 10),

  // Сделки старше стольких дней удаляются (оценки кошельков остаются)
  retentionDays: num(process.env.RETENTION_DAYS, 30),
};
