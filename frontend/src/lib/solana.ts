// Solana wiring for the prediction market program (devnet only).
// Constants are verified against official docs; see SPEC.md in the repo root.
// - devnet USDC mint: Circle, 4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU, 6 decimals
// - Prices come from CoinGecko, posted on chain by the keeper into
//   a posted price account per asset, seeds ["price", source_id].
//   Bets, cash outs and resolves read that account, never a caller
//   supplied price and never an on-chain oracle account.
// - Keeper wallet (posts prices, creates the config):
//   H9WXQz3gKVg2SPWRvyHYtwogVSRRh3tVvFkvLDey78J9
// - Config account, seeds ["config"], holds the limits: payout cap
//   1000 USDC per slip, single max stake 20 USDC, multi max 12 legs.
import { apiFetch, apiUrl } from './api';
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
import { formatPriceUsd } from './priceFormat';

// RPC URL for the browser. On a real host the browser talks to the
// same-site proxy /api/rpc, which adds the Helius key server side,
// so the key never lands in the browser bundle and never sits in
// this repo. On localhost there is no Vercel function to call, so
// the browser goes straight to the public devnet RPC.
export const RPC_URL = apiUrl('/api/rpc');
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
export const KEEPER_PUBKEY = new PublicKey(
  'H9WXQz3gKVg2SPWRvyHYtwogVSRRh3tVvFkvLDey78J9',
);

/** Source id for an asset: the symbol itself, for example
 * "SOL", "XRP" or "AAPL", the id the keeper posts under, zero
 * padded to 32 bytes on chain. The market stores it at
 * creation, and every price check after that reads it from
 * the market, never from a fixed list, so a symbol that joins
 * the daily Top 20 gets a market with no code change. */
export function sourceIdForAsset(asset: string): string {
  return asset.trim().toUpperCase();
}

/** Source id bytes for an asset, 32 bytes, zero padded. */
export function sourceIdBytesForAsset(asset: string): Uint8Array {
  const out = new Uint8Array(32);
  const bytes = new TextEncoder().encode(sourceIdForAsset(asset));
  out.set(bytes.slice(0, 32));
  return out;
}

/** Posted price account PDA for an asset, seeds ["price", source_id]. */
export function postedPricePda(asset: string): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('price'), sourceIdBytesForAsset(asset)],
    PROGRAM_ID,
  );
}

/** Posted price account for an asset, any symbol. */
export function postedPriceAccountForAsset(asset: string): PublicKey {
  return postedPricePda(asset)[0];
}

/** Config account PDA, seeds ["config"]. */
export function configPda(): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([Buffer.from('config')], PROGRAM_ID);
}

/** Asset for a market source id: the symbol itself, uppercased.
 * Old CoinGecko ids map to their symbol, so a market created
 * before symbols were stored still reads right. */
export function assetForSourceId(sourceId: string): string {
  const id = sourceId.trim().toUpperCase();
  if (id === 'BITCOIN') return 'BTC';
  if (id === 'ETHEREUM') return 'ETH';
  if (id === 'SOLANA') return 'SOL';
  return id;
}

/** Asset for a market id, legacy rule for the three house
 * assets only. ETH series use bases 11000000 to 18000000,
 * BTC series use bases 21000000 to 28000000, SOL series use
 * 1000000 to 8000000, same rule as the program,
 * source_id_for_market_id in state.rs. A Tier 1d market id,
 * base 100000000 and up, carries no asset in the id: its
 * asset is the source id stored on the market, read with
 * assetForSourceId, never this function. */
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
 * which has no siblings. A Tier 1d market has no siblings
 * either: it is the only duration for its asset. Same rule as
 * sibling_market_ids in program/src/state.rs. */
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
// say so, and raised for Agora: the ONLY safety is a 1000 USDC
// payout cap per bet and per slip, no matter the stake and the
// odds, like Sporty. There is no per market net liability cap
// and no per market total stakes cap any more. A 20 USDC bet at
// 50.00x pays 1000 USDC gross, so it pays 1000 USDC capped, not
// more. The caps live in the config account on chain, these are
// the defaults, used for display until the config is read.
export const HOUSE_MAX_BET_USDC = 20;
export const HOUSE_MAX_BET_LAST_MIN_USDC = 1;
export const HOUSE_LAST_MIN_SECS = 60;
export const HOUSE_MAX_PAYOUT_USDC = 1000;

export const FIRST_MARKET_QUESTION = 'Will SOL close above $70 by Friday?';
export const FIRST_MARKET_THRESHOLD_MICRO_USD = 70_000_000; // $70.00

export function connection(url: string = RPC_URL): Connection {
  return new Connection(url, 'confirmed');
}

// A wallet's USDC balance on devnet, in USDC, for the profile
// card. It reads the wallet's USDC token account only, never the
// chain for bet stats: the stats come from Supabase, this is just
// the balance. Returns null when the read fails on every
// endpoint, so the profile shows a dash instead of a wrong
// zero, and a failed balance never blocks the stats.
//
// Every try is time bounded and both RPC endpoints are tried,
// 12 Dec 2026: this used the wallet adapter connection with no
// timeout, once, on connect. In the Solflare in-app browser the
// single read queued behind the profile scan reads, stalled or
// failed, and the card showed a dash forever even though the
// wallet held 1,313.15 USDC and the same RPC answered in about
// a second from outside. The caller also retries on a poll
// until a balance lands, see App.tsx.
export async function fetchWalletUsdcBalance(
  conn: Connection,
  wallet: PublicKey,
): Promise<number | null> {
  void conn;
  let ata: PublicKey;
  try {
    ata = await getAssociatedTokenAddress(USDC_MINT_DEVNET, wallet);
  } catch {
    return null;
  }
  const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> =>
    Promise.race([
      promise,
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error('request timed out')), ms),
      ),
    ]);
  for (const url of RPC_ENDPOINTS) {
    const endpointConn = connectionFor(url);
    try {
      const res = await withTimeout(endpointConn.getTokenAccountBalance(ata), 6_000);
      const amount = Number(res.value.amount) / 1000000;
      if (Number.isFinite(amount)) return amount;
    } catch {
      // A missing token account means a true zero: the wallet
      // simply holds no USDC yet. Any other failure is unknown
      // on this endpoint, so try the next one before giving up.
      try {
        const info = await withTimeout(endpointConn.getAccountInfo(ata), 6_000);
        if (!info) return 0;
      } catch {
        // Fall through to the next endpoint.
      }
    }
  }
  return null;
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

// Batched account read, 12 Dec 2026, Vercel CPU cut: many
// accounts in ONE getMultipleAccounts call through /api/rpc,
// instead of one getAccountInfo call per account. The open
// market refresh used to make up to six separate calls every
// 10 seconds (market, config, three siblings, position), about
// 2,160 calls an hour from one open tab, and /api/rpc was the
// top Vercel CPU consumer. Now the whole refresh is one call.
//
// Returns one entry per address, in order: the account data,
// or null when the account does not exist. Throws only when
// every endpoint fails, so the caller can show its plain error
// and retry on the next tick, same contract as
// fetchAccountInfoWithRetry. Successful reads also fill the
// short lived account cache above, so other readers of the
// same account in the same window cost nothing extra. The
// cache is deliberately NOT consulted here: this is the
// refresh path, it must read the chain, not a 15 second old
// copy, or the board would lag a full extra tick.
const batchedReadInFlight = new Map<
  string,
  Promise<({ data: Uint8Array } | null)[]>
>();

export async function fetchAccountsBatched(
  addresses: PublicKey[],
): Promise<({ data: Uint8Array } | null)[]> {
  if (addresses.length === 0) return [];
  // Hard refresh used to fire the same account batch from the
  // featured market, every row, posted prices and profile at
  // once. Each proxied read takes about a second alone and
  // several seconds queued, so identical in-flight batches now
  // share one request. The proxy gets one retry, the public
  // fallback gets a short window only, and the whole read is
  // bounded well inside the 10 second poll that drives it.
  const key = addresses.map((a) => a.toBase58()).join(',');
  const shared = batchedReadInFlight.get(key);
  if (shared) return shared;
  const read = (async () => {
    let lastError: unknown = null;
    for (let endpointIndex = 0; endpointIndex < RPC_ENDPOINTS.length; endpointIndex += 1) {
      const url = RPC_ENDPOINTS[endpointIndex];
      const attempts = endpointIndex === 0 ? 2 : 1;
      const timeoutMs = endpointIndex === 0 ? 6_000 : 4_000;
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        try {
          const infos = await Promise.race([
            connectionFor(url).getMultipleAccountsInfo(addresses),
            new Promise<never>((_resolve, reject) =>
              setTimeout(() => reject(new Error('request timed out')), timeoutMs),
            ),
          ]);
          return infos.map((info, i) => {
            if (!info) return null;
            const data = new Uint8Array(info.data);
            cacheSet(addresses[i], data);
            return { data };
          });
        } catch (e) {
          lastError = e;
          if (attempt < attempts - 1) {
            await new Promise((resolve) => setTimeout(resolve, 500));
          }
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error('batched account read failed');
  })();
  batchedReadInFlight.set(key, read);
  try {
    return await read;
  } finally {
    batchedReadInFlight.delete(key);
  }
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
// keeper posted price now: the keeper fetches the CoinGecko
// price at close and posts it on chain, and the program only
// accepts a price whose price_ts is at close. A browser cannot
// post a price, only the keeper signs PostPrice, so there is
// no wait-for-a-fresh price helper any more. The keeper settles
// every market within about a minute of close.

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
  /** CoinGecko source id stored on the market, offset 208, 32 bytes.
   * This is the authority for which price settles the market:
   * SOL source for SOL markets, ETH source for ETH markets, BTC
   * source for BTC markets. The asset is read from here, never
   * guessed from the market id. */
  sourceId: string;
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
    sourceId: new TextDecoder().decode(data.slice(208, 240)).replace(/\0+$/, ''),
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

/** Config account state, 121 bytes, Borsh, fixed layout, see
 * program/src/state.rs Config: discriminator 8, admin 32,
 * keeper 32, max payout 8, max single stake 8, max multi legs
 * 1, max multi stake 8, aggregate max liability 8, reserved 16.
 * The limits in here are the live limits: the program reads
 * them on chain for every bet, cash out and multi path. */
export interface ConfigState {
  admin: PublicKey;
  keeper: PublicKey;
  maxPayoutBase: bigint;
  maxSingleStakeBase: bigint;
  maxMultiLegs: number;
  maxMultiStakeBase: bigint;
  aggregateMaxLiabilityBase: bigint;
  bookCapPercent: number;
  totalLiabilityBase: bigint;
  skewMaxBps: number;
  skewScaleUsdc: number;
  sigmaFloorsBps: { btc: number; eth: number; sol: number; crypto: number; stock: number };
  massiveShiftBps: number;
}

export function decodeConfig(data: Uint8Array): ConfigState | null {
  if (data.length < 121) return null;
  if (new TextDecoder().decode(data.slice(0, 8)) !== 'AGORACFG') return null;
  const d = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    admin: readPubkey(data, 8),
    keeper: readPubkey(data, 40),
    maxPayoutBase: readU64(d, 72),
    maxSingleStakeBase: readU64(d, 80),
    maxMultiLegs: data[88],
    maxMultiStakeBase: readU64(d, 89),
    aggregateMaxLiabilityBase: readU64(d, 97),
    bookCapPercent: data[105],
    totalLiabilityBase: readU64(d, 106),
    // Soft skew params, reserved[9..15]. 0 means unset, the
    // soft defaults match the program defaults.
    skewMaxBps: d.getUint16(114, true) || 600,
    skewScaleUsdc: d.getUint32(116, true) || 200,
    // Sigma floors reserved[15..25] at offsets 120..130 and
    // massive shift reserved[25..27] at 130, present once the
    // config account is grown to 137 bytes. Defaults match
    // program defaults until then.
    sigmaFloorsBps: {
      btc: (data.length >= 122 ? d.getUint16(120, true) : 0) || 120,
      eth: (data.length >= 124 ? d.getUint16(122, true) : 0) || 150,
      sol: (data.length >= 126 ? d.getUint16(124, true) : 0) || 450,
      crypto: (data.length >= 128 ? d.getUint16(126, true) : 0) || 225,
      stock: (data.length >= 130 ? d.getUint16(128, true) : 0) || 90,
    },
    massiveShiftBps: (data.length >= 132 ? d.getUint16(130, true) : 0) || 2500,
  };
}

/** Read the config account from the chain. Returns null when
 * the config does not exist yet, or the read fails, so the
 * caller falls back to the defaults and leaves every side
 * pickable. Never throws. */
export async function fetchConfig(
  conn: Connection,
): Promise<ConfigState | null> {
  try {
    const [config] = configPda();
    const info = await conn.getAccountInfo(config);
    if (!info) return null;
    return decodeConfig(new Uint8Array(info.data));
  } catch {
    return null;
  }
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
  // Source id, the asset symbol, for example "XRP". Appended
  // as 32 zero padded bytes after sigma_bps, the layout the
  // program reads since the 8 Dec 2026 redeploy. Empty means
  // 32 zero bytes, and the program falls back to deriving the
  // source id from the market id, so old SOL, ETH and BTC
  // markets keep working.
  sourceId: string = '',
): TransactionInstruction {
  const [market] = marketPda(creator, id);
  const [vault] = vaultPda(market);
  const sourceIdBytes = new Uint8Array(32);
  const symbolBytes = new TextEncoder().encode(sourceIdForAsset(sourceId));
  sourceIdBytes.set(symbolBytes.slice(0, 32));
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
      sourceIdBytes,
    ),
  });
}

export async function placeBetIx(
  bettor: PublicKey,
  market: PublicKey,
  side: number,
  amountUsdcBaseUnits: bigint,
  asset: string = 'SOL',
  // Sibling markets for the aggregate exposure cap, fix 3,
  // 5 Dec 2026, in the order siblingMarketIds returns them.
  // The program derives their PDAs and refuses the bet when
  // the aggregate liability on the bet side plus this bet's
  // capped payout would pass 1500 USDC for the asset.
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
  // to take the stake, as trailing accounts after rent. The price
  // account is the keeper posted price account for the market's
  // own asset, any symbol, never a fixed SOL account. After
  // the pool comes the config account, then the sibling markets,
  // so the program can read the aggregate book for the asset.
  const [pool] = housePoolPda();
  const [config] = configPda();
  const [postedPrice] = postedPricePda(asset);
  keys.push(
    { pubkey: postedPrice, isSigner: false, isWritable: false },
    { pubkey: pool, isSigner: false, isWritable: true },
    { pubkey: config, isSigner: false, isWritable: true },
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
  asset: string = 'SOL',
): TransactionInstruction {
  const [postedPrice] = postedPricePda(asset);
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: resolver, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      {
        pubkey: postedPrice,
        isSigner: false,
        isWritable: false,
      },
    ],
    data: instructionData(2),
  });
}

/** Create the config account. Only the keeper can call it. */
export function createConfigIx(keeper: PublicKey): TransactionInstruction {
  const [config] = configPda();
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: keeper, isSigner: true, isWritable: true },
      { pubkey: config, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
    ],
    data: instructionData(11),
  });
}

/** Update the limits in the config account. A value of 0 keeps
 * the current value. Only the config admin can call it. */
export function updateConfigIx(
  admin: PublicKey,
  maxPayoutBase: bigint,
  maxSingleStakeBase: bigint,
  maxMultiLegs: number,
  maxMultiStakeBase: bigint,
  aggregateMaxLiabilityBase: bigint,
): TransactionInstruction {
  const [config] = configPda();
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: admin, isSigner: true, isWritable: true },
      { pubkey: config, isSigner: false, isWritable: true },
    ],
    data: instructionData(
      12,
      borshU64(maxPayoutBase),
      borshU64(maxSingleStakeBase),
      new Uint8Array([maxMultiLegs]),
      borshU64(maxMultiStakeBase),
      borshU64(aggregateMaxLiabilityBase),
    ),
  });
}

/** Post a CoinGecko price on chain. Only the keeper can call it. */
export function postPriceIx(
  keeper: PublicKey,
  asset: string,
  priceMicroUsd: bigint,
  priceTs: bigint,
): TransactionInstruction {
  const sourceId = sourceIdBytesForAsset(asset);
  const [config] = configPda();
  const [postedPrice] = postedPricePda(asset);
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: keeper, isSigner: true, isWritable: true },
      { pubkey: config, isSigner: false, isWritable: true },
      { pubkey: postedPrice, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
    ],
    data: instructionData(13, borshI64(priceMicroUsd), borshI64(priceTs), sourceId),
  });
}

// Refresh the keeper posted price for one asset before a bet,
// through POST /api/price, so the bet that follows never fails
// with PostedPriceTooOld 0x8. Bet path fix, settlement item 2,
// 8 Dec 2026: after a settle the price account holds the close
// price, so a bet placed later fails even though the keeper
// posts live prices every 5 minutes. The browser cannot post a
// price itself, only the keeper signs PostPrice, and a bettor
// cannot post in the same transaction as the bet, so this call
// is the transaction right before the bet, made by the server
// keeper. It only posts when the price on chain is stale, older
// than 120 seconds, otherwise it returns the fresh price it
// found. Throws a plain message when the refresh fails, and the
// caller must not place the bet then. On localhost there is no
// /api/price, so it does nothing, dev only.
export async function refreshLivePrice(asset: string): Promise<void> {
  const res = await apiFetch(
    '/api/price',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ asset: sourceIdForAsset(asset) }),
    },
    15_000,
  );
  if (!res.ok) throw new Error('The live price could not be refreshed, try again.');
  const data = await res.json().catch(() => null);
  if (!data?.ok) throw new Error('The live price could not be refreshed, try again.');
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
  // After the pool comes the config account, so the claim
  // payout cap is read from the config, not a constant.
  const [pool] = housePoolPda();
  const [config] = configPda();
  keys.push(
    { pubkey: pool, isSigner: false, isWritable: true },
    { pubkey: config, isSigner: false, isWritable: true },
  );
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys,
    data: instructionData(4),
  });
}

// Cash out a position before the market closes. The house buys
// the bet back at a discount, marks the position claimed, and
// pays from the pool. No args, discriminant 5. The config
// account comes after the price account, before the sibling
// markets, fix 3, 5 Dec 2026, so the program prices the cash
// out from the aggregate book and caps it from the config.
export async function cashOutIx(
  bettor: PublicKey,
  market: PublicKey,
  asset: string = 'SOL',
  siblingMarkets: PublicKey[] = [],
): Promise<TransactionInstruction> {
  const [position] = positionPda(market, bettor);
  const [pool] = housePoolPda();
  const bettorAta = await getAssociatedTokenAddress(USDC_MINT_DEVNET, bettor);
  const [postedPrice] = postedPricePda(asset);
  const [config] = configPda();
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: bettor, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: position, isSigner: false, isWritable: true },
      { pubkey: pool, isSigner: false, isWritable: true },
      { pubkey: bettorAta, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: postedPrice, isSigner: false, isWritable: false },
      { pubkey: config, isSigner: false, isWritable: true },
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

export const MULTI_BET_LEN = 518;
export const MULTI_MIN_LEGS = 2;
export const MULTI_MAX_LEGS = 7;
export const MULTI_MIN_STAKE_USDC = 1;
export const MULTI_MAX_STAKE_USDC = 50;
export const MULTI_MAX_PAYOUT_USDC = 1000;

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

/** Decode a MultiBet account (518 bytes, Borsh, fixed layout). */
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
  /** Asset for this leg, any symbol. Defaults to
   * SOL when not given, the old behaviour. A mixed slip passes
   * each leg's own asset, one posted price account per leg,
   * in leg order. */
  asset?: string;
}

// Place a multi bet: one slip, one stake, combined odds multiply,
// max payout 1000 USDC, max 12 legs. Discriminant 7. The legs are
// encoded as a Borsh vec: u32 count, then per leg the market
// pubkey and the side. The program computes each leg's odds on
// chain from the keeper posted CoinGecko price, it never takes
// odds from the caller.
export async function placeMultiBetIx(
  bettor: PublicKey,
  id: bigint,
  stakeUsdcBaseUnits: bigint,
  legs: MultiLegArg[],
  // Sibling markets for the aggregate exposure cap, fix 3,
  // 5 Dec 2026, in the order siblingMarketPdasForLegs returns
  // them. The program refuses the slip when it would push any
  // leg asset past 1500 USDC owed on one side.
  siblingMarkets: PublicKey[] = [],
): Promise<TransactionInstruction> {
  const [multi] = multiPda(bettor, id);
  const [pool] = housePoolPda();
  const [config] = configPda();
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
      { pubkey: config, isSigner: false, isWritable: true },
      // One posted price account per leg, in leg order, then one market
      // account per leg. Each leg is priced against its own asset
      // price, so a slip can mix SOL, ETH and BTC legs. After
      // the leg markets come the sibling markets for the
      // aggregate exposure cap, fix 3, 5 Dec 2026.
      ...legs.map((leg) => ({
        pubkey: postedPricePda(leg.asset ?? 'SOL')[0],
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
  const [config] = configPda();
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
      { pubkey: config, isSigner: false, isWritable: true },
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
  legAssets?: string[],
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
      // One posted price account per leg, in leg order, then one market
      // account per leg. Defaults to one SOL account per leg,
      // the old behaviour. A mixed slip passes each leg's own
      // asset price account here. After the leg markets come
      // the sibling markets for the aggregate book.
      ...(legAssets ?? legMarkets.map(() => 'SOL')).map((a) => ({
        pubkey: postedPricePda(a)[0],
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
      { pubkey: configPda()[0], isSigner: false, isWritable: true },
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

export function microUsdToUsd(v: bigint, referenceMicroUsd?: bigint): string {
  return formatPriceUsd(
    Number(v) / 1_000_000,
    referenceMicroUsd === undefined ? undefined : Number(referenceMicroUsd) / 1_000_000,
  );
}
