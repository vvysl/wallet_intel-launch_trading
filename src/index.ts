import { startPumpPortal, counters } from "./ingest/pumpportal.js";
import { recomputeAll } from "./analytics/index.js";

console.log("wallet-intel: наблюдатель запущен (Ctrl+C для остановки)");
startPumpPortal();

setInterval(() => {
  console.log(`[stats] токенов: ${counters.tokens}, сделок: ${counters.trades}`);
}, 60_000);

// Пересчёт оценок кошельков и риска токенов
setInterval(() => {
  try {
    const r = recomputeAll();
    console.log(`[score] кошельков: ${r.wallets}, токенов: ${r.tokens} (${r.ms} мс)`);
  } catch (e) {
    console.error("[score] ошибка:", e);
  }
}, 5 * 60_000);
