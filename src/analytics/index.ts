import { db } from "../db/index.js";
import { setScope } from "../db/tx.js";
import { finalizeTokens } from "./finalize.js";
import { recomputeWalletScores } from "./wallets.js";
import { recomputeTokenRisk } from "./tokens.js";

export function recomputeAll(now = Date.now()) {
  const t0 = Date.now();
  const finalized = finalizeTokens(now);
  const live = (db.prepare("SELECT mint FROM tokens WHERE finalized = 0").all() as { mint: string }[]).map((r) => r.mint);
  setScope(live);
  // Порядок важен: риск токена использует метки кошельков (smart_buyers).
  const wallets = recomputeWalletScores();
  const tokens = recomputeTokenRisk();
  return { finalized, wallets, tokens, ms: Date.now() - t0 };
}
