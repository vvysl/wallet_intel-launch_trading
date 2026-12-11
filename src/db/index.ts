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
db.exec("PRAGMA synchronous = NORMAL"); // безопасно в WAL, заметно быстрее на потоке записи
db.exec("PRAGMA cache_size = -131072"); // 128 МБ кэша: на большой базе расчёты в разы меньше читают с диска
db.exec("PRAGMA temp_store = MEMORY");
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

addColumn("tokens", "finalized", "INTEGER NOT NULL DEFAULT 0"); // 0 живой, 1 в архиве, 2 сделки удалены
addColumn("tokens", "mayhem", "INTEGER NOT NULL DEFAULT 0"); // 1 — кривая меняется не только сделками
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_tokens_creator   ON tokens(creator, created_at);
  CREATE INDEX IF NOT EXISTS idx_tokens_finalized ON tokens(finalized, created_at);
`);

// Режим mayhem: программа pump.fun двигает резервы кривой и без сделок, поэтому такие токены
// считаются отдельно. У обычного токена v_sol * v_tokens постоянно (30 SOL * 1.073 млрд),
// а SOL в кривой не меньше 30; любое отклонение хотя бы в одной сделке — это mayhem.
const MAYHEM_TRADE = `
  r.v_sol IS NOT NULL AND r.v_tokens IS NOT NULL
  AND (r.v_sol < 29.9 OR ABS(r.v_sol * r.v_tokens / 32.19e9 - 1) > 0.001)`;

// Помечаем ещё не заархивированные токены (архивные помечены раньше).
export function markMayhem() {
  db.exec(`
    UPDATE tokens SET mayhem = 1
    WHERE finalized = 0 AND mayhem = 0
      AND EXISTS (SELECT 1 FROM trades r WHERE r.mint = tokens.mint AND ${MAYHEM_TRADE})
  `);
}

// Разовые переносы данных (дорогие на большой базе, поэтому по номеру версии).
const version = () => (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
if (version() < 1) {
  db.exec("BEGIN IMMEDIATE");
  if (version() < 1) {
    db.exec(`
      -- нужные поля из старого JSON в колонки, JSON сделок выбрасываем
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

      -- индекс больше не нужен: расчёты идут по токенам
      DROP INDEX IF EXISTS idx_trades_wallet;
      -- кошельки с 1–2 токенами больше не храним в оценках
      DELETE FROM wallet_scores WHERE tokens < 3;
      -- уже заархивированные позиции переносим в накопленные суммы
      UPDATE tokens SET finalized = 2 WHERE mint IN (SELECT mint FROM archived_positions);
      INSERT OR IGNORE INTO wallet_totals
        SELECT wallet, COUNT(*), SUM(pnl_sol > 0), SUM(pnl_sol), SUM(buy_sol),
          TOTAL(CASE WHEN wallet IS NOT creator THEN MAX(entry_delay_s, 0) END),
          COUNT(CASE WHEN wallet IS NOT creator THEN entry_delay_s END),
          TOTAL(wallet IS NOT creator AND buy_rank <= 10)
        FROM archived_positions GROUP BY wallet;
      PRAGMA user_version = 1;
    `);
  }
  db.exec("COMMIT");
}
if (version() < 2) {
  db.exec("BEGIN IMMEDIATE");
  if (version() < 2) {
    // Оценки кошельков были посчитаны вместе с mayhem-токенами — собираем их заново.
    // Следующий пересчёт заново пройдёт все токены, чьи сделки ещё в базе.
    db.exec(`
      UPDATE tokens SET mayhem = 1 WHERE mint IN (SELECT DISTINCT r.mint FROM trades r WHERE ${MAYHEM_TRADE});
      DELETE FROM wallet_scores;
      DELETE FROM wallet_totals;
      DELETE FROM archived_positions WHERE mint IN (SELECT mint FROM tokens WHERE finalized = 1);
      UPDATE tokens SET finalized = 0 WHERE finalized = 1;
      INSERT INTO wallet_totals
        SELECT wallet, COUNT(*), SUM(pnl_sol > 0), SUM(pnl_sol), SUM(buy_sol),
          TOTAL(CASE WHEN wallet IS NOT creator THEN MAX(entry_delay_s, 0) END),
          COUNT(CASE WHEN wallet IS NOT creator THEN entry_delay_s END),
          TOTAL(wallet IS NOT creator AND buy_rank <= 10)
        FROM archived_positions
        WHERE mint NOT IN (SELECT mint FROM tokens WHERE mayhem = 1)
        GROUP BY wallet;
      PRAGMA user_version = 2;
    `);
  }
  db.exec("COMMIT");
}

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
