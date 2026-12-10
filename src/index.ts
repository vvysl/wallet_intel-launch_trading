import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startPumpPortal, portalCounters } from "./ingest/pumpportal.js";
import { startChain, chainCounters } from "./ingest/chain.js";
import { expire, restore, trackedCount } from "./ingest/tracker.js";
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

// Пересчёт оценок и очистка старых сделок — отдельным процессом,
// чтобы долгий расчёт не останавливал приём данных.
let recomputing = false;
setInterval(() => {
  if (recomputing) return;
  recomputing = true;
  const child = fork(fileURLToPath(new URL("./recompute.ts", import.meta.url)));
  child.on("exit", (code) => {
    recomputing = false;
    if (code) console.error(`[score] пересчёт завершился с кодом ${code}`);
  });
}, config.recomputeMinutes * 60_000);
