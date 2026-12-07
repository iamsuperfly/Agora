// Solana wiring for the prediction market program (devnet only).
// Constants are verified against official docs; see SPEC.md in the repo root.
// - devnet USDC mint: Circle, 4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU, 6 decimals
// - Pyth Core receiver: rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ
// - SOL/USD feed id: ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d
// - SOL/USD sponsored push-feed account (devnet):
//   7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE
// - ETH/USD feed id: ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace
// - ETH/USD sponsored push-feed account (devnet), shard 1, derived
//   with Pyth's own SDK rule and verified live on devnet 5 Dec 2026:
//   4Ruku1Seg5iaUQT9pQmbfR9RB1r4iYWmiZhrh9A2idwo
//   Shard 0, 42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC, stalled
//   5 Dec 2026, last publish 17:20:32 WAT, about 4h45m stale, so
//   ETH markets could not settle on it. Shard 1 holds the same
//   ETH feed id, Fully verified, publishing live, but slowly and
//   irregularly, gaps over 300 seconds seen live. The push
//   accounts are only the live price for betting and cash out
//   now, settlement uses the pull route since 6 Dec 2026, so
//   the slow ETH push feed no longer strands settlements.
// - BTC/USD feed id: e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43
// - BTC/USD sponsored push-feed account (devnet), shard 0, derived
//   with Pyth's own SDK rule and verified live on devnet 5 Dec 2026,
//   Step 0, see RUN_LOG.md: 4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo
import {
  Connection,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  TransactionInstruction,
} from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddress,
} from '@solana/spl-token';

function isRealHost(): boolean {
  if (typeof window === 'undefined') return false;
  const host = window.location.hostname;
  return host !== 'localhost' && host !== '127.0.0.1' && host !== '';
}

// RPC URL for the browser. On a real host the browser talks to the
// same-site proxy /api/rpc, which adds the Helius key server side,
// so the key never lands in the browser bundle and never sits in
// this repo. On localhost there is no Vercel function to call, so
// the browser goes straight to the public devnet RPC.
export const RPC_URL =
  isRealHost() && typeof window !== 'undefined'
    ? `${window.location.origin}/api/rpc`
    : 'https://api.devnet.solana.com';
export const RPC_URL_FALLBACK = 'https://api.devnet.solana.com';
// RPC fallback chain. The proxy is first, free plan, 1,000,000
// credits a month, project Spearpuzzle, created 4 Dec 2026 for
// Agora. The proxy reads the Vercel env var HELIUS_API_KEY server
// side only, with no build-time prefix. The old route that exposed
// the key through a build-time var was removed 4 Dec 2026 for that
// reason: a build-time var is baked into the browser bundle. The public devnet RPC is the fallback. It rate limits
// and fails in browsers, which is why the MARKET panel used to sit on
// Loading forever. Helius is a dedicated endpoint, so it should not.
export const RPC_ENDPOINTS =
  RPC_URL === RPC_URL_FALLBACK
    ? [RPC_URL_FALLBACK]
    : [RPC_URL, RPC_URL_FALLBACK];
export const PROGRAM_ID = new PublicKey(
  '8zZ8mgcMB2dQt4dJPBxRNEoFxk9pCByC4vvjaDhQM1A2',
);
export const USDC_MINT_DEVNET = new PublicKey(
  '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
);
export const PYTH_RECEIVER_PROGRAM_ID = new PublicKey(
  'rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ',
);
export const SOL_USD_PUSH_FEED_ACCOUNT = new PublicKey(
  '7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE',
);
export const SOL_USD_FEED_ID_HEX =
  'ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d';
export const ETH_USD_PUSH_FEED_ACCOUNT = new PublicKey(
  '4Ruku1Seg5iaUQT9pQmbfR9RB1r4iYWmiZhrh9A2idwo',
);
export const ETH_USD_FEED_ID_HEX =
  'ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace';
export const BTC_USD_PUSH_FEED_ACCOUNT = new PublicKey(
  '4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo',
);
export const BTC_USD_FEED_ID_HEX =
  'e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43';

/** Push feed account for an asset, 'SOL', 'ETH' or 'BTC'. */
export function pushFeedAccountForAsset(asset: string): PublicKey {
  if (asset === 'BTC') return BTC_USD_PUSH_FEED_ACCOUNT;
  return asset === 'ETH' ? ETH_USD_PUSH_FEED_ACCOUNT : SOL_USD_PUSH_FEED_ACCOUNT;
}

/** Feed id hex for an asset, 'SOL', 'ETH' or 'BTC'. */
export function feedIdHexForAsset(asset: string): string {
  if (asset === 'BTC') return BTC_USD_FEED_ID_HEX;
  return asset === 'ETH' ? ETH_USD_FEED_ID_HEX : SOL_USD_FEED_ID_HEX;
}

/** Asset for a market feed id hex. Unknown ids are SOL, the old
 * behaviour, so markets created before ETH keep working. */
export function assetForFeedIdHex(feedIdHex: string): 'SOL' | 'ETH' | 'BTC' {
  const hex = feedIdHex.toLowerCase();
  if (hex === BTC_USD_FEED_ID_HEX) return 'BTC';
  return hex === ETH_USD_FEED_ID_HEX ? 'ETH' : 'SOL';
}

/** Asset for a market id. ETH series use bases 11000000 to
 * 18000000, BTC series use bases 21000000 to 28000000, SOL
 * series use 1000000 to 8000000, same rule as the program,
 * feed_id_for_market_id in state.rs. */
export function assetForMarketId(marketId: number): 'SOL' | 'ETH' | 'BTC' {
  if (marketId >= 21_000_000 && marketId <= 28_999_999) return 'BTC';
  return marketId >= 11_000_000 && marketId <= 18_999_999 ? 'ETH' : 'SOL';
}

// Duration series for one asset, as (base market id, duration
// seconds), house series only, same as series_for_market_id in
// program/src/state.rs. The keeper creates markets with
// id = base + floor(now / duration), so the sibling of a market
// at clock time is base + floor(now / duration) for each other
// duration of the same asset.
export const ASSET_SERIES: Record<string, { baseId: number; seconds: number }[]> = {
  SOL: [
    { baseId: 5000000, seconds: 1800 },
    { baseId: 6000000, seconds: 3600 },
    { baseId: 7000000, seconds: 14400 },
    { baseId: 8000000, seconds: 86400 },
  ],
  ETH: [
    { baseId: 15000000, seconds: 1800 },
    { baseId: 16000000, seconds: 3600 },
    { baseId: 17000000, seconds: 14400 },
    { baseId: 18000000, seconds: 86400 },
  ],
  BTC: [
    { baseId: 25000000, seconds: 1800 },
    { baseId: 26000000, seconds: 3600 },
    { baseId: 27000000, seconds: 14400 },
    { baseId: 28000000, seconds: 86400 },
  ],
};

/** The market ids of the other three durations of the same
 * asset, in duration order 30m, 1h, 4h, 1d, for the epoch the
 * clock is in. Empty for a market id outside the house series,
 * which has no siblings. Same rule as sibling_market_ids in
 * program/src/state.rs. */
export function siblingMarketIds(marketId: number, nowSecs: number): number[] {
  const asset = assetForMarketId(marketId);
  const series = ASSET_SERIES[asset];
  if (!series) return [];
  const base = Math.floor(marketId / 1000000) * 1000000;
  if (!series.some((s) => s.baseId === base)) return [];
  return series
    .filter((s) => s.baseId !== base)
    .map((s) => s.baseId + Math.floor(nowSecs / s.seconds));
}

/** The sibling market PDAs for one market, in the order
 * siblingMarketIds returns them. The PDAs are derived under
 * the market creator, so a sibling that does not exist yet
 * still has an address, and the program requires it to be
 * passed, counting it as zero liability. */
export function siblingMarketPdas(
  creator: PublicKey,
  marketId: number,
  nowSecs: number,
): PublicKey[] {
  return siblingMarketIds(marketId, nowSecs).map(
    (id) => marketPda(creator, BigInt(id))[0],
  );
}

/** Sibling market PDAs for a multi bet slip, fix 3, 5 Dec
 * 2026: for each leg, the sibling ids of its asset that are
 * not themselves a leg market, as PDAs under that leg
 * market's creator, in leg order then duration order,
 * deduped. Same order as multi_expected_siblings in
 * program/src/instructions.rs, so the program and the
 * frontend pass the same accounts. */
export function siblingMarketPdasForLegs(
  legs: { marketId: number; creator: PublicKey }[],
  nowSecs: number,
): PublicKey[] {
  const legIds = new Set(legs.map((l) => l.marketId));
  const out: PublicKey[] = [];
  const seen = new Set<string>();
  for (const leg of legs) {
    for (const id of siblingMarketIds(leg.marketId, nowSecs)) {
      if (legIds.has(id)) continue;
      const [pda] = marketPda(leg.creator, BigInt(id));
      const key = pda.toBase58();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(pda);
    }
  }
  return out;
}

export const SIDE_YES = 1;
export const SIDE_NO = 2;
// Every market is house odds, mode 1. The mode byte stays in the
// instruction data and on the account, but no code reads it or
// branches on it any more.
export const MODE_HOUSE = 1;
export const MARKET_LEN = 343;
export const POSITION_LEN = 94;
export const SETTLEMENT_WINDOW_SECS = 600;
export const GRACE_PERIOD_SECS = 7 * 24 * 60 * 60;

// House odds limits, revised 4 Dec 2026, 23:13 WAT, at Superfly's
// say so: the ONLY safety is a 100 USDC payout cap per bet and
// per slip, no matter the stake and the odds, like Sporty. There
// is no per market net liability cap and no per market total
// stakes cap any more. A 5 USDC bet at 50.00x pays 250 USDC gross,
// so it pays 100 USDC capped, not 250.
export const HOUSE_MAX_BET_USDC = 5;
export const HOUSE_MAX_BET_LAST_MIN_USDC = 1;
export const HOUSE_LAST_MIN_SECS = 60;
export const HOUSE_MAX_PAYOUT_USDC = 100;

export const FIRST_MARKET_QUESTION = 'Will SOL close above $70 by Friday?';
export const FIRST_MARKET_THRESHOLD_MICRO_USD = 70_000_000; // $70.00

export function connection(url: string = RPC_URL): Connection {
  return new Connection(url, 'confirmed');
}

// A wallet's USDC balance on devnet, in USDC, for the profile
// card. It reads the wallet's USDC token account only, never the
// chain for bet stats: the stats come from Supabase, this is just
// the balance. Returns null when the wallet has no USDC account
// yet, or the read fails, so the profile shows a dash instead of
// a wrong zero, and a failed balance never blocks the stats.
export async function fetchWalletUsdcBalance(
  conn: Connection,
  wallet: PublicKey,
): Promise<number | null> {
  try {
    const ata = await getAssociatedTokenAddress(USDC_MINT_DEVNET, wallet);
    const res = await conn.getTokenAccountBalance(ata);
    const amount = Number(res.value.amount) / 1000000;
    return Number.isFinite(amount) ? amount : null;
  } catch {
    // A missing token account means a true zero: the wallet
    // simply holds no USDC yet. Any other failure is unknown,
    // so return null and let the profile show it could not be
    // read, instead of a wrong zero.
    try {
      const ata = await getAssociatedTokenAddress(USDC_MINT_DEVNET, wallet);
      const info = await conn.getAccountInfo(ata);
      return info ? null : 0;
    } catch {
      return null;
    }
  }
}

function connectionFor(url: string): Connection {
  return new Connection(url, 'confirmed');
}

// Short lived cache of account reads, 15 seconds per address. The
// frontend used to re-read the market every second, which flooded the
// public RPC and got rate limited. The cache means a retry storm
// costs nothing, and a fresh read still lands within 15 seconds.
const accountCache = new Map<string, { data: Uint8Array; at: number }>();
const ACCOUNT_CACHE_MS = 15_000;

function cacheGet(address: PublicKey): { data: Uint8Array } | null {
  const hit = accountCache.get(address.toBase58());
  if (hit && Date.now() - hit.at < ACCOUNT_CACHE_MS) return { data: hit.data };
  return null;
}

function cacheSet(address: PublicKey, data: Uint8Array): void {
  accountCache.set(address.toBase58(), { data, at: Date.now() });
}

// Read an account over HTTPS with retries, never a websocket.
// Tries each RPC endpoint in turn, Helius first, public devnet RPC
// as fallback. A single failed getAccountInfo used to leave the
// frontend stuck on Loading forever, with no error shown. This
// retries each endpoint, waits 8 seconds per try, and only then
// gives up so the caller can show a plain error and retry on the
// next tick.
export async function fetchAccountInfoWithRetry(
  conn: Connection,
  address: PublicKey,
  attempts = 2,
): Promise<{ data: Uint8Array } | null> {
  const cached = cacheGet(address);
  if (cached) return cached;
  void conn;
  let lastError: unknown = null;
  for (const url of RPC_ENDPOINTS) {
    const endpointConn = connectionFor(url);
    for (let i = 0; i < attempts; i++) {
      try {
        const info = await Promise.race([
          endpointConn.getAccountInfo(address),
          new Promise<never>((_resolve, reject) =>
            setTimeout(() => reject(new Error('request timed out')), 8_000),
          ),
        ]);
        if (!info) return null;
        cacheSet(address, info.data);
        return { data: info.data };
      } catch (e) {
        lastError = e;
        if (i < attempts - 1) await new Promise((r) => setTimeout(r, 1500));
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error('account read failed');
}

// Confirm a transaction by polling over HTTPS, never a websocket.
// Websocket confirmation fails in this VM and can fail in browsers
// behind proxies, and the old code then reported a timeout even
// though the transaction had landed.
// A single failed status read must never report a landed transaction
// as failed. The Vercel proxy once rejected the plural method
// getSignatureStatuses with a 400, which made every bet and claim
// show "failed, try again" even though the transaction had landed.
// So a failed read is retried, first on the public RPC fallback,
// then on the primary endpoint again, and only the 60 second
// deadline can end the poll with an error.
export async function confirmTransactionHttps(
  conn: Connection,
  signature: string,
  timeoutSecs = 60,
): Promise<void> {
  const deadline = Date.now() + timeoutSecs * 1000;
  while (Date.now() < deadline) {
    let status: Awaited<ReturnType<Connection['getSignatureStatus']>> | null = null;
    try {
      status = await conn.getSignatureStatus(signature, { searchTransactionHistory: true });
    } catch {
      // Transient read failure, for example a proxy 400 for the
      // plural method. Try the other RPC endpoints before giving up
      // on this poll round, so a bad read never looks like a failed
      // transaction.
      for (const url of RPC_ENDPOINTS) {
        if (url === conn.rpcEndpoint) continue;
        try {
          status = await connectionFor(url).getSignatureStatus(signature, {
            searchTransactionHistory: true,
          });
          break;
        } catch {
          // Keep trying the next endpoint, or fall through to retry.
        }
      }
    }
    if (status !== null) {
      const result = status?.value;
      if (result?.confirmationStatus === 'confirmed' || result?.confirmationStatus === 'finalized') {
        if (result.err) throw new Error('transaction failed on chain');
        return;
      }
      if (result?.err) throw new Error('transaction failed on chain');
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error('confirmation timed out');
}

// Manual settling is gone, 6 Dec 2026. Settlement uses the
// pull route now: the keeper fetches the first Pyth update at
// or after close from Hermes and posts it, and the program
// only accepts that update. A browser cannot fetch Hermes,
// the key must stay server side, and a push feed price no
// longer settles a market, so there is no wait-for-a-fresh
// push price helper any more. The keeper settles every
// market within about a minute of close.

export function marketPda(creator: PublicKey, id: bigint): [PublicKey, number] {
  const idBytes = new Uint8Array(8);
  new DataView(idBytes.buffer).setBigUint64(0, id, true);
  return PublicKey.findProgramAddressSync(
    [Buffer.from('market'), creator.toBuffer(), idBytes],
    PROGRAM_ID,
  );
}

export function vaultPda(market: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('vault'), market.toBuffer()],
    PROGRAM_ID,
  );
}

export function positionPda(
  market: PublicKey,
  bettor: PublicKey,
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('position'), market.toBuffer(), bettor.toBuffer()],
    PROGRAM_ID,
  );
}

// HousePool PDA, seeds ["house"]. The pool is the devnet USDC token
// account at this address, owned by the house PDA. Stakes go in,
// winner payouts and refunds come out. The program signs for it
// with the ["house"] seeds.
export function housePoolPda(): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('house')],
    PROGRAM_ID,
  );
}

// Amount (u64, base units) held in an SPL token account, or null if
// the data is not a token account. Token account layout: mint 0..32,
// owner 32..64, amount 64..72.
export function decodeTokenAccountAmount(data: Uint8Array): bigint | null {
  if (data.length < 72) return null;
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(64, true);
}

export interface MarketState {
  address: PublicKey;
  creator: PublicKey;
  question: string;
  thresholdMicroUsd: bigint;
  /** Pyth feed id stored on the market, offset 208, 32 bytes.
   * This is the authority for which price settles the market:
   * SOL feed for SOL markets, ETH feed for ETH markets, BTC
   * feed for BTC markets. The asset is read from here, never
   * guessed from the market id. */
  feedIdHex: string;
  closeTs: bigint;
  settleDeadline: bigint;
  graceDeadline: bigint;
  totalYes: bigint;
  totalNo: bigint;
  status: number;
  winningSide: number;
  resolvedPriceMicroUsd: bigint;
  resolvedAt: bigint;
  // Gross payout owed if Yes wins at 317 (reserved[9..17]),
  // if No wins at 325 (reserved[17..25]).
  yesLiability: bigint;
  noLiability: bigint;
  /** Realised vol sigma, basis points x10000, stored at creation
   * in reserved[25..29], offset 333, u32 little endian. 0 means
   * unset, a market created before the realised vol fix, and the
   * frontend falls back to the hardcoded sigma for the asset,
   * the same fallback the program uses. */
  sigmaBps: number;
}

function readU64(d: DataView, off: number): bigint {
  return d.getBigUint64(off, true);
}
function readI64(d: DataView, off: number): bigint {
  return d.getBigInt64(off, true);
}
function readPubkey(bytes: Uint8Array, off: number): PublicKey {
  return new PublicKey(bytes.slice(off, off + 32));
}
function readString(bytes: Uint8Array, off: number, len: number): string {
  const slice = bytes.slice(off, off + len);
  const end = slice.indexOf(0);
  return new TextDecoder().decode(slice.slice(0, end === -1 ? len : end));
}

/** Decode a Market account (343 bytes, Borsh, fixed layout). */
export function decodeMarket(address: PublicKey, data: Uint8Array): MarketState {
  const d = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    address,
    creator: readPubkey(data, 8),
    question: readString(data, 40, 160),
    thresholdMicroUsd: readU64(d, 200),
    feedIdHex: Buffer.from(data.slice(208, 240)).toString('hex'),
    closeTs: readI64(d, 240),
    settleDeadline: readI64(d, 248),
    graceDeadline: readI64(d, 256),
    totalYes: readU64(d, 264),
    totalNo: readU64(d, 272),
    status: data[288],
    winningSide: data[289],
    resolvedPriceMicroUsd: readI64(d, 290),
    resolvedAt: readI64(d, 298),
    yesLiability: data.length >= 325 ? readU64(d, 317) : 0n,
    noLiability: data.length >= 333 ? readU64(d, 325) : 0n,
    sigmaBps: data.length >= 337 ? d.getUint32(333, true) : 0,
  };
}

export interface PositionState {
  market: PublicKey;
  bettor: PublicKey;
  side: number;
  claimed: boolean;
  amountYes: bigint;
  amountNo: bigint;
  // Locked odds x 1000, for example 2810 for 2.81x, at offset 90.
  // Present on all 94 byte positions, 0 otherwise.
  lockedOddsMilli: number;
}

export function decodePosition(data: Uint8Array): PositionState {
  const d = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    market: readPubkey(data, 8),
    bettor: readPubkey(data, 40),
    side: data[72],
    claimed: data[73] !== 0,
    amountYes: readU64(d, 74),
    amountNo: readU64(d, 82),
    lockedOddsMilli: data.length >= 94 ? d.getUint32(90, true) : 0,
  };
}

function borshString(s: string): Uint8Array {
  const bytes = new TextEncoder().encode(s);
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length, true);
  out.set(bytes, 4);
  return out;
}
function borshU64(v: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, v, true);
  return out;
}
function borshU32(v: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, v, true);
  return out;
}
function borshI64(v: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigInt64(0, v, true);
  return out;
}
function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
function instructionData(discriminant: number, ...parts: Uint8Array[]): Buffer {
  // Borsh 0.10 serializes an enum discriminant as 1 byte, not 4.
  // Sending 4 bytes misaligns every field after it, the program reads
  // a huge string length and panics with out of memory.
  const disc = new Uint8Array(1);
  disc[0] = discriminant;
  return Buffer.from(concat(disc, ...parts));
}

export function createMarketIx(
  creator: PublicKey,
  id: bigint,
  question: string,
  thresholdMicroUsd: bigint,
  closeTs: bigint,
  mode: number = MODE_HOUSE,
  sigmaBps: number = 0,
): TransactionInstruction {
  const [market] = marketPda(creator, id);
  const [vault] = vaultPda(market);
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: creator, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: USDC_MINT_DEVNET, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
    ],
    data: instructionData(
      0,
      borshU64(id),
      borshString(question),
      borshU64(thresholdMicroUsd),
      borshI64(closeTs),
      new Uint8Array([mode]),
      borshU32(sigmaBps),
    ),
  });
}

export async function placeBetIx(
  bettor: PublicKey,
  market: PublicKey,
  side: number,
  amountUsdcBaseUnits: bigint,
  feedAccount: PublicKey = SOL_USD_PUSH_FEED_ACCOUNT,
  // Sibling markets for the aggregate exposure cap, fix 3,
  // 5 Dec 2026, in the order siblingMarketIds returns them.
  // The program derives their PDAs and refuses the bet when
  // the aggregate liability on the bet side plus this bet's
  // capped payout would pass 150 USDC for the asset.
  siblingMarkets: PublicKey[] = [],
): Promise<TransactionInstruction> {
  const [position] = positionPda(market, bettor);
  const [vault] = vaultPda(market);
  const bettorAta = await getAssociatedTokenAddress(USDC_MINT_DEVNET, bettor);
  const keys = [
    { pubkey: bettor, isSigner: true, isWritable: true },
    { pubkey: market, isSigner: false, isWritable: true },
    { pubkey: position, isSigner: false, isWritable: true },
    { pubkey: bettorAta, isSigner: false, isWritable: true },
    { pubkey: vault, isSigner: false, isWritable: true },
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
  ];
  // Every bet needs the live price to lock the odds, and the pool
  // to take the stake, as two trailing accounts after rent.
  // The price account is the market's own asset price, SOL,
  // ETH or BTC, never a fixed SOL account. After the pool come
  // the sibling markets, so the program can read the aggregate
  // book for the asset.
  const [pool] = housePoolPda();
  keys.push(
    { pubkey: feedAccount, isSigner: false, isWritable: false },
    { pubkey: pool, isSigner: false, isWritable: true },
    ...siblingMarkets.map((m) => ({
      pubkey: m,
      isSigner: false,
      isWritable: false,
    })),
  );
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys,
    data: instructionData(1, new Uint8Array([side]), borshU64(amountUsdcBaseUnits)),
  });
}

export function resolveIx(
  resolver: PublicKey,
  market: PublicKey,
  feedAccount: PublicKey = SOL_USD_PUSH_FEED_ACCOUNT,
): TransactionInstruction {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: resolver, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      {
        pubkey: feedAccount,
        isSigner: false,
        isWritable: false,
      },
    ],
    data: instructionData(2),
  });
}

export function cancelStaleIx(
  caller: PublicKey,
  market: PublicKey,
): TransactionInstruction {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: caller, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
    ],
    data: instructionData(3),
  });
}

export async function claimIx(
  bettor: PublicKey,
  market: PublicKey,
): Promise<TransactionInstruction> {
  const [position] = positionPda(market, bettor);
  const [vault] = vaultPda(market);
  const bettorAta = await getAssociatedTokenAddress(USDC_MINT_DEVNET, bettor);
  const keys = [
    { pubkey: bettor, isSigner: true, isWritable: true },
    { pubkey: market, isSigner: false, isWritable: true },
    { pubkey: position, isSigner: false, isWritable: true },
    { pubkey: vault, isSigner: false, isWritable: true },
    { pubkey: bettorAta, isSigner: false, isWritable: true },
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
  ];
  // Winners are paid from the pool, not the market vault,
  // so the pool is a trailing account after the token program.
  const [pool] = housePoolPda();
  keys.push({ pubkey: pool, isSigner: false, isWritable: true });
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys,
    data: instructionData(4),
  });
}

// Cash out a position before the market closes. The house buys
// the bet back at a discount, marks the position claimed, and
// pays from the pool. No args, discriminant 5. The sibling
// markets, fix 3, 5 Dec 2026, come after the price account, so
// the program prices the cash out from the aggregate book.
export async function cashOutIx(
  bettor: PublicKey,
  market: PublicKey,
  feedAccount: PublicKey = SOL_USD_PUSH_FEED_ACCOUNT,
  siblingMarkets: PublicKey[] = [],
): Promise<TransactionInstruction> {
  const [position] = positionPda(market, bettor);
  const [pool] = housePoolPda();
  const bettorAta = await getAssociatedTokenAddress(USDC_MINT_DEVNET, bettor);
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: bettor, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: position, isSigner: false, isWritable: true },
      { pubkey: pool, isSigner: false, isWritable: true },
      { pubkey: bettorAta, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: feedAccount, isSigner: false, isWritable: false },
      ...siblingMarkets.map((m) => ({
        pubkey: m,
        isSigner: false,
        isWritable: false,
      })),
    ],
    data: instructionData(5),
  });
}

// Fund the payout pool once, creating the pool token account owned by
// the house PDA. No args, discriminant 6.
export function fundPoolIx(funder: PublicKey): TransactionInstruction {
  const [pool] = housePoolPda();
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: funder, isSigner: true, isWritable: true },
      { pubkey: pool, isSigner: false, isWritable: true },
      { pubkey: USDC_MINT_DEVNET, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
    ],
    data: instructionData(6),
  });
}

export const MULTI_BET_LEN = 290;
export const MULTI_MIN_LEGS = 2;
export const MULTI_MAX_LEGS = 6;
export const MULTI_MIN_STAKE_USDC = 1;
export const MULTI_MAX_STAKE_USDC = 50;
export const MULTI_MAX_PAYOUT_USDC = 100;

// Multi bet PDA, seeds ["multi", bettor, id_le]. The id is the
// slip id the bettor passes at placement, for example the time
// in milliseconds, so one wallet can hold many slips.
export function multiPda(
  bettor: PublicKey,
  id: bigint,
): [PublicKey, number] {
  const idBytes = new Uint8Array(8);
  new DataView(idBytes.buffer).setBigUint64(0, id, true);
  return PublicKey.findProgramAddressSync(
    [Buffer.from('multi'), bettor.toBuffer(), idBytes],
    PROGRAM_ID,
  );
}

export interface MultiLegState {
  market: PublicKey;
  side: number;
  lockedOddsMilli: number;
  result: number;
}

export interface MultiBetState {
  address: PublicKey;
  owner: PublicKey;
  stake: bigint;
  combinedOddsMilli: number;
  cappedPayout: bigint;
  legCount: number;
  status: number;
  legs: MultiLegState[];
}

/** Decode a MultiBet account (290 bytes, Borsh, fixed layout). */
export function decodeMultiBet(address: PublicKey, data: Uint8Array): MultiBetState {
  const d = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const legCount = data[60];
  const legs: MultiLegState[] = [];
  for (let i = 0; i < legCount; i += 1) {
    const off = 62 + i * 38;
    legs.push({
      market: readPubkey(data, off),
      side: data[off + 32],
      lockedOddsMilli: d.getUint32(off + 33, true),
      result: data[off + 37],
    });
  }
  return {
    address,
    owner: readPubkey(data, 8),
    stake: readU64(d, 40),
    combinedOddsMilli: d.getUint32(48, true),
    cappedPayout: readU64(d, 52),
    legCount,
    status: data[61],
    legs,
  };
}

export interface MultiLegArg {
  market: PublicKey;
  side: number;
  /** Pyth push feed account for this leg's asset. Defaults to
   * SOL when not given, the old behaviour. A mixed slip passes
   * the SOL account for SOL legs, the ETH account for ETH legs
   * and the BTC account for BTC legs, one price account per
   * leg, in leg order. */
  feedAccount?: PublicKey;
}

// Place a multi bet: one slip, one stake, combined odds multiply,
// max payout 100 USDC. Discriminant 7. The legs are encoded as a
// Borsh vec: u32 count, then per leg the market pubkey and the side.
// The program computes each leg's odds on chain from the live Pyth
// price, it never takes odds from the caller.
export async function placeMultiBetIx(
  bettor: PublicKey,
  id: bigint,
  stakeUsdcBaseUnits: bigint,
  legs: MultiLegArg[],
  // Sibling markets for the aggregate exposure cap, fix 3,
  // 5 Dec 2026, in the order siblingMarketPdasForLegs returns
  // them. The program refuses the slip when it would push any
  // leg asset past 150 USDC owed on one side.
  siblingMarkets: PublicKey[] = [],
): Promise<TransactionInstruction> {
  const [multi] = multiPda(bettor, id);
  const [pool] = housePoolPda();
  const bettorAta = await getAssociatedTokenAddress(USDC_MINT_DEVNET, bettor);
  const legBytes = new Uint8Array(4 + legs.length * 33);
  new DataView(legBytes.buffer).setUint32(0, legs.length, true);
  legs.forEach((leg, i) => {
    legBytes.set(leg.market.toBuffer(), 4 + i * 33);
    legBytes[4 + i * 33 + 32] = leg.side;
  });
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: bettor, isSigner: true, isWritable: true },
      { pubkey: multi, isSigner: false, isWritable: true },
      { pubkey: bettorAta, isSigner: false, isWritable: true },
      { pubkey: pool, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
      // One price account per leg, in leg order, then one market
      // account per leg. Each leg is priced against its own asset
      // price, so a slip can mix SOL, ETH and BTC legs. After
      // the leg markets come the sibling markets for the
      // aggregate exposure cap, fix 3, 5 Dec 2026.
      ...legs.map((leg) => ({
        pubkey: leg.feedAccount ?? SOL_USD_PUSH_FEED_ACCOUNT,
        isSigner: false,
        isWritable: false,
      })),
      ...legs.map((leg) => ({
        pubkey: leg.market,
        isSigner: false,
        isWritable: true,
      })),
      ...siblingMarkets.map((m) => ({
        pubkey: m,
        isSigner: false,
        isWritable: false,
      })),
    ],
    data: instructionData(7, borshU64(id), borshU64(stakeUsdcBaseUnits), legBytes),
  });
}

// Claim a multi bet: pays the capped payout from the pool only if
// every leg won. Discriminant 8. One market account per leg, in
// leg order, so the program can read each leg result.
export async function claimMultiIx(
  bettor: PublicKey,
  multi: PublicKey,
  legMarkets: PublicKey[],
): Promise<TransactionInstruction> {
  const [pool] = housePoolPda();
  const bettorAta = await getAssociatedTokenAddress(USDC_MINT_DEVNET, bettor);
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: bettor, isSigner: true, isWritable: true },
      { pubkey: multi, isSigner: false, isWritable: true },
      { pubkey: pool, isSigner: false, isWritable: true },
      { pubkey: bettorAta, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      ...legMarkets.map((m) => ({
        pubkey: m,
        isSigner: false,
        isWritable: true,
      })),
    ],
    data: instructionData(8),
  });
}

// Cash out a multi bet early. Cash out v2, 5 Dec 2026: a slip
// can be cashed out after some legs have won, not only while
// every leg market is still open. Won legs count 1.00x, void
// legs drop out of the payout maths, a lost leg ends the slip.
// The house buys the whole slip back at the current combined
// odds, minus a 5 percent cut. Discriminant 9.
export async function cashOutMultiIx(
  bettor: PublicKey,
  multi: PublicKey,
  legMarkets: PublicKey[],
  priceAccounts?: PublicKey[],
  // Sibling markets for the aggregate book, fix 3, 5 Dec 2026,
  // in the order siblingMarketPdasForLegs returns them. Each
  // open leg is priced from the aggregate book of its asset.
  siblingMarkets: PublicKey[] = [],
): Promise<TransactionInstruction> {
  const [pool] = housePoolPda();
  const bettorAta = await getAssociatedTokenAddress(USDC_MINT_DEVNET, bettor);
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: bettor, isSigner: true, isWritable: true },
      { pubkey: multi, isSigner: false, isWritable: true },
      { pubkey: pool, isSigner: false, isWritable: true },
      { pubkey: bettorAta, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      // One price account per leg, in leg order, then one market
      // account per leg. Defaults to one SOL account per leg,
      // the old behaviour. A mixed slip passes each leg's own
      // asset price account here. After the leg markets come
      // the sibling markets for the aggregate book.
      ...(priceAccounts ?? legMarkets.map(() => SOL_USD_PUSH_FEED_ACCOUNT)).map((a) => ({
        pubkey: a,
        isSigner: false,
        isWritable: false,
      })),
      ...legMarkets.map((m) => ({
        pubkey: m,
        isSigner: false,
        isWritable: true,
      })),
      ...siblingMarkets.map((m) => ({
        pubkey: m,
        isSigner: false,
        isWritable: false,
      })),
    ],
    data: instructionData(9),
  });
}

export function usdcToBaseUnits(usdc: string): bigint {
  const [whole, frac = ''] = usdc.split('.');
  const fracPadded = (frac + '000000').slice(0, 6);
  return BigInt(whole || '0') * 1_000_000n + BigInt(fracPadded);
}

export function baseUnitsToUsdc(v: bigint): string {
  const whole = v / 1_000_000n;
  const frac = (v % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

export function microUsdToUsd(v: bigint): string {
  const whole = v / 1_000_000n;
  const frac = (v % 1_000_000n).toString().padStart(6, '0').slice(0, 2);
  return `$${whole}.${frac}`;
}
