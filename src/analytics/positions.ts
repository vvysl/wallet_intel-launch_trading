// Позиции кошельков по токенам.
//
// Все запросы работают только по токенам из временной таблицы temp.scope — так расчёт
// не зависит от общего размера базы (миллионы сделок).
//
// fills  — покупки/продажи + стартовая покупка дева из события create PumpPortal
//          (если её не записали сделкой из блокчейна — тогда не дублируем).
// prices — последняя известная цена токена в SOL за 1 токен (vSol / vTokens кривой).
// scored_positions — итог по паре (кошелёк, токен).

export const PUMP_SUPPLY = 1_000_000_000;

export const POSITIONS_CTE = `
scope_trades AS (
  SELECT * FROM trades WHERE mint IN (SELECT mint FROM temp.scope)
),
scope_tokens AS (
  SELECT * FROM tokens WHERE mint IN (SELECT mint FROM temp.scope)
),
fills AS (
  SELECT wallet, mint, side, sol_amount, token_amount, ts FROM scope_trades
  UNION ALL
  SELECT t.creator, t.mint, 'buy', t.initial_buy_sol, t.initial_buy_tokens, t.created_at
  FROM scope_tokens t
  WHERE t.creator IS NOT NULL AND t.initial_buy_tokens > 0
    AND NOT EXISTS (
      SELECT 1 FROM trades r
      WHERE r.signature = t.signature
         OR (r.signature > t.signature || ':' AND r.signature < t.signature || ';')
    )
),
prices AS (
  -- SQLite берёт price из той строки, где ts максимален
  SELECT mint, price, MAX(ts) AS ts FROM (
    SELECT mint, ts, v_sol * 1.0 / NULLIF(v_tokens, 0) AS price FROM scope_trades
    UNION ALL
    SELECT mint, created_at, v_sol * 1.0 / NULLIF(v_tokens, 0) FROM scope_tokens
  )
  WHERE price IS NOT NULL
  GROUP BY mint
),
positions AS (
  SELECT f.wallet, f.mint,
    SUM(CASE WHEN f.side = 'buy'  THEN f.sol_amount ELSE 0 END) AS buy_sol,
    SUM(CASE WHEN f.side = 'sell' THEN f.sol_amount ELSE 0 END) AS sell_sol,
    SUM(CASE WHEN f.side = 'buy'  THEN f.token_amount ELSE 0 END) AS bought_tokens,
    SUM(CASE WHEN f.side = 'buy'  THEN f.token_amount ELSE -f.token_amount END) AS net_tokens,
    MIN(CASE WHEN f.side = 'buy'  THEN f.ts END) AS first_buy
  FROM fills f
  GROUP BY f.wallet, f.mint
  HAVING buy_sol > 0
),
scored_positions AS (
  SELECT p.*, t.created_at, t.creator,
    p.sell_sol + MAX(p.net_tokens, 0) * COALESCE(pr.price, 0) - p.buy_sol AS pnl_sol,
    (p.first_buy - t.created_at) / 1000.0 AS entry_delay_s,
    ROW_NUMBER() OVER (PARTITION BY p.mint ORDER BY p.first_buy) AS buy_rank
  FROM positions p
  JOIN scope_tokens t ON t.mint = p.mint
  LEFT JOIN prices pr ON pr.mint = p.mint
)`;
