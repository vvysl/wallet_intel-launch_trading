import { createHash } from "node:crypto";
import bs58 from "bs58";

// Разбор событий программы pump.fun из логов транзакции.
// CreateEvent: name string, symbol string, uri string (u32 длина + utf8), затем
//   mint[32] bonding_curve[32] user[32] ...
// TradeEvent (Anchor): 8 байт дискриминатор, затем
//   mint[32] sol_amount u64 token_amount u64 is_buy u8 user[32] timestamp i64
//   virtual_sol_reserves u64 virtual_token_reserves u64 ...
// Проверено на живом потоке 2026-12-09. Если pump.fun поменяет формат — смотреть сюда.

export const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const disc = (name: string) => createHash("sha256").update(`event:${name}`).digest().subarray(0, 8);
const TRADE_DISC = disc("TradeEvent");
const CREATE_DISC = disc("CreateEvent");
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

export type ChainCreate = {
  mint: string;
  creator: string;
  name: string;
  symbol: string;
  uri: string;
};

function readString(b: Buffer, o: number): [string, number] {
  const n = b.readUInt32LE(o);
  if (n > 1000 || o + 4 + n > b.length) throw new Error("bad string");
  return [b.subarray(o + 4, o + 4 + n).toString("utf8"), o + 4 + n];
}

export function parseCreates(logs: string[]): ChainCreate[] {
  const out: ChainCreate[] = [];
  for (const line of logs) {
    if (!line.startsWith(PREFIX)) continue;
    const b = Buffer.from(line.slice(PREFIX.length), "base64");
    if (b.length < 8 || !b.subarray(0, 8).equals(CREATE_DISC)) continue;
    try {
      let o = 8;
      let name: string, symbol: string, uri: string;
      [name, o] = readString(b, o);
      [symbol, o] = readString(b, o);
      [uri, o] = readString(b, o);
      if (o + 96 > b.length) continue;
      out.push({
        name,
        symbol,
        uri,
        mint: bs58.encode(b.subarray(o, o + 32)),
        creator: bs58.encode(b.subarray(o + 64, o + 96)),
      });
    } catch {
      // формат изменился — пропускаем, токен может прийти из PumpPortal
    }
  }
  return out;
}
