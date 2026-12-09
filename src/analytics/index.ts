import { recomputeWalletScores } from "./wallets.js";
import { recomputeTokenRisk } from "./tokens.js";

// Порядок важен: риск токена использует метки кошельков (smart_buyers).
export function recomputeAll() {
  const t0 = Date.now();
  const wallets = recomputeWalletScores();
  const tokens = recomputeTokenRisk();
  return { wallets, tokens, ms: Date.now() - t0 };
}
