// Один проход: пересчёт оценок + очистка. Запускается наблюдателем каждые 10 минут.
import { recomputeAll } from "./analytics/index.js";
import { applyRetention } from "./db/retention.js";

const r = recomputeAll();
console.log(`[score] кошельков: ${r.wallets}, живых токенов: ${r.tokens}, в архив: ${r.finalized} (${r.ms} мс)`);
const d = applyRetention();
if (d.trades) console.log(`[retention] удалено сделок: ${d.trades} (токенов: ${d.tokens})`);
