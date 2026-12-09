import { startPumpPortal, portalCounters } from "./ingest/pumpportal.js";
import { startChain, chainCounters } from "./ingest/chain.js";
import { expire, restore, trackedCount } from "./ingest/tracker.js";
import { recomputeAll } from "./analytics/index.js";
import { applyRetention } from "./db/retention.js";
import { config } from "./config.js";

console.log("wallet-intel: наблюдатель запущен (Ctrl+C для остановки)");
console.log(
  `[config] слежка: ${config.trackMinutes} мин + пока активен (тишина ${config.trackIdleMinutes} мин), ` +
    `максимум ${config.trackMaxHours} ч; хранение ${config.retentionDays} дн`,
);
console.log(`[tracker] восстановлено из базы: ${restore()} токенов`);

startPumpPortal();
startChain();

setInterval(() => expire(), 30_000);

setInterval(() => {
  console.log(
    `[stats] новых токенов: блокчейн ${chainCounters.tokens} + PumpPortal ${portalCounters.tokens}, отслеживаем: ${trackedCount()}, ` +
      `сделок записано: ${chainCounters.saved}, переподключений: ${chainCounters.reconnects}`,
  );
}, 60_000);

// Пересчёт оценок кошельков и риска токенов
setInterval(() => {
  try {
    const r = recomputeAll();
    console.log(`[score] кошельков: ${r.wallets}, токенов: ${r.tokens} (${r.ms} мс)`);
  } catch (e) {
    console.error("[score] ошибка:", e);
  }
}, 10 * 60_000);

// Очистка старых сделок: при запуске и раз в сутки
const cleanup = () => {
  try {
    const r = applyRetention();
    if (r.trades) console.log(`[retention] удалено сделок: ${r.trades} (токенов: ${r.tokens}), итоги в архиве`);
  } catch (e) {
    console.error("[retention] ошибка:", e);
  }
};
cleanup();
setInterval(cleanup, 24 * 3_600_000);
