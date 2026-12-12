// Supabase Edge Function keeper for Agora, devnet only, no real money.
// POST /api/keeper with header Authorization: Bearer <CRON_SECRET>.
// The same header is what Vercel's own Cron Jobs send, so this
// endpoint works for either caller. Without the secret it returns
// 401, so nobody on the internet can trigger market creation,
// which costs SOL rent.
//
// Cron-job.org is the primary for Agora since Superfly decided
// 8 Dec 2026 21:43 WAT: separate cron-job.org jobs call this
// endpoint with ?mode=settle&shard=house (and the other shards)
// and ?mode=create, with CRON_SECRET, and the local Muse crons
// stay as backup. BLOCKED until CRON_SECRET and
// DEPLOY_WALLET_SECRET are set in Vercel Production for
// agora-app: without them this endpoint returns 500 and cannot
// sign anything. Both secrets must be entered in the same
// browser session that creates the cron-job.org jobs, never
// printed, never in chat, memory or a file. Do not create the
// cron-job.org jobs until both secrets are set.
// Modes: ?mode=settle (settle only), ?mode=create (create and
// post live prices only), ?mode=prices (post live prices only,
// one minute cadence), default full (settle, then post prices,
// then create). The local keeper is split the same way, in
// keeper/recurring.mjs, so the two are separate fallbacks for
// each other: if the local settle keeper fails, this settle
// mode still settles, and if the local create keeper fails,
// this create mode still creates.
//
// Prices come from CoinGecko, never from an on-chain oracle. The
// keeper fetches CoinGecko prices off chain and posts them on
// chain with the PostPrice instruction, signed by the keeper
// wallet. Bets, cash outs and resolves read those posted price
// accounts, so a bettor cannot price their own bet. Settlement
// uses the CoinGecko price at close: the keeper fetches the
// market chart range around close, takes the first price at or
// after close, posts it, then calls Resolve. The program only
// accepts a price whose price_ts is at close and no more than
// 300 seconds after it, so the keeper cannot pick a later,
// more favourable price.
//
// This is a port of keeper/recurring.mjs, with two serverless
// changes, both required by the 25 second pass budget below
// (the Vercel function times out after 30 seconds):
//   1. The whole pass has a 25 second budget. A transaction
//      that is sent but not confirmed in time is reported as
//      pending, and the next 5 minute pass retries inside the
//      10 minute settle window. The keeper is idempotent,
//      deterministic market ids, an existence check before
//      create, and a status check before resolve, so a skipped
//      or cut run is safe to retry. At 160 series the pass
//      also rotates its price posts per pass, so the tail of
//      the list is not starved every pass by the same head.
//      Settle runs first, in parallel shards, house first,
//      then Tier crypto, then stocks, same as the local keeper,
//      and the next short markets are pre-created 5 minutes
//      before close. The local keeper, with no time budget,
//      is the settler of last resort.
//   2. The close price fetch retries every 2 seconds, up to 10
//      tries, about 20 seconds, so a close price CoinGecko has
//      not indexed yet is still caught.
//
// Settle-only mode: POST /api/keeper?mode=settle, or POST with
// JSON body {"mode":"settle"}, same Bearer <redacted> The settle pass runs in
// the first seconds after a close. It never creates markets,
// and it settles every still-open market that closed inside
// the 6 hour late window, not only just-closed ones: the
// caller can start late, and since the program change of
// 9 Dec 2026 settlement is judged by price time, the late
// window is the real bound. A missed roll is retried on the
// next passes until it settles or ages out.
//
// Create-only mode: POST /api/keeper?mode=create, or POST with
// JSON body {"mode":"create"}. It never settles. It creates the
// current markets, pre-creates the next 30m, 1h and 4h markets
// 5 minutes before close, and posts live prices, skipping the
// posts in the first two minutes after a close so a live price
// can never overwrite a close price the settle keeper is about
// to resolve against.
//
// The keypair comes from a server only env var,
// DEPLOY_WALLET_SECRET, holding the base58 secret key, never a
// VITE_ var, never in GitHub, never in the bundle, never logged.
// The Helius key comes from HELIUS_API_KEY, same as /api/rpc.
// The CoinGecko key comes from COINGECKO_API_KEY, server only,
// never in GitHub, never in the bundle, never logged. Without
// it the keeper falls back to the public CoinGecko API, which
// is rate limited but needs no key. Supabase is updated through
// /api/bets with a signed message, exactly like the local
// keeper, so no Supabase key is here.
//
// Sigma is 0 at creation for the old three, unset: the program
// falls back to its per-asset sigma, SOL 300 bps, ETH 100 bps,
// BTC 80 bps per hour. Tier markets store their sigma at
// creation, 150 bps for crypto, 60 bps for stocks. The old
// Binance realised vol computation was dropped with the oracle
// removal; the fallback is the designed behaviour for an unset
// sigma, see Market::sigma_hourly_bps.

import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  Transaction,
  TransactionInstruction,
} from '@solana/web3.js';
import { TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { ed25519 } from '@noble/curves/ed25519';

const HELIUS_API_KEY = process.env.HELIUS_API_KEY || '';
const RPC_URL = HELIUS_API_KEY
  ? `https://devnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`
  : 'https://api.devnet.solana.com';
const PROGRAM_ID = new PublicKey('8zZ8mgcMB2dQt4dJPBxRNEoFxk9pCByC4vvjaDhQM1A2');
const USDC_MINT = new PublicKey('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
const SETTLE_WINDOW_SECS = 600;
// Late settlement, 9 Dec 2026: the program now judges
// settlement by price time, not wall clock (commit 83e45255).
// A close price with price_ts in [close, close+300] settles
// even hours after close: PostPrice only checks price_ts is
// not in the future, and Resolve checks price_ts against the
// close, never against the clock. So the settle pass retries
// every still-open market that closed within this window, not
// only the last 600 seconds. Six hours: long enough to cover
// a CoinGecko outage and repeated misses (the 04:00 UTC roll
// settled 56 to 59 minutes after close), short enough that
// the pass is not re-reading ancient markets forever. Past
// the window a market waits for CancelStale, 7 days after
// close. The 600 second constant stays for the poll decision
// in settleAsset: a fresh close is still polled while
// CoinGecko indexes it, a late close is tried once.
const LATE_SETTLE_WINDOW_SECS = 21600;
const COINGECKO_API_KEY = process.env.COINGECKO_API_KEY || '';
const COINGECKO_PRO_BASE = 'https://pro-api.coingecko.com/api/v3';
const COINGECKO_PUBLIC_BASE = 'https://api.coingecko.com/api/v3';
const SITE_URL = process.env.AGORA_API_BASE || 'https://regcmnrlrohjnwquatgd.supabase.co/functions/v1/agora-api';
// Whole pass budget, under the 30 second Vercel cap.
const PASS_BUDGET_MS = 25_000;
// Settle-only mode. The settle pass settles every still-open
// market that closed inside the 6 hour late window, not only
// just-closed ones: the caller can start late, and since the
// program change of 9 Dec 2026 settlement is judged by price
// time, the late window is the real bound. A missed roll is
// retried on the next passes until it settles or ages out.
// The close price fetch itself decides ready versus not
// ready, the gate only stops the settle job from re-trying
// markets older than the late window, those wait for
// CancelStale. A side effect worth knowing: at :30 the :00
// closes are 30 seconds old, still inside the gate, so a :30
// run gets a second chance at a :00 close whose first price
// CoinGecko had not indexed yet at :00.
const SETTLE_WAIT_POLLS = 10;
const SETTLE_WAIT_MS = 2_000;
// Parallel settle and create: how many transactions may be in
// flight at once. Different markets use different accounts, so
// they do not conflict; one asset's post plus its resolves stay
// ordered inside that asset, see settleAsset.
const SETTLE_CONCURRENCY = 5;
// Settle shards run up to 10 assets at once, not 5: one shard
// holds at most 10 assets, so 10 puts the whole shard in one
// wave instead of two. Creates stay at 5.
const SETTLE_SHARD_CONCURRENCY = 10;
// Pre-create the next 30m, 1h and 4h markets when the current
// epoch closes within this many seconds, so at close the pass
// only has to settle. 1d is never pre-created.
const PRECREATE_SECS = 300;
const HOUSE_ASSETS = new Set(['SOL', 'ETH', 'BTC']);

// Retry one call on a 429 or transient fetch failure, with
// growing backoff. The public devnet RPC rate limits under
// parallel load, and one 429 must never kill a pass.
async function withRpcRetry<T>(fn: () => Promise<T>, label: string, attempts = 5): Promise<T> {
  let delayMs = 500;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e: any) {
      const msg = String(e && e.message ? e.message : e);
      const retryable = msg.includes('429') || msg.includes('fetch failed')
        || msg.includes('Too Many Requests') || msg.includes('ECONNRESET')
        || msg.includes('timed out') || msg.includes('ETIMEDOUT');
      if (!retryable || i === attempts - 1) throw e;
      await sleep(delayMs);
      delayMs = Math.min(delayMs * 2, 8000);
    }
  }
  throw new Error(`unreachable retry ${label}`);
}

// Chain clock: the program rejects a price whose price_ts is
// ahead of the chain clock (0xe PostedPriceTimestampOutOfRange),
// and the keeper wall clock drifts ahead of the chain clock by
// a few seconds, so a few live price posts fail every pass. The
// chain time is read once per pass from the latest block, and
// the offset against the wall clock is applied to every price
// stamp in the pass. A pass takes seconds and the offset drifts
// slowly, so one read per pass is enough. If the read fails,
// the offset resets to 0 and the pass stamps with the wall
// clock as before. The measured offset is biased a couple of
// seconds toward the past (the block was produced before it was
// read), which is the safe direction: a stamp can never be
// ahead. Module level, same as the local keeper: a warm
// serverless instance re-measures on every pass, so a stale
// offset never survives a pass.
// The offset alone is not enough: a live pass on 9 Dec 2026
// measured offset 0 and still lost 6 posts to 0xe in one
// second, because the bank the RPC simulates against can sit
// a few seconds behind the tip. So every stamp also sits 10
// seconds in the past, inside the 300 and 600 second freshness
// windows, so a stale simulation bank never sees a future
// timestamp. Probed 9 Dec 2026: the chain clock itself tracks
// the wall clock within 1 second, the failures come from the
// simulation bank lagging the tip.
let chainOffsetSecs = 0;
async function measureChainOffset(connection: Connection): Promise<number> {
  chainOffsetSecs = 0;
  try {
    const slot = await withRpcRetry(() => connection.getSlot('confirmed'), 'getSlot chain clock', 3);
    for (let s = slot; s > slot - 5; s -= 1) {
      const t = await withRpcRetry(() => connection.getBlockTime(s), 'getBlockTime chain clock', 3);
      if (t !== null && t !== undefined) {
        chainOffsetSecs = t - Math.floor(Date.now() / 1000);
        return chainOffsetSecs;
      }
    }
  } catch {
    // Read failed: offset stays 0, the pass stamps with the
    // wall clock as before.
  }
  return chainOffsetSecs;
}
// Chain now: the wall clock shifted by the measured offset.
// When the keeper clock runs ahead of the chain, this is the
// chain time; when it runs behind, the wall time is already in
// the past, so the stamp is the wall time.
function chainNowSecs(): number {
  return Math.floor(Date.now() / 1000) + chainOffsetSecs;
}
// Price stamp: the chain now, 10 seconds back, so the bank
// the RPC simulates against never sees a future timestamp even
// when it lags the tip by a few seconds. Still fresh: live
// prices are good for 300 seconds for cash out and 600 for
// betting, so 10 seconds costs nothing.
const CHAIN_CLOCK_MARGIN_SECS = 10;
function priceStampSecs(): number {
  return chainNowSecs() - CHAIN_CLOCK_MARGIN_SECS;
}
// Close price stamp: the chain time of the read, kept inside
// the settlement window [close, close+300] the program
// accepts. A read in the first seconds after close stamps at
// the chain time of the read, never before close and never
// past close+300.
function closePriceTs(closeTs: number): number {
  return Math.max(closeTs, Math.min(priceStampSecs(), closeTs + 300));
}

// Run items through fn with at most concurrency workers in
// flight. Workers take the next item when they finish, so a
// slow asset never blocks the rest of its shard.
async function runSharded<T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (next < items.length) {
        const item = items[next];
        next += 1;
        results.push(await fn(item));
      }
    },
  );
  await Promise.all(workers);
  return results;
}

// Series, same ranges as the program, source_id_for_market_id
// in state.rs. One shared pool for all three assets, same as
// the design: the pool does not care which asset a bet was on.
// Rounding is 2 decimals for ETH, same as SOL, whole dollars
// for BTC. Every series is house odds, mode 1. The CoinGecko
// id is what the keeper fetches and what the posted price
// account is bound to, via the source id "SOL", "ETH" or "BTC".
const SERIES = [
  { label: '30m', seconds: 1800, baseId: 5000000, mode: 1, asset: 'SOL', coingeckoId: 'solana', assetClass: 'crypto', sigmaBps: 0 },
  { label: '1h', seconds: 3600, baseId: 6000000, mode: 1, asset: 'SOL', coingeckoId: 'solana', assetClass: 'crypto', sigmaBps: 0 },
  { label: '4h', seconds: 14400, baseId: 7000000, mode: 1, asset: 'SOL', coingeckoId: 'solana', assetClass: 'crypto', sigmaBps: 0 },
  { label: '1d', seconds: 86400, baseId: 8000000, mode: 1, asset: 'SOL', coingeckoId: 'solana', assetClass: 'crypto', sigmaBps: 0 },
  { label: '30m', seconds: 1800, baseId: 15000000, mode: 1, asset: 'ETH', coingeckoId: 'ethereum', assetClass: 'crypto', sigmaBps: 0 },
  { label: '1h', seconds: 3600, baseId: 16000000, mode: 1, asset: 'ETH', coingeckoId: 'ethereum', assetClass: 'crypto', sigmaBps: 0 },
  { label: '4h', seconds: 14400, baseId: 17000000, mode: 1, asset: 'ETH', coingeckoId: 'ethereum', assetClass: 'crypto', sigmaBps: 0 },
  { label: '1d', seconds: 86400, baseId: 18000000, mode: 1, asset: 'ETH', coingeckoId: 'ethereum', assetClass: 'crypto', sigmaBps: 0 },
  { label: '30m', seconds: 1800, baseId: 25000000, mode: 1, asset: 'BTC', coingeckoId: 'bitcoin', assetClass: 'crypto', sigmaBps: 0 },
  { label: '1h', seconds: 3600, baseId: 26000000, mode: 1, asset: 'BTC', coingeckoId: 'bitcoin', assetClass: 'crypto', sigmaBps: 0 },
  { label: '4h', seconds: 14400, baseId: 27000000, mode: 1, asset: 'BTC', coingeckoId: 'bitcoin', assetClass: 'crypto', sigmaBps: 0 },
  { label: '1d', seconds: 86400, baseId: 28000000, mode: 1, asset: 'BTC', coingeckoId: 'bitcoin', assetClass: 'crypto', sigmaBps: 0 },
];

// Tier series, 8 Dec 2026: all four durations per Top 20 member
// that is not already on chain as SOL, ETH or BTC. The list
// comes from /api/top20 at run time, crypto 0 to 19 then stocks
// 20 to 39, never a fixed list of names. The 1d base is 100000000
// plus the combined lock index times 1000000, unchanged since
// 8 Dec, so the 1d markets already live keep the same market id.
// The short durations live in a fresh region, 200000000 and up,
// three million blocks per lock index, one million block per
// duration: slot 0 is 30m, slot 1 is 1h, slot 2 is 4h. Same rule
// as frontend/src/lib/recurring.ts and keeper/recurring.mjs,
// keep the three in sync. Sigma at creation is 150 bps for
// crypto, 60 bps for stocks, both inside the program clamp of
// 50 to 200. The daily list decides WHICH 40 assets are tradable
// that day, the four durations decide HOW LONG each market runs.
const TIER_BASE = 100_000_000;
const TIER_SHORT_BASE = 200_000_000;

function tierSeriesForMember(member: { symbol: string; id: string }, combinedIndex: number): (typeof SERIES)[number][] {
  const isStock = combinedIndex >= 20;
  const sigmaBps = isStock ? 60 : 150;
  const assetClass = isStock ? 'stocks' : 'crypto';
  const short = (label: string, seconds: number, slot: number): (typeof SERIES)[number] => ({
    label,
    seconds,
    baseId: TIER_SHORT_BASE + combinedIndex * 3_000_000 + slot * 1_000_000,
    mode: 1,
    asset: member.symbol,
    coingeckoId: member.id,
    assetClass,
    sigmaBps,
  });
  return [
    short('30m', 1800, 0),
    short('1h', 3600, 1),
    short('4h', 14400, 2),
    {
      label: '1d',
      seconds: 86400,
      baseId: TIER_BASE + combinedIndex * 1_000_000,
      mode: 1,
      asset: member.symbol,
      coingeckoId: member.id,
      assetClass,
      sigmaBps,
    },
  ];
}

function buildTierSeries(
  lockCrypto: { symbol: string; id: string }[],
  lockStocks: { symbol: string; id: string }[],
): (typeof SERIES)[number][] {
  const out: (typeof SERIES)[number][] = [];
  const seen = new Set(['SOL', 'ETH', 'BTC']);
  lockCrypto.forEach((m, i) => {
    if (!m?.symbol || seen.has(m.symbol)) return;
    seen.add(m.symbol);
    out.push(...tierSeriesForMember(m, i));
  });
  lockStocks.forEach((m, i) => {
    if (!m?.symbol || seen.has(m.symbol)) return;
    seen.add(m.symbol);
    out.push(...tierSeriesForMember(m, 20 + i));
  });
  return out;
}

// Sharded settle, 8 Dec 2026: one settle call handles one
// shard only, so five separate cron-job.org jobs settle the
// roll in parallel instead of one call working through house,
// then Tier crypto, then stocks in order. Same split as
// keeper/recurring.mjs, derived from the series base id, never
// from a fixed list of names. House is SOL, ETH, BTC only.
// Crypto combined indices 0 to 9 settle as crypto-a, 10 to 19
// as crypto-b; stocks 20 to 29 as stocks-a, 30 to 39 as
// stocks-b. Every series belongs to exactly one shard.
const SHARD_NAMES = ['house', 'crypto-a', 'crypto-b', 'stocks-a', 'stocks-b'];

function shardOfSeries(series: (typeof SERIES)[number]): string {
  if (HOUSE_ASSETS.has(series.asset)) return 'house';
  let combinedIndex: number | null = null;
  if (series.baseId >= TIER_SHORT_BASE) {
    combinedIndex = Math.floor((series.baseId - TIER_SHORT_BASE) / 3_000_000);
  } else if (series.baseId >= TIER_BASE) {
    combinedIndex = Math.floor((series.baseId - TIER_BASE) / 1_000_000);
  }
  if (combinedIndex === null || combinedIndex < 0 || combinedIndex > 39) {
    return series.assetClass === 'stocks' ? 'stocks-b' : 'crypto-b';
  }
  if (combinedIndex < 20) return combinedIndex < 10 ? 'crypto-a' : 'crypto-b';
  return combinedIndex < 30 ? 'stocks-a' : 'stocks-b';
}

async function fetchTop20Lock(): Promise<{ crypto: { symbol: string; id: string }[]; stocks: { symbol: string; id: string }[] } | null> {
  const out: { crypto: { symbol: string; id: string }[] | null; stocks: { symbol: string; id: string }[] | null } = { crypto: null, stocks: null };
  for (const assetClass of ['crypto', 'stocks'] as const) {
    try {
      const res = await fetch(`${SITE_URL}/api/top20?asset_class=${assetClass}`);
      if (!res.ok) continue;
      const data = await res.json() as any;
      if (Array.isArray(data?.members) && data.members.length === 20) out[assetClass] = data.members;
    } catch {
      // Fall through to the CoinGecko fallback below.
    }
  }
  if (out.crypto && out.stocks) return { crypto: out.crypto, stocks: out.stocks };
  return null;
}

// Direct CoinGecko fallback, same filters as api/top20.ts.
// Only used when /api/top20 answers 503, so a Supabase outage
// never stops market creation. Never a fixed list: the members
// are whatever CoinGecko ranks top 20 right now.
const TIER1_EXCLUDE_IDS = new Set([
  'tether', 'usd-coin', 'dai', 'binance-usd', 'true-usd',
  'first-digital-usd', 'paypal-usd', 'usdd', 'frax', 'ethena-usde',
  'wrapped-bitcoin', 'staked-ether', 'wrapped-steth',
  'lido-staked-ether', 'wrapped-eeth', 'pax-gold', 'tether-gold',
  'coinbase-wrapped-btc', 'rocket-pool-eth', 'mantle-staked-ether',
  'figr_heloc', 'figure-heloc', 'circle-usyc', 'hashnote-usyc',
  'ondo-us-dollar-yield',
  'blackrock-usd-institutional-digital-liquidity-fund',
  'spiko-amundi-overnight-swap-fund-eur',
  'spiko-amundi-overnight-swap-fund',
  'invesco-short-duration-us-government-securities-fund',
  'franklin-onchain-u-s-government-money-fund',
  'securitize-tokenized-aaa-clo-fund',
  'janus-henderson-anemoy-aaa-clo-fund',
  'ondo-us-dollar-token', 'onre-tokenized-reinsurance',
  'tradable-apac-diversified-finance-provider-sstn',
  'usds', 'ripple-usd', 'global-dollar', 'usd1',
  'world-liberty-financial-usd', 'euro-coin', 'usdt0',
  'tether-usdt0',
]);
const TIER1_EXCLUDE_SYMBOLS = new Set([
  'USDT', 'USDC', 'DAI', 'BUSD', 'TUSD', 'FDUSD', 'PYUSD', 'USDD',
  'FRAX', 'USDE', 'WBTC', 'STETH', 'WSTETH', 'WEETH', 'RETH',
  'PAXG', 'XAUT', 'CBETH',
  'FIGR_HELOC', 'USYC', 'USDY', 'BUIDL', 'USTB', 'EURSAFO', 'SAFO',
  'FOBXX', 'STAC', 'JAAA', 'ONYC', 'YLDS',
  'NVDAB', 'SPCXB', 'CRCLB', 'GOOGLB', 'SNDKB', 'NVDAX', 'GOOGLX',
  'SOXLB', 'CRCLON',
  'USDS', 'RLUSD', 'USDG', 'USD1', 'EURC', 'USDT0',
]);

function isTokenizedRwaName(name: unknown): boolean {
  const lower = String(name || '').toLowerCase();
  return lower.includes('tokenized') || lower.includes('bstocks')
    || lower.includes('xstock') || lower.includes('heloc');
}

const STABLECOIN_NAMES = new Set([
  'tether', 'usdc', 'usds', 'ripple usd', 'global dollar',
  'paypal usd', 'world liberty financial usd', 'euro coin',
  'dai', 'usde', 'frax', 'usdd', 'usdt0', 'usd1',
]);

function isExcludedCrypto(id: string, symbol: string, name: unknown): boolean {
  return TIER1_EXCLUDE_IDS.has(id) || TIER1_EXCLUDE_SYMBOLS.has(symbol)
    || isTokenizedRwaName(name) || STABLECOIN_NAMES.has(String(name || '').toLowerCase().trim());
}

async function buildLockFromCoinGecko(): Promise<{ crypto: { symbol: string; id: string }[]; stocks: { symbol: string; id: string }[] } | null> {
  const crypto: { symbol: string; id: string }[] = [];
  const cryptoData = await coingeckoFetch('/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=30&page=1&price_change_percentage=24h');
  if (Array.isArray(cryptoData)) {
    for (const item of cryptoData as Array<Record<string, unknown>>) {
      const id = typeof item.id === 'string' ? item.id : '';
      const symbol = typeof item.symbol === 'string' ? item.symbol.toUpperCase() : '';
      if (!id || !symbol) continue;
      if (isExcludedCrypto(id, symbol, item.name)) continue;
      crypto.push({ id, symbol });
      if (crypto.length >= 20) break;
    }
  }
  const stocks: { symbol: string; id: string }[] = [];
  const stockData = await coingeckoFetch('/rwas/markets?asset_type=stock&per_page=100');
  if (Array.isArray(stockData)) {
    const rows: { id: string; symbol: string; marketCapUsd: number }[] = [];
    for (const item of stockData as Array<Record<string, unknown>>) {
      if (typeof item.asset_type === 'string' && item.asset_type !== 'stock') continue;
      const symbol = typeof item.symbol === 'string' ? item.symbol.toUpperCase()
        : typeof item.ticker === 'string' ? String(item.ticker).toUpperCase() : '';
      if (!symbol) continue;
      const tmd = (item.tokenized_market_data ?? {}) as Record<string, unknown>;
      rows.push({
        id: typeof item.id === 'string' ? item.id : symbol,
        symbol,
        marketCapUsd: typeof tmd.market_cap === 'number' ? tmd.market_cap : 0,
      });
    }
    rows.sort((a, b) => (b.marketCapUsd ?? 0) - (a.marketCapUsd ?? 0));
    for (const r of rows.slice(0, 20)) stocks.push({ id: r.id, symbol: r.symbol });
  }
  if (crypto.length !== 20 || stocks.length !== 20) return null;
  return { crypto, stocks };
}

// Threshold is the exact live price in micro USD, no rounding
// by size. Rounding put DOGE at $0.0469 against a $0.05
// threshold and hid the exact price on small markets.
function thresholdForAsset(asset: string, priceUsd: number): number {
  return Math.max(1, Math.round(priceUsd * 1_000_000)) / 1_000_000;
}

// Creation identity, 12 Dec 2026, same rule as
// keeper/lock-rollover.mjs: market ids are slot based, so a
// daily lock reorder (SPCX and CRCL swapped stock slots)
// leaves a market stored for another asset in this slot.
// Its stored source is the truth, never claim it as this
// asset's market. And never pre-create across Lagos
// midnight, the next epoch starts under a new lock.
function slotMarketMatchesAsset(storedSourceId: string, asset: string): boolean {
  if (!storedSourceId) return true;
  return storedSourceId.trim().toUpperCase() === asset.trim().toUpperCase();
}

function lagosDateOfTs(tsSecs: number): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(tsSecs * 1000));
}

function precreateCrossesLockDay(nowSecs: number, nextEpochStartSecs: number): boolean {
  return lagosDateOfTs(nextEpochStartSecs) > lagosDateOfTs(nowSecs);
}

function thresholdTextForAsset(asset: string, thresholdUsd: number): string {
  const size = Math.abs(thresholdUsd);
  const decimals = size >= 1000 ? 0 : size >= 100 ? 1 : size >= 10 ? 2 : size >= 1 ? 3 : size >= 0.1 ? 4 : size >= 0.01 ? 5 : size >= 0.001 ? 6 : 7;
  return thresholdUsd.toFixed(decimals);
}

function json(res: any, status: number, body: unknown): void {
  res.setHeader('content-type', 'application/json');
  res.status(status).json(body);
}

// Base58 decode, no dependency. Same alphabet as api/bets.ts.
const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58Decode(s: string): Uint8Array {
  const bytes: number[] = [0];
  for (const ch of s) {
    const v = B58_ALPHABET.indexOf(ch);
    if (v < 0) throw new Error('bad base58');
    let carry = v;
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  let leading = 0;
  for (const ch of s) {
    if (ch !== '1') break;
    leading += 1;
  }
  const out = new Uint8Array(leading + bytes.length);
  for (let i = 0; i < bytes.length; i++) out[leading + i] = bytes[bytes.length - 1 - i];
  return out;
}

// Source id bytes: the asset name, zero padded to 32 bytes,
// same as source_id_from_str in program/src/state.rs.
function sourceIdBytes(asset: string): Uint8Array {
  const out = new Uint8Array(32);
  const bytes = new TextEncoder().encode(asset);
  out.set(bytes.slice(0, 32));
  return out;
}

function marketPda(creator: PublicKey, id: number): [PublicKey, number] {
  const idBytes = new Uint8Array(8);
  new DataView(idBytes.buffer).setBigUint64(0, BigInt(id), true);
  return PublicKey.findProgramAddressSync(
    [Buffer.from('market'), creator.toBuffer(), idBytes],
    PROGRAM_ID,
  );
}

function vaultPda(market: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('vault'), market.toBuffer()],
    PROGRAM_ID,
  );
}

function configPda(): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([Buffer.from('config')], PROGRAM_ID);
}

function postedPricePda(sourceId: Uint8Array): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('price'), sourceId],
    PROGRAM_ID,
  );
}

function borshU64(v: number | bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(v), true);
  return out;
}
function borshU32(v: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, v, true);
  return out;
}
function borshI64(v: number | bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigInt64(0, BigInt(v), true);
  return out;
}
function borshString(s: string): Uint8Array {
  const bytes = new TextEncoder().encode(s);
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length, true);
  out.set(bytes, 4);
  return out;
}
function concatParts(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
function instructionData(discriminant: number, ...parts: Uint8Array[]): Buffer {
  const disc = new Uint8Array(1);
  disc[0] = discriminant;
  return Buffer.from(concatParts([disc, ...parts]));
}

function createMarketIx(
  creator: PublicKey,
  id: number,
  question: string,
  thresholdMicroUsd: bigint,
  closeTs: number,
  mode = 1,
  sigmaBps = 0,
  // Source id, the asset symbol, appended as 32 zero padded
  // bytes after sigma_bps. Empty means 32 zero bytes, and the
  // program falls back to deriving the id from the market id.
  sourceId = '',
): TransactionInstruction {
  const [market] = marketPda(creator, id);
  const [vault] = vaultPda(market);
  const sourceIdBytes = new Uint8Array(32);
  sourceIdBytes.set(new TextEncoder().encode(sourceId).slice(0, 32));
  const parts = [borshU64(id), borshString(question), borshU64(thresholdMicroUsd), borshI64(closeTs), new Uint8Array([mode]), borshU32(sigmaBps), sourceIdBytes];
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: creator, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: USDC_MINT, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
    ],
    data: instructionData(0, ...parts),
  });
}

function createConfigIx(keeper: PublicKey): TransactionInstruction {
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

function postPriceIx(
  keeper: PublicKey,
  asset: string,
  priceMicroUsd: number,
  priceTs: number,
): TransactionInstruction {
  const sourceId = sourceIdBytes(asset);
  const [config] = configPda();
  const [priceAccount] = postedPricePda(sourceId);
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: keeper, isSigner: true, isWritable: true },
      { pubkey: config, isSigner: false, isWritable: false },
      { pubkey: priceAccount, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
    ],
    data: instructionData(13, borshI64(priceMicroUsd), borshI64(priceTs), sourceId),
  });
}

function resolveIx(resolver: PublicKey, market: PublicKey, asset: string): TransactionInstruction {
  const [priceAccount] = postedPricePda(sourceIdBytes(asset));
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: resolver, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: priceAccount, isSigner: false, isWritable: false },
    ],
    data: instructionData(2),
  });
}

function decodeMarket(data: Uint8Array): any {
  const d = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const srcBytes = data.slice(208, 240);
  const end = srcBytes.indexOf(0);
  return {
    thresholdMicroUsd: d.getBigUint64(200, true),
    closeTs: d.getBigInt64(240, true),
    status: data[288],
    winningSide: data[289],
    sourceId: new TextDecoder().decode(srcBytes.slice(0, end === -1 ? 32 : end)),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// CoinGecko fetch with the server key when set, public API as
// fallback. The key is never logged and never returned. One
// retry on failure, 10 Dec 2026: a single 429 or timeout used
// to kill a whole asset class for the pass, because the
// callers return an empty map on null. The retry is short,
// 1 second then a 5 second timeout, so a slow CoinGecko
// cannot eat the whole 25 second pass budget.
async function coingeckoFetch(path: string): Promise<any | null> {
  const headers: Record<string, string> = { accept: 'application/json' };
  let base = COINGECKO_PUBLIC_BASE;
  if (COINGECKO_API_KEY) {
    base = COINGECKO_PRO_BASE;
    headers['x-cg-pro-api-key'] = COINGECKO_API_KEY;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const timeoutMs = attempt === 0 ? 8000 : 5000;
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetch(`${base}${path}`, { headers, signal: ctrl.signal });
        if (!res.ok) {
          if (attempt === 0) await sleep(1000);
          continue;
        }
        return await res.json();
      } finally {
        clearTimeout(t);
      }
    } catch {
      if (attempt === 0) await sleep(1000);
    }
  }
  return null;
}

// Live prices for many CoinGecko ids in one call, keyed by id.
async function fetchLivePricesCrypto(coingeckoIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (coingeckoIds.length === 0) return out;
  const data = await coingeckoFetch(`/simple/price?ids=${coingeckoIds.join(',')}&vs_currencies=usd`);
  if (!data) return out;
  for (const id of coingeckoIds) {
    const price = (data as any)?.[id]?.usd;
    if (typeof price === 'number' && price > 0) out.set(id, price);
  }
  return out;
}

// Live prices for all tokenized stocks in one call, keyed by
// symbol. /simple/price does not work for RWA ids: some, like
// "apple", collide with unrelated tokens, so stocks are priced
// from /rwas/markets, the same endpoint /api/top20 builds the
// stock list from.
async function fetchLivePricesStocks(): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  // per_page=100, not 20: CoinGecko's default order puts some
  // locked stocks past the first 20 (SECZ was 21st, so per_page=20
  // silently dropped it from every price poll). A missing price
  // skips that asset, so the page must cover the whole lock.
  const data = await coingeckoFetch('/rwas/markets?asset_type=stock&per_page=100');
  if (!Array.isArray(data)) return out;
  for (const item of data as Array<Record<string, unknown>>) {
    const symbol = typeof item.symbol === 'string' ? item.symbol.toUpperCase() : '';
    const price = (item?.tokenized_market_data as Record<string, unknown> | undefined)?.current_price;
    if (symbol && typeof price === 'number' && price > 0) out.set(symbol, price);
  }
  return out;
}

// Live prices for every series asset, keyed by symbol.
// Crypto and stocks fetch in parallel, 10 Dec 2026: they
// used to run one after the other, so a slow crypto call
// delayed the stocks call inside the 25 second budget. A
// crypto asset still missing after CoinGecko falls back to
// DIA's free quotation API (no key, verified fresh and
// correct 10 Dec 2026 for these 17 symbols only). A DIA
// quote older than 10 minutes is rejected, so a stale
// fallback can never post. Stocks have no free fallback.
const DIA_FALLBACK_SYMBOLS = new Set([
  'BTC', 'ETH', 'BNB', 'XRP', 'SOL', 'TRX', 'HYPE', 'ZEC',
  'DOGE', 'XMR', 'LINK', 'ADA', 'XLM', 'NEAR', 'BCH', 'LTC', 'AVAX',
]);

async function diaFetchPrice(asset: string): Promise<number | null> {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 5000);
    try {
      const res = await fetch(`https://api.diadata.org/v1/quotation/${asset}`, { headers: { accept: 'application/json' }, signal: ctrl.signal });
      if (!res.ok) return null;
      const data: any = await res.json();
      const price = typeof data?.Price === 'number' ? data.Price : NaN;
      if (!Number.isFinite(price) || price <= 0) return null;
      const quotedAt = typeof data?.Time === 'string' ? Date.parse(data.Time) : NaN;
      if (!Number.isFinite(quotedAt)) return null;
      if (Date.now() - quotedAt > 600_000) return null;
      return price;
    } finally {
      clearTimeout(t);
    }
  } catch {
    return null;
  }
}

async function fetchLivePricesForSeries(allSeries: (typeof SERIES)[number][]): Promise<Map<string, number>> {
  const prices = new Map<string, number>();
  const cryptoIds = [...new Set(allSeries.filter((s) => s.assetClass !== 'stocks').map((s) => s.coingeckoId))];
  const hasStocks = allSeries.some((s) => s.assetClass === 'stocks');
  const [cryptoPrices, stockPrices] = await Promise.all([
    fetchLivePricesCrypto(cryptoIds),
    hasStocks ? fetchLivePricesStocks() : Promise.resolve(new Map<string, number>()),
  ]);
  for (const s of allSeries) {
    if (s.assetClass === 'stocks') continue;
    const price = cryptoPrices.get(s.coingeckoId);
    if (price !== undefined) prices.set(s.asset, price);
  }
  if (hasStocks) {
    for (const s of allSeries) {
      if (s.assetClass !== 'stocks') continue;
      const price = stockPrices.get(s.asset);
      if (price !== undefined) prices.set(s.asset, price);
    }
  }
  // DIA fallback, crypto only, only for assets CoinGecko
  // missed this pass. Each missing asset is one small call,
  // in parallel, so the fallback never blocks the pass.
  const missingCrypto = [...new Set(allSeries.filter((s) => s.assetClass !== 'stocks' && !prices.has(s.asset)).map((s) => s.asset))].filter((a) => DIA_FALLBACK_SYMBOLS.has(a));
  if (missingCrypto.length > 0) {
    const fallback = await Promise.all(missingCrypto.map(async (asset) => ({ asset, price: await diaFetchPrice(asset) })));
    for (const { asset, price } of fallback) {
      if (price !== null) prices.set(asset, price);
    }
  }
  return prices;
}

// First CoinGecko price at or after a unix close time, from the
// market chart range. Returns the price and its timestamp, or
// null when CoinGecko has no point at or after close yet.
async function fetchClosePrice(
  coingeckoId: string,
  closeTs: number,
): Promise<{ priceUsd: number; priceTs: number } | null> {
  // Two ranges, narrow first, then wide. The wide range alone
  // used to be the fix: a 12 minute span (close minus 2m to
  // close plus 10m) returns no points at all for some coins
  // right after close (SOL returned 0 points for 20:28 to
  // 20:40 on 8 Dec 2026), while the same close queried over
  // 20:00 to 20:40 returns the 20:30 point. But at the 21:30
  // UTC close on 8 Dec 2026 the wide range failed the other
  // way: queried at 21:32 it returned points only up to 21:25,
  // while the same close queried from 21:25 or from 21:30
  // returned the 21:30 point, so all five shards skipped all
  // 40 markets as "close price not ready" even though the
  // price existed. CoinGecko's range answer depends on the
  // range start, so one range is never trusted alone: the
  // narrow range (from close) is tried first, the wide range
  // (from 30 minutes before close) second. The first point at
  // or after close is still the price taken either way, so
  // trying both changes nothing about which price settles the
  // market, it only makes the query return the point at all.
  const to = closeTs + 600;
  const narrow = await coingeckoFetch(
    `/coins/${coingeckoId}/market_chart/range?vs_currency=usd&from=${closeTs}&to=${to}`,
  );
  const narrowPoint = firstClosePoint(narrow, closeTs);
  if (narrowPoint) return narrowPoint;
  const wide = await coingeckoFetch(
    `/coins/${coingeckoId}/market_chart/range?vs_currency=usd&from=${closeTs - 1800}&to=${to}`,
  );
  return firstClosePoint(wide, closeTs);
}

// Pick the first point at or after close out of one chart
// response, or null when it has none in [close, close+300].
// Crypto charts return the points under `prices`; the RWA
// chart returns them under `tokenized_prices`, same shape.
function firstClosePoint(
  data: any,
  closeTs: number,
): { priceUsd: number; priceTs: number } | null {
  const prices = Array.isArray(data?.prices) ? data.prices
    : Array.isArray(data?.tokenized_prices) ? data.tokenized_prices : [];
  for (const point of prices) {
    const tsMs = Number(point?.[0]);
    const price = Number(point?.[1]);
    if (!Number.isFinite(tsMs) || !Number.isFinite(price) || price <= 0) continue;
    const ts = Math.floor(tsMs / 1000);
    if (ts >= closeTs && ts <= closeTs + 300) return { priceUsd: price, priceTs: ts };
  }
  return null;
}

// Close price for a tokenized stock from the RWA chart.
// /coins/{id}/market_chart does not exist for RWA ids
// ("coin not found" on the public API, 9 Dec 2026), but
// /rwas/{id}/market_chart?vs_currency=usd&days=1 returns the
// tokenized price history as tokenized_prices, 5 minute
// points, with a point exactly at each close (verified for
// NVDA and AAPL at the 04:00 UTC close, 9 Dec 2026). The
// endpoint needs a paid CoinGecko plan: the public API
// answers 401, so the local keeper (no key) gets null here
// and cannot late-settle stocks. This keeper has the Pro key
// and can. days=1 covers the last 24 hours, so the 6 hour
// late window sits well inside it.
async function fetchClosePriceStockChart(
  coingeckoId: string,
  closeTs: number,
): Promise<{ priceUsd: number; priceTs: number } | null> {
  const data = await coingeckoFetch(`/rwas/${coingeckoId}/market_chart?vs_currency=usd&days=1`);
  return firstClosePoint(data, closeTs);
}

// Shared live-price caches for one settle pass: the RWA list
// for stocks and the bulk /simple/price map for crypto, each
// refetched at most once per 30 seconds, plus the crypto id
// list the bulk call needs.
type SharedPrices = {
  rwa: { atMs: number; map: Map<string, number> } | null;
  crypto: { atMs: number; map: Map<string, number> } | null;
  cryptoIds: string[];
};

// Close price for a tokenized stock. /coins/{id}/market_chart
// does not exist for RWA ids, so the close price is the live
// RWA price read at or just after close, with price_ts set to
// the read time. The program accepts a price whose price_ts is
// at close and no more than 300 seconds after it.
// Past close+300 the live price is no longer the close price,
// so a late close is read off the RWA chart instead, same
// rule as crypto: the first point at or after close,
// price_ts in [close, close+300].
// Shared RWA price cache for one pass: all stock assets read
// the same /rwas/markets list, so one fetch per poll round
// serves every stock asset instead of one fetch per asset per
// poll. Without it, 10 stock assets polling 10 times each fire
// 100 identical fetches at the public CoinGecko API, which
// rate limits, and the close price reads as missing even though
// it exists. That is what missed 18 of 20 stock markets at the
// 21:30 UTC close on 8 Dec 2026. The cache lives 30 seconds,
// so a poll round reuses the last fetch and the next round
// refetches.
async function fetchClosePriceStock(
  symbol: string,
  closeTs: number,
  shared: SharedPrices,
  coingeckoId?: string,
): Promise<{ priceUsd: number; priceTs: number } | null> {
  const now = Math.floor(Date.now() / 1000);
  if (now < closeTs) return null;
  if (now > closeTs + 300) {
    if (!coingeckoId) return null;
    return fetchClosePriceStockChart(coingeckoId, closeTs);
  }
  let prices: Map<string, number> | null = null;
  // Cache reuse needs a fetch made at or after close: a fetch
  // from before close is a pre-close price and must never be
  // served as the close price. An empty fetch is never cached,
  // so the settle wait polls really do refetch.
  if (shared.rwa && shared.rwa.map.size > 0
    && shared.rwa.atMs >= closeTs * 1000
    && Date.now() - shared.rwa.atMs < 30000) {
    prices = shared.rwa.map;
  } else {
    prices = await fetchLivePricesStocks();
    if (prices.size > 0) shared.rwa = { atMs: Date.now(), map: prices };
  }
  const priceUsd = prices.get(symbol);
  if (priceUsd === undefined) return null;
  return { priceUsd, priceTs: closePriceTs(closeTs) };
}

// Close price for a crypto asset, same pattern as stocks: the
// live price read at or just after close, with price_ts set to
// the read time. The program accepts a price whose price_ts is
// at close and no more than 300 seconds after it, so a read in
// the first seconds after close settles the market instead of
// waiting minutes for the chart history to index. Past
// close+300 the live price is no longer the close price, so a
// late close is read off the chart instead, same rule as
// before: the first point at or after close, price_ts in
// [close, close+300]. The chart path stays as the fallback
// for missed closes inside the 6 hour late window.
// Shared crypto price cache for one pass: all crypto assets
// read the same bulk /simple/price call, so one fetch per poll
// round serves every crypto asset instead of one fetch per
// asset per poll. The cache lives 30 seconds, same as the RWA
// cache, so a poll round reuses the last fetch and the next
// round refetches.
async function fetchClosePriceCrypto(
  coingeckoId: string,
  closeTs: number,
  shared: SharedPrices,
): Promise<{ priceUsd: number; priceTs: number } | null> {
  const now = Math.floor(Date.now() / 1000);
  if (now < closeTs) return null;
  if (now > closeTs + 300) {
    return fetchClosePrice(coingeckoId, closeTs);
  }
  let prices: Map<string, number>;
  // Same cache rule as stocks: only a fetch made at or after
  // close may serve as the close price, and an empty fetch is
  // never cached, so the settle wait polls really do refetch.
  if (shared.crypto && shared.crypto.map.size > 0
    && shared.crypto.atMs >= closeTs * 1000
    && Date.now() - shared.crypto.atMs < 30000) {
    prices = shared.crypto.map;
  } else {
    const ids = shared.cryptoIds.length > 0 ? shared.cryptoIds : [coingeckoId];
    prices = await fetchLivePricesCrypto(ids);
    if (prices.size > 0) shared.crypto = { atMs: Date.now(), map: prices };
  }
  const priceUsd = prices.get(coingeckoId);
  if (priceUsd === undefined) return null;
  return { priceUsd, priceTs: closePriceTs(closeTs) };
}

export default async function handler(req: any, res: any): Promise<void> {
  const startedAt = Date.now();
  const timeLeft = (): number => PASS_BUDGET_MS - (Date.now() - startedAt);
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    json(res, 405, { error: 'POST only' });
    return;
  }

  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    json(res, 500, { error: 'Keeper not configured' });
    return;
  }
  const auth = req.headers?.authorization;
  if (auth !== `Bearer ${cronSecret}`) {
    json(res, 401, { error: 'Unauthorized' });
    return;
  }

  const walletSecret = process.env.DEPLOY_WALLET_SECRET;
  if (!walletSecret) {
    json(res, 500, { error: 'Keeper wallet not configured' });
    return;
  }

  // Settle-only mode: ?mode=settle, or POST JSON body
  // {"mode":"settle"}. Anything else is the full create plus
  // settle pass. Same Bearer <redacted> either way.
  let reqMode = '';
  try {
    if (req.query && typeof req.query.mode === 'string') reqMode = req.query.mode;
    if (!reqMode && req.body) {
      const b = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
      if (b && typeof b.mode === 'string') reqMode = b.mode;
    }
  } catch {
    reqMode = '';
  }
  const mode = reqMode === 'settle' ? 'settle' : reqMode === 'create' ? 'create' : reqMode === 'prices' ? 'prices' : 'full';

  // Shard: ?shard=house, or POST JSON body {"shard":"house"}.
  // Same five shards as keeper/recurring.mjs. An unknown shard
  // is a 400, so a mistyped cron-job.org job fails loud
  // instead of silently settling nothing.
  let reqShard = '';
  try {
    if (req.query && typeof req.query.shard === 'string') reqShard = req.query.shard;
    if (!reqShard && req.body) {
      const b = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
      if (b && typeof b.shard === 'string') reqShard = b.shard;
    }
  } catch {
    reqShard = '';
  }
  if (reqShard && !SHARD_NAMES.includes(reqShard)) {
    json(res, 400, { error: `unknown shard ${reqShard}, use one of ${SHARD_NAMES.join(', ')}` });
    return;
  }
  const shard = reqShard;

  const logs: any[] = [];
  const created: any[] = [];
  const resolved: any[] = [];
  const skipped: any[] = [];
  const errors: string[] = [];
  const pending: any[] = [];
  // Visible skip counts, 10 Dec 2026: a partial pass used
  // to read prices=31/40 errors=0, because missing prices
  // and time-budget cuts never reached the summary line.
  // priceNoPrice counts assets with no live price this pass,
  // budgetCut counts assets dropped by the time guard, and
  // closeWindow counts assets skipped because a close just
  // happened. All three print in the [keeper] line.
  let priceNoPrice = 0;
  let budgetCut = 0;
  let closeWindow = 0;
  const log = (obj: any): void => {
    logs.push(obj);
  };

  // Format a getSignatureStatus result.err so the program error
  // code survives in the thrown message: { InstructionError:
  // [0, { Custom: 3 }] } becomes 'custom program error: 0x3'.
  // Without this the 0x3 race check in settlePartition never
  // sees the code, because the old throw discarded result.err.
  const formatTxErr = (err: any): string => {
    if (!err) return '';
    if (typeof err === 'string') return err;
    if (err.InstructionError) {
      const [idx, inner] = err.InstructionError;
      if (inner && typeof inner === 'object' && 'Custom' in inner) {
        return `custom program error: 0x${Number(inner.Custom).toString(16)}`;
      }
      return `InstructionError [${idx}, ${JSON.stringify(inner)}]`;
    }
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  };

  // A send that fails simulation with 'Blockhash not found' is
  // retried with a fresh blockhash. web3.js caches the blockhash
  // for 30 seconds, so one bad blockhash from the RPC fails every
  // send in that window, which is what killed whole rolls. A
  // failed simulation never submits, so the retry cannot double
  // send. Each retry fetches a fresh blockhash, re-signs the same
  // transaction and sends it raw.
  function isBlockhashNotFound(e: any): boolean {
    const msg = String(e && e.message ? e.message : e).toLowerCase();
    return msg.includes('blockhash not found');
  }

  async function sendWithFreshBlockhash(
    connection: Connection,
    tx: Transaction,
    signers: any[],
    label: string,
  ): Promise<string> {
    const latest = await withRpcRetry(
      () => connection.getLatestBlockhash('confirmed'),
      `${label} fresh blockhash`,
    );
    tx.recentBlockhash = latest.blockhash;
    tx.lastValidBlockHeight = latest.lastValidBlockHeight;
    tx.sign(...signers);
    const wire = tx.serialize();
    return withRpcRetry(
      () => connection.sendRawTransaction(wire),
      `${label} send retry`,
    );
  }

  async function sendAndConfirmHttps(
    connection: Connection,
    tx: Transaction,
    signers: any[],
    label: string,
  ): Promise<string> {
    // A send that hits a 429 is retried: Solana dedups a
    // re-sent identical transaction, so a retry is safe.
    let sig: string;
    let lastErr: any = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) {
        await sleep(attempt === 1 ? 1000 : 2000);
        log({ action: 'blockhash retry', label, attempt: attempt + 1, error: String(lastErr && lastErr.message ? lastErr.message : lastErr).slice(0, 200) });
      }
      try {
        sig = attempt === 0
          ? await withRpcRetry(
            () => connection.sendTransaction(tx, signers),
            `${label} send`,
          )
          : await sendWithFreshBlockhash(connection, tx, signers, label);
        break;
      } catch (e: any) {
        if (!isBlockhashNotFound(e) || attempt === 2) throw e;
        lastErr = e;
      }
    }
    const deadline = Math.min(Date.now() + 20_000, startedAt + PASS_BUDGET_MS);
    while (Date.now() < deadline) {
      let status: any = null;
      try {
        status = await connection.getSignatureStatus(sig, { searchTransactionHistory: true });
      } catch {
        // Transient read failure while confirming: wait and
        // poll again instead of failing the transaction.
        await sleep(1000);
        continue;
      }
      const result = status?.value;
      if (result?.confirmationStatus === 'confirmed' || result?.confirmationStatus === 'finalized') {
        if (result.err) throw new Error(`${label} failed on chain: ${formatTxErr(result.err)}`);
        return sig;
      }
      if (result?.err) throw new Error(`${label} failed on chain: ${formatTxErr(result?.err)}`);
      // Poll fast: a 2 second sleep here added up to 2 seconds
      // to every post and every resolve, twice per asset.
      await sleep(400);
    }
    // Sent but not confirmed in budget. The next pass will see
    // the market on chain, so this is pending, not a failure.
    pending.push({ label, signature: sig });
    throw new Error(`${label} sent but not confirmed in time`);
  }

  async function ensureConfig(connection: Connection, keeper: Keypair): Promise<void> {
    const [config] = configPda();
    const info = await withRpcRetry(() => connection.getAccountInfo(config), 'getAccountInfo config');
    if (info) return;
    try {
      const tx = new Transaction().add(createConfigIx(keeper.publicKey));
      const sig = await sendAndConfirmHttps(connection, tx, [keeper], 'create config');
      log({ action: 'config created', signature: sig });
    } catch (e: any) {
      errors.push(`create config failed: ${String(e && e.message ? e.message : e)}`);
    }
  }

  async function postLivePrice(
    connection: Connection,
    keeper: Keypair,
    asset: string,
    priceUsd: number,
  ): Promise<number | null> {
    const priceMicroUsd = Math.round(priceUsd * 1_000_000);
    const priceTs = priceStampSecs();
    try {
      const tx = new Transaction().add(postPriceIx(keeper.publicKey, asset, priceMicroUsd, priceTs));
      const sig = await sendAndConfirmHttps(connection, tx, [keeper], `post price ${asset}`);
      log({ action: 'price posted', asset, priceUsd, priceTs, signature: sig });
    } catch (e: any) {
      errors.push(`post price failed for ${asset}: ${String(e && e.message ? e.message : e)}`);
      return null;
    }
    return priceUsd;
  }

  // Post live prices, one per asset, in parallel. Shared by
  // the create, full and prices-only modes, so all three post
  // the same way. Never post in the first two minutes after
  // a close: a live price posted between the settle keeper's
  // close price post and its resolve would overwrite the
  // close price the resolve reads. Every skip is counted and
  // listed, 10 Dec 2026: the time guard used to drop assets
  // silently, which is how a pass read prices=0/40 errors=0.
  // A failed post is already in errors via postLivePrice; it
  // no longer deletes the asset from the fetched map, because
  // the create phase runs after the price phase now and a
  // failed post must not block a create.
  async function postLivePricesPhase(
    connection: Connection,
    keeper: Keypair,
    assets: string[],
    livePrices: Map<string, number>,
    now: number,
  ): Promise<void> {
    if (now % 1800 < 120) {
      closeWindow += assets.length;
      skipped.push({ asset: 'all', action: 'live price posts skipped, close just happened, settle keeper owns the price accounts right now' });
      log({ action: 'live price posts skipped, close just happened, settle keeper owns the price accounts right now' });
      return;
    }
    await runSharded(assets, SETTLE_CONCURRENCY, async (asset) => {
      if (timeLeft() < 8000) {
        budgetCut++;
        skipped.push({ asset, action: 'time budget cut, price not posted' });
        return;
      }
      const priceUsd = livePrices.get(asset);
      if (priceUsd === undefined) {
        priceNoPrice++;
        skipped.push({ asset, action: 'no live price, price not posted' });
        return;
      }
      await postLivePrice(connection, keeper, asset, priceUsd);
    });
  }

  // Close price for one asset at one close, cached per pass.
  // All durations that close at the same time share one fetch.
  async function fetchClosePriceCached(
    cache: Map<string, { priceUsd: number; priceTs: number }>,
    series: (typeof SERIES)[number],
    closeTs: number,
    shared: SharedPrices,
  ): Promise<{ priceUsd: number; priceTs: number } | null> {
    const key = `${series.asset}:${closeTs}`;
    const hit = cache.get(key);
    if (hit) return hit;
    const close = series.assetClass === 'stocks'
      ? await fetchClosePriceStock(series.asset, closeTs, shared, series.coingeckoId)
      : await fetchClosePriceCrypto(series.coingeckoId, closeTs, shared);
    if (close) cache.set(key, close);
    return close;
  }

  // Batched settle submission, 11 Dec 2026. Measured: one RPC
  // call costs about 150ms, bursts collapse (40 parallel
  // confirmation polls took 4.4 to 8.9 seconds). A fresh roll
  // fired 120 transactions, 160 single reads and per-transaction
  // polling through one free RPC key, median settle 36 to 41
  // seconds. Now one transaction per asset partition carries
  // PostPrice plus its resolves, one blockhash serves the whole
  // pass, confirmation is one batched status poll per wave, and
  // verify is one batched account read. A settle still counts
  // only after the batched verify read shows status 1.
  type SettleContext = {
    blockhash: string | null;
    blockhashAtMs: number;
    blockhashPromise: Promise<string> | null;
    refreshQueue: PublicKey[];
  };
  type PendingSettle = {
    part: { asset: string; series: (typeof SERIES)[number]; list: SettleGroup['list'] };
    close: { priceUsd: number; priceTs: number };
    sig: string;
  };

  function newSettleContext(): SettleContext {
    return { blockhash: null, blockhashAtMs: 0, blockhashPromise: null, refreshQueue: [] };
  }

  async function passBlockhash(
    connection: Connection,
    ctx: SettleContext,
    label: string,
    force = false,
  ): Promise<string> {
    if (!force && ctx.blockhash && Date.now() - ctx.blockhashAtMs < 45000) return ctx.blockhash;
    if (!force && ctx.blockhashPromise) return ctx.blockhashPromise;
    ctx.blockhashPromise = withRpcRetry(
      () => connection.getLatestBlockhash('confirmed'),
      `${label} blockhash`,
    ).then((latest: any) => {
      ctx.blockhash = latest.blockhash;
      ctx.blockhashAtMs = Date.now();
      ctx.blockhashPromise = null;
      return ctx.blockhash as string;
    }).catch((e: any) => {
      ctx.blockhashPromise = null;
      throw e;
    });
    return ctx.blockhashPromise;
  }

  // Send one settle transaction raw on the pass blockhash, no
  // confirmation wait: executeSettle confirms the whole wave in
  // one batched poll. Blockhash not found refreshes the pass
  // blockhash and retries, same guard as sendAndConfirmHttps.
  async function sendSettleTx(
    connection: Connection,
    ctx: SettleContext,
    tx: Transaction,
    keeper: Keypair,
    label: string,
  ): Promise<string> {
    let lastErr: any = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) {
        await sleep(attempt === 1 ? 1000 : 2000);
        log({ action: 'blockhash retry', label, attempt: attempt + 1, error: String(lastErr && lastErr.message ? lastErr.message : lastErr).slice(0, 200) });
      }
      try {
        tx.recentBlockhash = await passBlockhash(connection, ctx, label, attempt > 0);
        tx.feePayer = keeper.publicKey;
        tx.sign(keeper);
        return await withRpcRetry(
          () => connection.sendRawTransaction(tx.serialize()),
          `${label} send`,
        );
      } catch (e: any) {
        if (!isBlockhashNotFound(e) || attempt === 2) throw e;
        lastErr = e;
        ctx.blockhash = null;
      }
    }
    throw lastErr;
  }

  // Confirm many signatures with one getSignatureStatuses poll
  // per interval instead of one polling loop per transaction.
  // Returns a Map of signature to { err } or { unconfirmed }.
  async function confirmSignatures(
    connection: Connection,
    sigs: string[],
  ): Promise<Map<string, { err: any; unconfirmed?: boolean }>> {
    const out = new Map<string, { err: any; unconfirmed?: boolean }>();
    const pendingSigs = new Set(sigs);
    const deadline = Date.now() + 20_000;
    while (pendingSigs.size > 0 && Date.now() < deadline && timeLeft() > 1000) {
      let values: any[] | null = null;
      try {
        const res = await connection.getSignatureStatuses([...pendingSigs], { searchTransactionHistory: true });
        values = res && res.value;
      } catch {
        await sleep(1000);
        continue;
      }
      [...pendingSigs].forEach((sig, i) => {
        const v = values ? values[i] : null;
        if (!v) return;
        if (v.err) {
          out.set(sig, { err: v.err });
          pendingSigs.delete(sig);
        } else if (v.confirmationStatus === 'confirmed' || v.confirmationStatus === 'finalized') {
          out.set(sig, { err: null });
          pendingSigs.delete(sig);
        }
      });
      if (pendingSigs.size > 0) await sleep(400);
    }
    for (const sig of pendingSigs) out.set(sig, { err: null, unconfirmed: true });
    return out;
  }

  type SettleGroup = {
    asset: string;
    closeTs: number;
    list: { series: (typeof SERIES)[number]; marketId: number; closeTs: number; storedSourceId?: string; thresholdUsd?: number }[];
  };

  // Settle every closing market of one asset at one close. One
  // close price is fetched and posted once, then that asset's
  // resolves go out in parallel: resolves only read the price
  // account and write different market accounts, so they do not
  // conflict. A resolve is only counted as settled after an
  // on-chain re-read shows status 1.
  // Settle every closing market of one asset at one close, but
  // partitioned by the source id stored on each market, not the
  // slot asset: LTC and CC markets were created with each other's
  // source id (proved on chain 9 Dec 2026: LTC 1h slot id
  // 255499103 stores "CC", CC 1h slot id 252499103 stores "LTC"),
  // and a market only resolves against the price account for its
  // stored source. Each partition fetches its own stored asset's
  // close price, posts it, then resolves that partition's
  // markets. Markets with no stored source fall back to the slot
  // asset.
  async function settleAsset(
    connection: Connection,
    keeper: Keypair,
    group: SettleGroup,
    closeCache: Map<string, { priceUsd: number; priceTs: number }>,
    shared: SharedPrices,
    seriesByAsset: Map<string, (typeof SERIES)[number]>,
    ctx: SettleContext,
  ): Promise<PendingSettle[]> {
    const { asset, closeTs, list } = group;
    const pendingSettles: PendingSettle[] = [];
    const partitions = new Map<string, { asset: string; series: (typeof SERIES)[number]; list: SettleGroup['list'] }>();
    for (const c of list) {
      const stored = (c.storedSourceId || '').trim() || asset;
      // Never price a stored asset from the slot series: an
      // asset that dropped out of today's Top 20 keeps open
      // markets whose slot now belongs to another asset
      // (AVAX/CC, 12 Dec 2026). Unknown stored asset skips,
      // the local keeper settles it from yesterday's lock.
      const series = seriesByAsset.get(stored) || (stored === asset ? c.series : null);
      if (!series) {
        errors.push(`settle skipped for ${stored} ${c.marketId}: stored asset not in today's lock, slot price refused`);
        continue;
      }
      if (!partitions.has(stored)) partitions.set(stored, { asset: stored, series, list: [] });
      partitions.get(stored)!.list.push(c);
    }
    for (const part of partitions.values()) {
      pendingSettles.push(...await settlePartition(connection, keeper, part, closeTs, closeCache, shared, ctx));
    }
    return pendingSettles;
  }

  // Fallback for one partition when the batched transaction
  // fails: the old per-market path, post once then one resolve
  // transaction per market, so one bad resolve cannot block the
  // rest. Error codes and race handling match the old path: a
  // failure re-reads the market, status 1 counts as settled by
  // the other keeper, only a still-open market is a failure.
  async function settlePartitionFallback(
    connection: Connection,
    keeper: Keypair,
    part: { asset: string; series: (typeof SERIES)[number]; list: SettleGroup['list'] },
    close: { priceUsd: number; priceTs: number },
    ctx: SettleContext,
  ): Promise<void> {
    const { asset, list } = part;
    const priceMicroUsd = Math.round(close.priceUsd * 1_000_000);
    try {
      const postTx = new Transaction().add(postPriceIx(keeper.publicKey, asset, priceMicroUsd, close.priceTs));
      await sendAndConfirmHttps(connection, postTx, [keeper], `post close price ${asset}`);
    } catch (e: any) {
      for (const c of list) errors.push(`settle failed for ${asset} ${c.marketId}: ${String(e && e.message ? e.message : e)}`);
      return;
    }
    await Promise.all(list.map(async (c) => {
      const [market] = marketPda(keeper.publicKey, c.marketId);
      try {
        const resolveTx = new Transaction().add(resolveIx(keeper.publicKey, market, asset));
        const sig = await sendAndConfirmHttps(connection, resolveTx, [keeper], `resolve ${asset}`);
        const info = await withRpcRetry(() => connection.getAccountInfo(market), `verify settle ${asset} ${c.marketId}`);
        const decoded = info ? decodeMarket(info.data) : null;
        if (!decoded || decoded.status !== 1) {
          errors.push(`settle not verified for ${asset} ${c.marketId}: status ${decoded ? decoded.status : null}`);
          return;
        }
        resolved.push({ series: c.series.label, asset, id: c.marketId, signature: sig, priceUsd: close.priceUsd, winningSide: decoded.winningSide });
        log({ action: 'market resolved', asset, id: c.marketId, priceUsd: close.priceUsd, signature: sig });
        ctx.refreshQueue.push(market);
      } catch (e: any) {
        const msg = String(e && e.message ? e.message : e);
        try {
          const verifyInfo = await withRpcRetry(() => connection.getAccountInfo(market), `verify settle failure ${asset} ${c.marketId}`);
          const verifyDecoded = verifyInfo ? decodeMarket(verifyInfo.data) : null;
          if (verifyDecoded && verifyDecoded.status === 1) {
            resolved.push({ series: c.series.label, asset, id: c.marketId, signature: null, priceUsd: close.priceUsd, winningSide: verifyDecoded.winningSide, alreadySettled: true });
            log({ action: 'already settled by the other keeper', asset, id: c.marketId, error: msg, winningSide: verifyDecoded.winningSide });
            return;
          }
        } catch (verifyErr: any) {
          log({ action: 'settle failed, verification read failed', asset, id: c.marketId, error: msg });
        }
        errors.push(`settle failed for ${asset} ${c.marketId}: ${msg}`);
      }
    }));
  }

  // One partition: one stored source at one close. The close
  // price is fetched once, then ONE transaction carries the
  // PostPrice and every Resolve for the partition. Submission
  // only: executeSettle confirms the wave in one batched poll
  // and verifies with one batched read. If submission itself
  // fails, the per-market fallback runs immediately.
  async function settlePartition(
    connection: Connection,
    keeper: Keypair,
    part: { asset: string; series: (typeof SERIES)[number]; list: SettleGroup['list'] },
    closeTs: number,
    closeCache: Map<string, { priceUsd: number; priceTs: number }>,
    shared: SharedPrices,
    ctx: SettleContext,
  ): Promise<PendingSettle[]> {
    const { asset, series, list } = part;
    let close: { priceUsd: number; priceTs: number } | null = null;
    // A late close is historical: the chart either has the
    // point or it never will, so one try, no 10 poll loop. A
    // fresh close polls while CoinGecko indexes it.
    const maxPolls = closeTs < Math.floor(Date.now() / 1000) - SETTLE_WINDOW_SECS ? 1 : SETTLE_WAIT_POLLS;
    for (let i = 0; i < maxPolls; i++) {
      if (timeLeft() < 5000) break;
      close = await fetchClosePriceCached(closeCache, series, closeTs, shared);
      if (close) break;
      await sleep(SETTLE_WAIT_MS);
    }
    if (!close) {
      for (const c of list) skipped.push({ series: c.series.label, asset, id: c.marketId, action: 'close price not ready' });
      return [];
    }
    // Price sanity guard, mirror of keeper/recurring.mjs
    // 12 Dec 2026: a close price more than 20x away from the
    // market threshold is a wrong-asset price, not a market
    // move (AVAX threshold $5.67, CC price $0.069158, 82x
    // away). Skip untouched, never post it, never resolve.
    // Late settle retries, a market that never settles
    // refunds through CancelStale. This keeper stays idle
    // unless switched back on, the guard is code only.
    const insane = list.find((c) => (c.thresholdUsd ?? 0) > 0 && (close.priceUsd > (c.thresholdUsd as number) * 20 || close.priceUsd < (c.thresholdUsd as number) / 20));
    if (insane) {
      log({ action: 'settle skipped, close price sanity guard', asset, id: insane.marketId, priceUsd: close.priceUsd, thresholdUsd: insane.thresholdUsd });
      for (const c of list) skipped.push({ series: c.series.label, asset, id: c.marketId, action: 'close price sanity guard' });
      return [];
    }
    const priceMicroUsd = Math.round(close.priceUsd * 1_000_000);
    const tx = new Transaction().add(postPriceIx(keeper.publicKey, asset, priceMicroUsd, close.priceTs));
    for (const c of list) {
      const [market] = marketPda(keeper.publicKey, c.marketId);
      tx.add(resolveIx(keeper.publicKey, market, asset));
    }
    try {
      const sig = await sendSettleTx(connection, ctx, tx, keeper, `settle ${asset}`);
      return [{ part, close, sig }];
    } catch (e: any) {
      const msg = String(e && e.message ? e.message : e);
      log({ action: 'batched settle submit failed, falling back per market', asset, error: msg });
      await settlePartitionFallback(connection, keeper, part, close, ctx);
      return [];
    }
  }

  // Settle every still-open market that closed inside the
  // 6 hour late window, in parallel shards: house first, then
  // Tier crypto, then stocks. Since the program change of
  // 9 Dec 2026 settlement is judged by price time, so a market
  // that missed its 600 second window is retried on every
  // pass until it settles or ages out. The candidate list is
  // read in batched calls instead of sequential reads, and a
  // failed read never kills the pass: the candidates are
  // reported and the next pass retries inside the window. A
  // market already status 1 is skipped, never settled twice:
  // the re-read below is what makes a retry safe.
  type PreparedSettle = {
    ordered: SettleGroup[];
    shared: SharedPrices;
    closeCache: Map<string, { priceUsd: number; priceTs: number }>;
    seriesByAsset: Map<string, (typeof SERIES)[number]>;
    freshCloseTs: number;
    missingFresh: { series: (typeof SERIES)[number]; marketId: number; closeTs: number }[];
    readFailed: boolean;
  };

  // Prepare half of a settle pass: candidate list, batched
  // account reads, grouping and ordering. Split from execution
  // 11 Dec 2026 so settle mode can do these reads while
  // waiting for the close instead of after it: reading
  // hundreds of candidate accounts after close was the
  // measured 30 to 39 second settlement delay. Candidates are
  // computed as of `now`, which may be the upcoming wake
  // time, so the fresh close is included before it happens.
  // Prices are never fetched here before close:
  // prefetchPrices is only true when `now` is real current
  // time and every candidate close has already happened, and
  // then the bulk price fetch runs in parallel with the
  // account reads.
  async function prepareSettle(
    connection: Connection,
    keeper: Keypair,
    allSeries: (typeof SERIES)[number][],
    now: number,
    shardFilter = '',
    prefetchPrices = false,
  ): Promise<PreparedSettle> {
    const candidates: { series: (typeof SERIES)[number]; marketId: number; closeTs: number }[] = [];
    for (const s of allSeries) {
      // Every close inside the late window, not only the
      // latest epoch. The latest close is floor(now / seconds)
      // * seconds; older closes step back one duration at a
      // time while still inside the window.
      const latestClose = Math.floor(now / s.seconds) * s.seconds;
      for (let closeTs = latestClose; closeTs > now - LATE_SETTLE_WINDOW_SECS; closeTs -= s.seconds) {
        const epoch = closeTs / s.seconds;
        candidates.push({ series: s, marketId: s.baseId + epoch - 1, closeTs });
      }
    }
    // Shard filter: one call settles only its own shard. No
    // shard means the old behaviour, all shards in order.
    const shardCandidates = shardFilter
      ? candidates.filter((c) => shardOfSeries(c.series) === shardFilter)
      : candidates;
    const shared: SharedPrices = { rwa: null, crypto: null, cryptoIds: [...new Set(allSeries.filter((s) => s.assetClass !== 'stocks').map((s) => s.coingeckoId))] };
    const closeCache = new Map<string, { priceUsd: number; priceTs: number }>();
    const seriesByAsset = new Map<string, (typeof SERIES)[number]>(allSeries.map((s) => [s.asset, s] as [string, (typeof SERIES)[number]]));
    const freshCloseTs = shardCandidates.reduce((m, c) => Math.max(m, c.closeTs), 0);
    if (shardCandidates.length === 0) {
      log({ action: 'settle phase, no closing markets in window', shard: shardFilter || 'all' });
      return { ordered: [], shared, closeCache, seriesByAsset, freshCloseTs, missingFresh: [], readFailed: false };
    }
    // Bulk close prices in parallel with the account reads
    // below. Only when every candidate close is already past,
    // so a pre-close fetch can never enter the cache.
    const prefetch = prefetchPrices ? prefetchClosePrices(shared, shardCandidates) : null;
    let infos: (any | null)[] = [];
    try {
      // Batches in parallel, order preserved.
      const batches: typeof shardCandidates[] = [];
      for (let start = 0; start < shardCandidates.length; start += 100) {
        batches.push(shardCandidates.slice(start, start + 100));
      }
      const parts = await Promise.all(batches.map((batch) => withRpcRetry(
        () => connection.getMultipleAccountsInfo(batch.map((c) => marketPda(keeper.publicKey, c.marketId)[0])),
        'getMultipleAccountsInfo',
      )));
      infos = parts.flat();
    } catch (e: any) {
      log({ action: 'settle phase, market read failed', error: String(e && e.message ? e.message : e) });
      for (const c of shardCandidates) errors.push(`settle read failed for ${c.series.asset} ${c.marketId}`);
      if (prefetch) await prefetch;
      return { ordered: [], shared, closeCache, seriesByAsset, freshCloseTs, missingFresh: [], readFailed: true };
    }
    if (prefetch) await prefetch;
    const open: { series: (typeof SERIES)[number]; marketId: number; closeTs: number; storedSourceId: string; thresholdUsd: number }[] = [];
    const missingFresh: { series: (typeof SERIES)[number]; marketId: number; closeTs: number }[] = [];
    shardCandidates.forEach((c, i) => {
      const info = infos[i];
      if (!info) {
        // A fresh-close market read before close may simply
        // not be created yet: execution re-reads these after
        // close instead of skipping them for the whole pass.
        if (c.closeTs === freshCloseTs) missingFresh.push(c);
        else skipped.push({ series: c.series.label, asset: c.series.asset, id: c.marketId, action: 'no market account' });
        return;
      }
      const decoded = decodeMarket(info.data);
      if (decoded.status !== 0) {
        skipped.push({ series: c.series.label, asset: c.series.asset, id: c.marketId, action: 'already settled' });
        return;
      }
      open.push({ ...c, storedSourceId: decoded.sourceId || c.series.asset, thresholdUsd: Number(decoded.thresholdMicroUsd) / 1_000_000 });
    });
    if (open.length === 0 && missingFresh.length === 0) {
      log({ action: 'settle phase, no open closing markets' });
      return { ordered: [], shared, closeCache, seriesByAsset, freshCloseTs, missingFresh, readFailed: false };
    }
    const groups = new Map<string, SettleGroup>();
    for (const c of open) {
      const key = `${c.series.asset}:${c.closeTs}`;
      if (!groups.has(key)) groups.set(key, { asset: c.series.asset, closeTs: c.closeTs, list: [] });
      groups.get(key)!.list.push(c);
    }
    const ordered = [...groups.values()];
    const houseOrder = ['SOL', 'ETH', 'BTC'];
    const rankOf = (g: SettleGroup): number => {
      if (HOUSE_ASSETS.has(g.asset)) return 0;
      return g.list[0].series.assetClass === 'stocks' ? 2 : 1;
    };
    ordered.sort((a, b) => {
      const r = rankOf(a) - rankOf(b);
      if (r !== 0) return r;
      if (rankOf(a) === 0) return houseOrder.indexOf(a.asset) - houseOrder.indexOf(b.asset);
      return 0;
    });
    return { ordered, shared, closeCache, seriesByAsset, freshCloseTs, missingFresh, readFailed: false };
  }

  // Bulk close-price prefetch into the shared cache, crypto
  // and stocks in parallel. Callers only run this once the
  // closes it serves have happened, and the cache guards in
  // fetchClosePriceCrypto and fetchClosePriceStock refuse any
  // fetch stamped before a close, so a pre-close price can
  // never be served as a close price. Empty fetches are not
  // cached, so the settle wait polls still refetch.
  async function prefetchClosePrices(
    shared: SharedPrices,
    candidates: { series: (typeof SERIES)[number] }[],
  ): Promise<void> {
    const needCrypto = candidates.some((c) => c.series.assetClass !== 'stocks');
    const needStocks = candidates.some((c) => c.series.assetClass === 'stocks');
    const jobs: Promise<void>[] = [];
    if (needCrypto && shared.cryptoIds.length > 0) {
      jobs.push(fetchLivePricesCrypto(shared.cryptoIds).then((map) => {
        if (map.size > 0) shared.crypto = { atMs: Date.now(), map };
      }));
    }
    if (needStocks) {
      jobs.push(fetchLivePricesStocks().then((map) => {
        if (map.size > 0) shared.rwa = { atMs: Date.now(), map };
      }));
    }
    await Promise.all(jobs);
  }

  // Execute half of a settle pass: fresh close first, then
  // older late-window closes, newest to oldest. Inside one
  // close the old shard order holds: house, then Tier crypto,
  // then stocks, assets in parallel up to
  // SETTLE_SHARD_CONCURRENCY. Waves by close also keep the
  // one-price-account rule: groups for one asset at different
  // closes never run at the same time, so a later close price
  // post cannot overwrite an earlier one mid-resolve.
  async function executeSettle(
    connection: Connection,
    keeper: Keypair,
    prepared: PreparedSettle,
    shardFilter = '',
  ): Promise<void> {
    const { shared, closeCache, seriesByAsset, freshCloseTs } = prepared;
    let ordered = prepared.ordered;
    if (prepared.readFailed) return;
    // Re-read fresh-close markets that had no account when
    // the candidates were read before close: the create
    // keeper pre-creates them 5 minutes ahead, but a settle
    // pass that prepared early can still race that creation.
    if (prepared.missingFresh.length > 0) {
      let infos: (any | null)[] | null = null;
      try {
        const batches: typeof prepared.missingFresh[] = [];
        for (let start = 0; start < prepared.missingFresh.length; start += 100) {
          batches.push(prepared.missingFresh.slice(start, start + 100));
        }
        const parts = await Promise.all(batches.map((batch) => withRpcRetry(
          () => connection.getMultipleAccountsInfo(batch.map((c) => marketPda(keeper.publicKey, c.marketId)[0])),
          'getMultipleAccountsInfo',
        )));
        infos = parts.flat();
      } catch (e: any) {
        log({ action: 'settle phase, fresh market re-read failed', error: String(e && e.message ? e.message : e) });
      }
      const extra: { series: (typeof SERIES)[number]; marketId: number; closeTs: number; storedSourceId: string; thresholdUsd: number }[] = [];
      prepared.missingFresh.forEach((c, i) => {
        const info = infos ? infos[i] : null;
        if (!info) {
          skipped.push({ series: c.series.label, asset: c.series.asset, id: c.marketId, action: 'no market account' });
          return;
        }
        const decoded = decodeMarket(info.data);
        if (decoded.status !== 0) {
          skipped.push({ series: c.series.label, asset: c.series.asset, id: c.marketId, action: 'already settled' });
          return;
        }
        extra.push({ ...c, storedSourceId: decoded.sourceId || c.series.asset, thresholdUsd: Number(decoded.thresholdMicroUsd) / 1_000_000 });
      });
      if (extra.length > 0) {
        const groups = new Map<string, SettleGroup>(ordered.map((g) => [`${g.asset}:${g.closeTs}`, g] as [string, SettleGroup]));
        for (const c of extra) {
          const key = `${c.series.asset}:${c.closeTs}`;
          if (!groups.has(key)) groups.set(key, { asset: c.series.asset, closeTs: c.closeTs, list: [] });
          groups.get(key)!.list.push(c);
        }
        ordered = [...groups.values()];
      }
    }
    if (ordered.length === 0) return;
    // Close prices for the fresh close, fetched now that it
    // has happened, crypto and stocks in parallel, unless the
    // prepare half already prefetched them after close.
    const freshCandidates = ordered.filter((g) => g.closeTs === freshCloseTs).flatMap((g) => g.list);
    if (freshCandidates.length > 0 && Math.floor(Date.now() / 1000) >= freshCloseTs) {
      await prefetchClosePrices(shared, freshCandidates);
    }
    const houseOrder = ['SOL', 'ETH', 'BTC'];
    const rankOf = (g: SettleGroup): number => {
      if (HOUSE_ASSETS.has(g.asset)) return 0;
      return g.list[0].series.assetClass === 'stocks' ? 2 : 1;
    };
    ordered.sort((a, b) => {
      if (a.closeTs !== b.closeTs) return b.closeTs - a.closeTs;
      const r = rankOf(a) - rankOf(b);
      if (r !== 0) return r;
      if (rankOf(a) === 0) return houseOrder.indexOf(a.asset) - houseOrder.indexOf(b.asset);
      return 0;
    });
    const shardNames = ['house', 'tier crypto', 'stocks'];
    const orderedInShard = shardFilter
      ? ordered.filter((g) => shardOfSeries(g.list[0].series) === shardFilter)
      : ordered;
    const ctx = newSettleContext();
    const closes = [...new Set(orderedInShard.map((g) => g.closeTs))].sort((a, b) => b - a);
    for (const closeTs of closes) {
      for (let shard = 0; shard < 3; shard++) {
        const shardGroups = orderedInShard.filter((g) => g.closeTs === closeTs && rankOf(g) === shard);
        if (shardGroups.length === 0) continue;
        if (timeLeft() < 5000) return;
        const shardName = shardFilter || shardNames[shard];
        log({ action: 'settle shard start', shard: shardName, closeTs, assets: shardGroups.length });
        const assetTasks = shardGroups.map((g) => async () => settleAsset(connection, keeper, g, closeCache, shared, seriesByAsset, ctx));
        const shardResults = await runSharded(assetTasks, SETTLE_SHARD_CONCURRENCY, (task) => task());
        const wavePending: PendingSettle[] = shardResults.flat();
        // Confirm the whole wave in one batched status poll,
        // then verify every market in one batched read. A
        // partition whose transaction failed on chain, timed
        // out, or did not verify falls back to the per-market
        // path for its still-open markets only.
        if (wavePending.length > 0) {
          const confirmations = await confirmSignatures(connection, wavePending.map((p) => p.sig));
          const verifyAddresses = wavePending.flatMap((p) => p.part.list.map((c) => marketPda(keeper.publicKey, c.marketId)[0]));
          let verifyInfos: (any | null)[] | null = null;
          try {
            const batches: PublicKey[][] = [];
            for (let start = 0; start < verifyAddresses.length; start += 100) {
              batches.push(verifyAddresses.slice(start, start + 100));
            }
            const parts = await Promise.all(batches.map((batch) => withRpcRetry(
              () => connection.getMultipleAccountsInfo(batch),
              'getMultipleAccountsInfo',
            )));
            verifyInfos = parts.flat();
          } catch (e: any) {
            log({ action: 'settle verify batch read failed', error: String(e && e.message ? e.message : e) });
          }
          let verifyIdx = 0;
          for (const p of wavePending) {
            const { asset, list } = p.part;
            const conf = confirmations.get(p.sig) || { err: null, unconfirmed: true };
            const stillOpen: SettleGroup['list'] = [];
            for (const c of list) {
              const info = verifyInfos ? verifyInfos[verifyIdx] : null;
              verifyIdx += 1;
              const decoded = info ? decodeMarket(info.data) : null;
              if (decoded && decoded.status === 1) {
                const already = Boolean(conf.err || conf.unconfirmed);
                resolved.push({ series: c.series.label, asset, id: c.marketId, signature: already ? null : p.sig, priceUsd: p.close.priceUsd, winningSide: decoded.winningSide, ...(already ? { alreadySettled: true } : {}) });
                log({ action: already ? 'already settled by the other keeper' : 'market resolved', asset, id: c.marketId, priceUsd: p.close.priceUsd, signature: already ? null : p.sig });
                if (!already) ctx.refreshQueue.push(marketPda(keeper.publicKey, c.marketId)[0]);
              } else {
                stillOpen.push(c);
              }
            }
            if (stillOpen.length > 0) {
              const reason = conf.err
                ? `batched settle failed on chain: ${formatTxErr(conf.err)}`
                : conf.unconfirmed
                  ? 'batched settle sent but not confirmed in time'
                  : 'batched settle confirmed but status not 1 on chain';
              log({ action: 'batched settle fallback', asset, markets: stillOpen.length, error: reason });
              await settlePartitionFallback(connection, keeper, { ...p.part, list: stillOpen }, p.close, ctx);
            }
          }
        }
        log({ action: 'settle shard done', shard: shardName, closeTs });
      }
    }
    // Supabase refreshes run after settlement, in parallel,
    // never inside the per-market settle path: 2 awaited HTTP
    // calls per market stretched the roll. Failures are logged
    // inside the refresh helpers and never block settlement.
    if (ctx.refreshQueue.length > 0 && timeLeft() > 2000) {
      await Promise.all(ctx.refreshQueue.flatMap((market) => [
        refreshSupabaseBets(keeper, market),
        refreshSupabaseMultis(keeper, market),
      ]));
    }
  }

  async function settleClosingMarkets(
    connection: Connection,
    keeper: Keypair,
    allSeries: (typeof SERIES)[number][],
    now: number,
    shardFilter = '',
  ): Promise<void> {
    const prepared = await prepareSettle(connection, keeper, allSeries, now, shardFilter, true);
    await executeSettle(connection, keeper, prepared, shardFilter);
  }

  async function refreshSupabaseBets(keeper: Keypair, marketAddress: PublicKey): Promise<void> {
    try {
      const timeSecs = Math.floor(Date.now() / 1000);
      const message = `Agora sign in\nWallet: ${keeper.publicKey.toBase58()}\nTime: ${timeSecs}`;
      const signature = ed25519.sign(new TextEncoder().encode(message), keeper.secretKey.slice(0, 32));
      const r = await fetch(`${SITE_URL}/api/bets`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'refresh',
          wallet: keeper.publicKey.toBase58(),
          message,
          signature: Buffer.from(signature).toString('base64'),
          market_address: marketAddress.toBase58(),
        }),
      });
      const data = await r.json().catch(() => null);
      log({ action: 'supabase refresh', market: marketAddress.toBase58(), status: r.status, result: data });
    } catch (e: any) {
      log({ action: 'supabase refresh failed', market: marketAddress.toBase58(), error: String(e && e.message ? e.message : e) });
    }
  }

  async function refreshSupabaseMultis(keeper: Keypair, marketAddress: PublicKey): Promise<void> {
    try {
      const timeSecs = Math.floor(Date.now() / 1000);
      const message = `Agora sign in\nWallet: ${keeper.publicKey.toBase58()}\nTime: ${timeSecs}`;
      const signature = ed25519.sign(new TextEncoder().encode(message), keeper.secretKey.slice(0, 32));
      const r = await fetch(`${SITE_URL}/api/multi`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'refresh-keeper',
          wallet: keeper.publicKey.toBase58(),
          message,
          signature: Buffer.from(signature).toString('base64'),
          market_address: marketAddress.toBase58(),
        }),
      });
      const data = await r.json().catch(() => null);
      log({ action: 'supabase multi refresh', market: marketAddress.toBase58(), status: r.status, result: data });
    } catch (e: any) {
      log({ action: 'supabase multi refresh failed', market: marketAddress.toBase58(), error: String(e && e.message ? e.message : e) });
    }
  }

  try {
    const now = Math.floor(Date.now() / 1000);
    // Pass number, one per 5 minutes: the rotation offset for
    // price posts and settle order below, so a different slice
    // of the 160 series goes first on each pass.
    const passIndex = Math.floor(now / 300);
    const rotate = <T,>(list: T[]): T[] => {
      if (list.length === 0) return list;
      const off = passIndex % list.length;
      return [...list.slice(off), ...list.slice(0, off)];
    };
    const connection = new Connection(RPC_URL, 'confirmed');
    const secretBytes = base58Decode(walletSecret.trim());
    if (secretBytes.length !== 64) throw new Error('Keeper wallet secret is not a 64 byte key');
    const keeper = Keypair.fromSecretKey(secretBytes);
    // Startup reads in parallel: balance, chain clock and the
    // Top 20 lock load used to run one after another before
    // the first settle, seconds of the settlement delay.
    const lockPromise = (async () => {
      let lock = await fetchTop20Lock();
      let lockSource = 'top20';
      if (!lock) {
        lock = await buildLockFromCoinGecko();
        lockSource = 'coingecko';
      }
      return { lock, lockSource };
    })();
    lockPromise.catch(() => {});
    const [balance, chainOffset] = await Promise.all([
      withRpcRetry(() => connection.getBalance(keeper.publicKey), 'getBalance deploy wallet'),
      measureChainOffset(connection),
    ]);
    log({ keeper: keeper.publicKey.toBase58(), balanceLamports: balance, balanceSol: balance / 1e9, now });
    log({ action: 'chain clock measured', offsetSecs: chainOffset });

    // The full series for this pass: the old 12 plus four
    // series per Top 20 member that is not SOL, ETH or BTC,
    // 30m, 1h, 4h and 1d, 160 series in all. When the lock
    // cannot be built at all, the pass still runs the old 12,
    // so SOL, ETH and BTC markets never stop on a lock outage.
    // A 25 second pass cannot post 40 prices and create 160
    // markets at once, so each pass does what fits in budget
    // and the next pass continues: market ids are deterministic
    // and creation checks existence first. With 160 series the
    // order rotates per pass, see below, so the tail of the
    // list is not starved every pass by the same head.
    let allSeries: (typeof SERIES)[number][] = SERIES;
    {
      const { lock, lockSource } = await lockPromise;
      if (!lock) {
        log({ action: 'top20 lock unavailable, running old 12 series only' });
      } else {
        const tier = buildTierSeries(lock.crypto, lock.stocks);
        log({ action: 'top20 lock loaded', source: lockSource, crypto: lock.crypto.length, stocks: lock.stocks.length, tierSeries: tier.length });
        allSeries = [...SERIES, ...tier];
      }
    }

    if (mode === 'prices') {
      // Prices-only pass, 10 Dec 2026: one minute cadence.
      // No settle, no creates, no config. Fetches the lock's
      // assets and posts a fresh price for each, so the price
      // accounts stay under 60 seconds old between passes.
      const livePrices = await fetchLivePricesForSeries(allSeries);
      const uniqueAssets = [...new Set(allSeries.map((s) => s.asset))];
      await postLivePricesPhase(connection, keeper, rotate(uniqueAssets), livePrices, now);
    } else if (mode === 'settle') {
      // Settle-only pass. No creation, no live price fetch beyond
      // the close price. It settles every still-open market
      // inside the 6 hour late window, not only just-closed
      // ones: the caller can start late, and since the program
      // change of 9 Dec 2026 settlement is judged by price
      // time, the late window is the real bound. A missed roll
      // is retried on the next passes until it settles or ages
      // out. The caller may start a few seconds early: if the
      // next close is less than 10 seconds away, wait until 2
      // seconds after it, so the pass settles the market that
      // just closed instead of no-op-ing on the previous one.
      let settleNow = now;
      {
        let nextClose = Infinity;
        for (const s of allSeries) {
          const epoch = Math.floor(now / s.seconds);
          const close = (epoch + 1) * s.seconds;
          if (close < nextClose) nextClose = close;
        }
        if (nextClose - now < 10 && nextClose - now > 0) {
          // Candidate reads happen now, while waiting, not
          // after the close: they were the measured
          // settlement delay. Candidates are computed as of
          // the wake time so the fresh close is included. No
          // prices are fetched before close; execution
          // fetches them after waking, and the race guard in
          // settlePartition re-reads each market right before
          // resolving.
          await ensureConfig(connection, keeper);
          const prepared = await prepareSettle(connection, keeper, allSeries, nextClose, shard, false);
          await sleep(Math.max(0, nextClose * 1000 - Date.now()));
          await executeSettle(connection, keeper, prepared, shard);
          settleNow = -1;
        }
      }
      if (settleNow >= 0) {
        await ensureConfig(connection, keeper);
        await settleClosingMarkets(connection, keeper, allSeries, settleNow, shard);
      }
    } else {
      // Full pass, 8 Dec 2026, and create-only pass: settle
      // first, post live prices second, create third, except
      // create mode never settles. Prices moved before creates
      // on 10 Dec 2026: the create phase used to eat the 25
      // second budget first, so a create-heavy pass dropped
      // every price silently. Prices first means a create-heavy
      // pass can only starve creates, and the next pass
      // retries them. At the 20:00 UTC triple roll the old
      // order (post, create, settle) settled only 49 of 120
      // closing markets before the 600 second window closed.
      // The two modes are separate keepers: a create failure
      // can never block a settle, and a settle failure can
      // never block a create, because they never run in the
      // same invocation.
      await ensureConfig(connection, keeper);
      if (mode !== 'create') {
        await settleClosingMarkets(connection, keeper, allSeries, now, shard);
      }
      const livePrices = await fetchLivePricesForSeries(allSeries);
      // Post live prices before creates, see above. Rotated
      // per pass, 8 Dec 2026: with 40 assets and a 25 second
      // budget a pass posts about 10 prices, so a fixed order
      // would re-post the same first assets every pass and
      // starve the rest.
      const uniqueAssets = [...new Set(allSeries.map((s) => s.asset))];
      await postLivePricesPhase(connection, keeper, rotate(uniqueAssets), livePrices, now);
      // Existence check for every current market and every next
      // short market near close, in batched reads: 160
      // sequential getAccountInfo calls do not fit the 25 second
      // budget and would starve the tail series every pass.
      // getMultipleAccountsInfo takes 100 per call, so the whole
      // check is two calls. web3.js 1.x names it
      // getMultipleAccountsInfo; the 2.x name getMultipleAccounts
      // does not exist here.
      const checkList: { kind: string; series: (typeof SERIES)[number]; marketId: number; closeTs: number; address: PublicKey }[] = [];
      for (const s of allSeries) {
        const epoch = Math.floor(now / s.seconds);
        checkList.push({ kind: 'current', series: s, marketId: s.baseId + epoch, closeTs: (epoch + 1) * s.seconds, address: marketPda(keeper.publicKey, s.baseId + epoch)[0] });
        // Pre-create: the next 30m, 1h and 4h market, when the
        // current epoch closes within 5 minutes. At close the
        // pass then only has to settle. 1d is never pre-created.
        if (s.seconds <= 14400 && (epoch + 1) * s.seconds - now <= PRECREATE_SECS
          && !precreateCrossesLockDay(now, (epoch + 1) * s.seconds)) {
          checkList.push({ kind: 'precreate', series: s, marketId: s.baseId + epoch + 1, closeTs: (epoch + 2) * s.seconds, address: marketPda(keeper.publicKey, s.baseId + epoch + 1)[0] });
        }
      }
      const existing = new Set<string>();
      let readFailed = false;
      try {
        // Batches in parallel.
        const batches: typeof checkList[] = [];
        for (let start = 0; start < checkList.length; start += 100) {
          batches.push(checkList.slice(start, start + 100));
        }
        await Promise.all(batches.map(async (batch) => {
          const infos = await withRpcRetry(
            () => connection.getMultipleAccountsInfo(batch.map((m) => m.address)),
            'getMultipleAccountsInfo',
          );
          infos.forEach((info, i) => {
            if (!info) return;
            existing.add(batch[i].address.toBase58());
            const m = decodeMarket(info.data);
            if (!slotMarketMatchesAsset(m.sourceId, batch[i].series.asset)) {
              skipped.push({ series: batch[i].series.label, asset: batch[i].series.asset, id: batch[i].marketId, action: `slot market belongs to ${m.sourceId}, lock reorder, no market for this asset this epoch` });
            }
          });
        }));
      } catch (e: any) {
        // A failed existence read must never turn into blind
        // creates: without the read every market looks missing.
        // Skip creates this pass; the next create pass retries.
        readFailed = true;
        errors.push(`create phase skipped, market existence read failed: ${String(e && e.message ? e.message : e)}`);
      }
      if (!readFailed) {
        const createJobs = checkList.filter((c) => {
          if (existing.has(c.address.toBase58())) return false;
          if (c.kind === 'current' && c.closeTs <= now + 600) return false;
          if (livePrices.get(c.series.asset) === undefined) {
            skipped.push({ series: c.series.label, asset: c.series.asset, id: c.marketId, action: 'no live price, market not created' });
            return false;
          }
          return true;
        });
        // Creates are independent accounts, so they run in
        // parallel, house first, then Tier crypto, then stocks.
        const createRank = (c: { series: (typeof SERIES)[number] }): number => {
          if (HOUSE_ASSETS.has(c.series.asset)) return 0;
          return c.series.assetClass === 'stocks' ? 2 : 1;
        };
        createJobs.sort((a, b) => createRank(a) - createRank(b));
        await runSharded(createJobs, SETTLE_CONCURRENCY, async (c) => {
          if (timeLeft() < 8000) {
            budgetCut++;
            skipped.push({ series: c.series.label, asset: c.series.asset, id: c.marketId, action: 'time budget cut, market not created' });
            return;
          }
          const s = c.series;
          const priceUsd = livePrices.get(s.asset)!;
          const threshold = thresholdForAsset(s.asset, priceUsd);
          const thresholdMicroUsd = BigInt(Math.round(threshold * 1_000_000));
          const question = `Will ${s.asset} close above $${thresholdTextForAsset(s.asset, threshold)} in ${s.label}?`;
          // Race guard: the local keeper creates the same
          // markets on the same schedule. Re-check existence
          // right before sending, so a market the other keeper
          // just made is skipped instead of failing with 0xf.
          // If the re-check read itself fails, proceed with the
          // create; the failure path below re-reads and sorts
          // the race from a real failure.
          try {
            const already = await withRpcRetry(() => connection.getAccountInfo(c.address), `re-check ${s.asset} ${c.marketId}`);
            if (already) {
              const alreadyMarket = decodeMarket(already.data);
              if (!slotMarketMatchesAsset(alreadyMarket.sourceId, s.asset)) {
                skipped.push({ series: s.label, asset: s.asset, id: c.marketId, action: `slot market belongs to ${alreadyMarket.sourceId}, lock reorder, not created for this asset` });
                return;
              }
              created.push({ series: s.label, asset: s.asset, id: c.marketId, signature: null, threshold, precreated: c.kind === 'precreate', alreadyCreated: true });
              log({ action: 'already created by the other keeper', asset: s.asset, id: c.marketId });
              return;
            }
          } catch (recheckErr: any) {
            log({ action: 'existence re-check failed, proceeding with create', asset: s.asset, id: c.marketId, error: String(recheckErr && recheckErr.message ? recheckErr.message : recheckErr) });
          }
          try {
            const tx = new Transaction().add(
              createMarketIx(keeper.publicKey, c.marketId, question, thresholdMicroUsd, c.closeTs, s.mode, s.sigmaBps ?? 0, s.asset),
            );
            const sig = await sendAndConfirmHttps(connection, tx, [keeper], `create ${s.asset} ${s.label}`);
            created.push({ series: s.label, asset: s.asset, id: c.marketId, signature: sig, threshold, precreated: c.kind === 'precreate' });
            log({ action: c.kind === 'precreate' ? 'market pre-created' : 'market created', asset: s.asset, id: c.marketId, threshold, signature: sig });
          } catch (e: any) {
            // The other keeper may have created the market
            // between the re-check and the send. Re-read the
            // market PDA: if it exists now this was the race,
            // not a failure. Only count a real failure when the
            // market still does not exist.
            let existsNow = null;
            try {
              existsNow = await withRpcRetry(() => connection.getAccountInfo(c.address), `verify create failure ${s.asset} ${c.marketId}`);
            } catch (verifyErr: any) {
              log({ action: 'create failed, verification read failed', asset: s.asset, id: c.marketId, error: String(e && e.message ? e.message : e) });
            }
            if (existsNow) {
              const existsMarket = decodeMarket(existsNow.data);
              if (!slotMarketMatchesAsset(existsMarket.sourceId, s.asset)) {
                skipped.push({ series: s.label, asset: s.asset, id: c.marketId, action: `slot market belongs to ${existsMarket.sourceId}, lock reorder, not created for this asset` });
                return;
              }
              created.push({ series: s.label, asset: s.asset, id: c.marketId, signature: null, threshold, precreated: c.kind === 'precreate', alreadyCreated: true });
              log({ action: 'already created by the other keeper', asset: s.asset, id: c.marketId, error: String(e && e.message ? e.message : e) });
              return;
            }
            errors.push(`create failed for ${s.asset} ${s.label}: ${String(e && e.message ? e.message : e)}`);
          }
        });
      }
    }
  } catch (e: any) {
    errors.push(String(e && e.message ? e.message : e));
  }

  // Vercel runtime logs carry no keeper output unless we
  // console.log: one line per pass, counts only, no secrets,
  // so the Vercel side of a pass can be proven from Vercel.
  const pricesPosted = logs.filter((l) => l.action === 'price posted').length;
  const errorCodes: Record<string, number> = {};
  for (const err of errors) {
    const m = err.match(/0x[0-9a-fA-F]+/);
    const code = m ? m[0] : 'other';
    errorCodes[code] = (errorCodes[code] || 0) + 1;
  }
  console.log(`[keeper] mode=${mode} shard=${shard || 'all'} created=${created.length} resolved=${resolved.length} skipped=${skipped.length} prices=${pricesPosted}/40 priceNoPrice=${priceNoPrice} budgetCut=${budgetCut} closeWindow=${closeWindow} errors=${errors.length} errorCodes=${JSON.stringify(errorCodes)}`);

  json(res, 200, { ok: errors.length === 0, mode, shard: shard || 'all', created, resolved, skipped, errors, pending, logs });
}
