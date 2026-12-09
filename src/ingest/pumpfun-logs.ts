import { createHash } from "node:crypto";
import bs58 from "bs58";

// Разбор событий программы pump.fun из логов транзакции.
// TradeEvent (Anchor): 8 байт дискриминатор, затем
//   mint[32] sol_amount u64 token_amount u64 is_buy u8 user[32] timestamp i64
//   virtual_sol_reserves u64 virtual_token_reserves u64 ...
// Проверено на живом потоке 2026-12-09. Если pump.fun поменяет формат — смотреть сюда.

export const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const TRADE_DISC = createHash("sha256").update("event:TradeEvent").digest().subarray(0, 8);
const PREFIX = "Program data: ";
const SOL = 1e9;
const TOKEN = 1e6;

export type ChainTrade = {
  mint: string;
  wallet: string;
  side: "buy" | "sell";
  solAmount: number;
  tokenAmount: number;
  vSol: number;
  vTokens: number;
  blockTime: number; // секунды
};

export function parseTrades(logs: string[]): ChainTrade[] {
  const out: ChainTrade[] = [];
  for (const line of logs) {
    if (!line.startsWith(PREFIX)) continue;
    const b = Buffer.from(line.slice(PREFIX.length), "base64");
    if (b.length < 113 || !b.subarray(0, 8).equals(TRADE_DISC)) continue;
    const vSol = Number(b.readBigUInt64LE(97)) / SOL;
    // события с нулевыми резервами SOL — не наши пары, пропускаем
    if (vSol === 0) continue;
    out.push({
      mint: bs58.encode(b.subarray(8, 40)),
      solAmount: Number(b.readBigUInt64LE(40)) / SOL,
      tokenAmount: Number(b.readBigUInt64LE(48)) / TOKEN,
      side: b[56] === 1 ? "buy" : "sell",
      wallet: bs58.encode(b.subarray(57, 89)),
      blockTime: Number(b.readBigInt64LE(89)),
      vSol,
      vTokens: Number(b.readBigUInt64LE(105)) / TOKEN,
    });
  }
  return out;
}
