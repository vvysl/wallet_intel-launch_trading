// Флаги риска по состоянию токена на конкретный момент (для симуляций без заглядывания в будущее).
import { PUMP_SUPPLY } from "./positions.js";
import { evaluateToken } from "./tokens.js";

export type LiveToken = {
  creator: string;
  devPrevTokens: number;     // сколько токенов дев создал раньше
  devInitialTokens: number;  // стартовая покупка дева из PumpPortal, если её нет в сделках
  sniperTokens: number;      // куплено не-девом в первые секунды
  positions: Map<string, { buy: number; bought: number; held: number }>; // в порядке первой сделки
};

export function riskFlags(mint: string, t: LiveToken): string[] {
  const dev = t.positions.get(t.creator);
  const devBought = Math.max(dev?.bought ?? 0, t.devInitialTokens);
  // продано — только по сделкам: стартовой покупки из PumpPortal среди них может не быть
  const devSold = dev ? Math.max(dev.bought - dev.held, 0) : 0;
  let first10 = 0, seen = 0;
  for (const [wallet, p] of t.positions) {
    if (wallet === t.creator || p.buy <= 0) continue;
    first10 += p.bought;
    if (++seen === 10) break;
  }
  return evaluateToken({
    mint,
    dev_buy_pct: (devBought * 100) / PUMP_SUPPLY,
    dev_sold_pct: devBought > 0 ? (devSold * 100) / devBought : 0,
    dev_prev_tokens: t.devPrevTokens,
    sniper_pct: (t.sniperTokens * 100) / PUMP_SUPPLY,
    top10_pct: (first10 * 100) / PUMP_SUPPLY,
    smart_buyers: 0,
    buyers: seen,
  }).flags;
}
