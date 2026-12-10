CREATE TABLE IF NOT EXISTS tokens (
  mint            TEXT PRIMARY KEY,
  name            TEXT,
  symbol          TEXT,
  uri             TEXT,
  creator         TEXT,
  pool            TEXT,
  created_at      INTEGER NOT NULL,   -- unix ms (время получения события)
  signature       TEXT,
  initial_buy_sol REAL,
  initial_buy_tokens REAL,            -- сколько токенов купил дев при запуске
  market_cap_sol  REAL,
  v_sol           REAL,               -- виртуальные резервы кривой → цена = v_sol / v_tokens
  v_tokens        REAL,
  raw             TEXT                -- исходный JSON (токенов мало, храним для отладки)
);

CREATE TABLE IF NOT EXISTS trades (
  signature     TEXT PRIMARY KEY,
  mint          TEXT NOT NULL,
  wallet        TEXT NOT NULL,
  side          TEXT NOT NULL,        -- buy | sell
  sol_amount    REAL,
  token_amount  REAL,
  market_cap_sol REAL,
  v_sol         REAL,                 -- резервы кривой после сделки (для цены)
  v_tokens      REAL,
  ts            INTEGER NOT NULL,     -- unix ms
  raw           TEXT                  -- устарело: больше не пишется (экономия места)
);
CREATE INDEX IF NOT EXISTS idx_trades_mint   ON trades(mint, ts);
CREATE INDEX IF NOT EXISTS idx_trades_ts     ON trades(ts);          -- для симулятора

-- ===== Фаза 2: оценки (пересчитываются целиком, это производные данные) =====
CREATE TABLE IF NOT EXISTS wallet_scores (
  wallet            TEXT PRIMARY KEY,
  tokens            INTEGER NOT NULL,  -- в скольких токенах торговал
  wins              INTEGER NOT NULL,  -- токенов с PnL > 0
  win_rate          REAL,
  pnl_sol           REAL,              -- реализованный + нереализованный по последней цене
  invested_sol      REAL,
  avg_entry_delay_s REAL,              -- среднее время от создания токена до первой покупки
  early_entries     INTEGER,           -- сколько раз был среди первых 10 покупателей
  created_tokens    INTEGER,           -- сколько токенов создал сам
  coverage          REAL,              -- доля всех увиденных токенов, где торговал
  label             TEXT,              -- smart | bot | sniper | creator | trader | new
  score             REAL,              -- 0..1, NULL если мало данных
  updated_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wallet_scores_score ON wallet_scores(score DESC);

CREATE TABLE IF NOT EXISTS token_risk (
  mint               TEXT PRIMARY KEY,
  dev_buy_pct        REAL,   -- % саплая, купленный создателем при запуске
  dev_sold_pct       REAL,   -- % от купленного девом, который он уже продал
  dev_prev_tokens    INTEGER,-- сколько других токенов создал этот же кошелёк
  sniper_pct         REAL,   -- % саплая, купленный в первые 5 секунд (без дева)
  top10_pct          REAL,   -- % саплая у первых 10 покупателей (без дева)
  smart_buyers       INTEGER,-- сколько кошельков с меткой smart купили
  buyers             INTEGER,
  flags              TEXT,   -- через запятую
  risk_score         REAL,   -- 0 (чисто) .. 1 (опасно)
  updated_at         INTEGER NOT NULL
);

-- ===== Архив: итоги позиций по завершённым токенам =====
-- Переживает удаление сделок по сроку хранения.
CREATE TABLE IF NOT EXISTS archived_positions (
  wallet        TEXT NOT NULL,
  mint          TEXT NOT NULL,
  buy_sol       REAL,
  sell_sol      REAL,
  bought_tokens REAL,
  net_tokens    REAL,
  first_buy     INTEGER,
  created_at    INTEGER,
  creator       TEXT,
  pnl_sol       REAL,
  entry_delay_s REAL,
  buy_rank      INTEGER,
  PRIMARY KEY (wallet, mint)
);

-- Накопленные суммы по кошельку из завершённых токенов (чтобы не пересчитывать всю историю).
CREATE TABLE IF NOT EXISTS wallet_totals (
  wallet        TEXT PRIMARY KEY,
  tokens        INTEGER NOT NULL,
  wins          INTEGER NOT NULL,
  pnl_sol       REAL NOT NULL,
  invested_sol  REAL NOT NULL,
  delay_sum     REAL NOT NULL,   -- сумма задержек входа (без своих токенов)
  delay_n       INTEGER NOT NULL,
  early_entries INTEGER NOT NULL
);
