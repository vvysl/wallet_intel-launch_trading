import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "../config.js";

mkdirSync(dirname(config.dbPath), { recursive: true });

export const db = new DatabaseSync(config.dbPath);
db.exec("PRAGMA journal_mode = WAL");
// наблюдатель и пересчёт оценок могут писать одновременно
db.exec("PRAGMA busy_timeout = 5000");
db.exec(
  readFileSync(
    fileURLToPath(new URL("./schema.sql", import.meta.url)),
    "utf8",
  ),
);

// Миграции для уже созданных баз (CREATE TABLE IF NOT EXISTS не добавляет колонки)
function addColumn(table: string, column: string, type: string) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}
addColumn("wallet_scores", "coverage", "REAL");
addColumn("tokens", "initial_buy_tokens", "REAL");
addColumn("tokens", "v_sol", "REAL");
addColumn("tokens", "v_tokens", "REAL");
addColumn("trades", "v_sol", "REAL");
addColumn("trades", "v_tokens", "REAL");

// Переносим нужные поля из старого JSON в колонки и выбрасываем JSON сделок.
// После первого раза запросы ничего не находят и почти ничего не стоят.
db.exec(`
  UPDATE tokens SET
    initial_buy_tokens = json_extract(raw, '$.initialBuy'),
    v_sol    = json_extract(raw, '$.vSolInBondingCurve'),
    v_tokens = json_extract(raw, '$.vTokensInBondingCurve')
  WHERE raw IS NOT NULL AND initial_buy_tokens IS NULL AND v_sol IS NULL;

  UPDATE trades SET
    v_sol    = json_extract(raw, '$.vSolInBondingCurve'),
    v_tokens = json_extract(raw, '$.vTokensInBondingCurve'),
    raw = NULL
  WHERE raw IS NOT NULL;
`);

export const insertToken = db.prepare(`
  INSERT OR IGNORE INTO tokens
    (mint, name, symbol, uri, creator, pool, created_at, signature,
     initial_buy_sol, initial_buy_tokens, market_cap_sol, v_sol, v_tokens, raw)
  VALUES
    (@mint, @name, @symbol, @uri, @creator, @pool, @created_at, @signature,
     @initial_buy_sol, @initial_buy_tokens, @market_cap_sol, @v_sol, @v_tokens, @raw)
`);

export const insertTrade = db.prepare(`
  INSERT OR IGNORE INTO trades
    (signature, mint, wallet, side, sol_amount, token_amount, market_cap_sol, v_sol, v_tokens, ts)
  VALUES
    (@signature, @mint, @wallet, @side, @sol_amount, @token_amount, @market_cap_sol, @v_sol, @v_tokens, @ts)
`);
