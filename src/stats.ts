import { db } from "./db/index.js";

const one = (sql: string) => db.prepare(sql).get() as Record<string, number>;
console.log("tokens:", one("SELECT COUNT(*) AS n FROM tokens").n);
console.log("trades:", one("SELECT COUNT(*) AS n FROM trades").n);
// считаем по оценкам и итогам: перебор всех сделок на большой базе долгий
console.log("wallets (3+ токенов):", one("SELECT COUNT(*) AS n FROM wallet_scores").n);
console.log("trades за последний час:", one(`SELECT COUNT(*) AS n FROM trades WHERE ts > ${Date.now() - 3_600_000}`).n);
console.log("\nТоп токенов по числу сделок за последний час:");
console.table(
  db
    .prepare(
      `SELECT t.symbol, t.mint, COUNT(*) AS trades
       FROM trades r JOIN tokens t USING (mint)
       WHERE r.ts > ${Date.now() - 3_600_000}
       GROUP BY r.mint ORDER BY trades DESC LIMIT 10`,
    )
    .all(),
);
