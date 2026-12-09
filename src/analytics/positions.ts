// Общие SQL-фрагменты: позиции кошельков по токенам.
//
// fills  — все покупки/продажи + стартовая покупка дева из события create PumpPortal
//          (если её не записали сделкой из блокчейна — тогда не дублируем).
// prices — последняя известная цена токена в SOL за 1 токен (vSol / vTokens кривой).
//          После миграции с кривой этих полей нет → цена NULL → нереализованный PnL = 0.
// positions — итог по паре (кошелёк, токен).
// all_positions — живые позиции + архив (позиции токенов, чьи сделки удалены по сроку).

export const PUMP_SUPPLY = 1_000_000_000;

export const POSITIONS_CTE = `
fills AS (
  SELECT wallet, mint, side, sol_amount, token_amount, ts FROM trades
  UNION ALL
  SELECT t.creator, t.mint, 'buy', t.initial_buy_sol, t.initial_buy_tokens, t.created_at
  FROM tokens t
  WHERE t.creator IS NOT NULL AND t.initial_buy_tokens > 0
    -- не считать дважды, если эта же покупка уже записана сделкой из блокчейна
    AND NOT EXISTS (
      SELECT 1 FROM trades r
      WHERE r.signature = t.signature
         OR (r.signature > t.signature || ':' AND r.signature < t.signature || ';')
    )
),
price_points AS (
  SELECT mint, ts, v_sol * 1.0 / NULLIF(v_tokens, 0) AS price
  FROM (SELECT mint, ts, v_sol, v_tokens FROM trades
        UNION ALL SELECT mint, created_at, v_sol, v_tokens FROM tokens)
),
prices AS (
  SELECT mint, price FROM (
    SELECT mint, price, ROW_NUMBER() OVER (PARTITION BY mint ORDER BY ts DESC) AS rn
    FROM price_points WHERE price IS NOT NULL
  ) WHERE rn = 1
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
  JOIN tokens t USING (mint)
  LEFT JOIN prices pr USING (mint)
),
all_positions AS (
  SELECT wallet, mint, buy_sol, sell_sol, bought_tokens, net_tokens, first_buy,
         created_at, creator, pnl_sol, entry_delay_s, buy_rank
  FROM scored_positions
  UNION ALL
  SELECT wallet, mint, buy_sol, sell_sol, bought_tokens, net_tokens, first_buy,
         created_at, creator, pnl_sol, entry_delay_s, buy_rank
  FROM archived_positions
)`;
