import { db } from "./db/index.js";

const one = (sql: string) => db.prepare(sql).get() as Record<string, number>;
console.log("tokens:", one("SELECT COUNT(*) AS n FROM tokens").n);
console.log("trades:", one("SELECT COUNT(*) AS n FROM trades").n);
console.log("wallets:", one("SELECT COUNT(DISTINCT wallet) AS n FROM trades").n);
console.log("\nТоп токенов по числу сделок:");
console.table(
  db
    .prepare(
      `SELECT t.symbol, t.mint, COUNT(*) AS trades
       FROM trades r JOIN tokens t USING (mint)
       GROUP BY r.mint ORDER BY trades DESC LIMIT 10`,
    )
    .all(),
);
