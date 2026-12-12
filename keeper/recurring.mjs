import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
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
import { droppedMembers, settleSeriesForStored, closePriceInsane, slotMarketMatchesAsset, precreateCrossesLockDay } from './lock-rollover.mjs';

// Agora recurring market keeper, devnet only, no real money.
// Prices come from CoinGecko, never from an on-chain oracle.
// The keeper fetches CoinGecko prices off chain and posts them
// on chain with the PostPrice instruction, signed by the keeper
// wallet. Bets, cash outs and resolves read those posted price
// accounts, so a bettor cannot price their own bet. Settlement
// uses the CoinGecko price at close: the keeper fetches the
// market chart range around close, takes the first price at or
// after close, posts it, then calls Resolve. The program only
// accepts a price whose price_ts is at close and no more than
// 300 seconds after it, so the keeper cannot pick a later,
// more favourable price.
//
// Id layout, per series:
//   House odds, mode 1: 30m base 5000000, 1h base 6000000,
//   4h base 7000000, 1d base 8000000.
//   id = base + floor(now / duration)
//   close = (epoch + 1) * duration
//   question = Will SOL close above $X in 30m / 1h / 4h / 1d?
//   threshold X = live CoinGecko price at creation, rounded by price
//   size so a sub-dollar asset keeps a fair threshold.
//
// Run: npm run dry (no transactions) or npm start (one pass, then exit).
// Schedule it every 5 minutes. Each market costs rent for the market
// account plus the vault token account, measured 0.00197 SOL per
// market on 8 Dec 2026 (market 1212825 plus vault 754475 lamports),
// not the 0.005 SOL the old comment claimed. At 160 series that is
// 3160 new markets a day, about 6.2 SOL a day of rent, and the
// program has no close instruction, so rent is never reclaimed:
// the keeper wallet needs a devnet faucet top-up about every day
// and a half at the 9.28 SOL balance, or the program needs a close
// instruction first. That is an operations cost, not a reason to
// create fewer markets: the pass itself is what must keep up.
//
// Settle-only mode: node keeper/recurring.mjs --settle-only [--dry-run].
// A dedicated pass that runs in the first seconds after a close.
// It never creates markets, and it settles every still-open
// market that closed inside the 6 hour late window, not only
// the ones that closed in the last 45 seconds: agent start
// latency can pass 45 seconds, and since the program change of
// 9 Dec 2026 settlement is judged by price time, so the late
// window is the real bound. Same shape as the Vercel
// api/keeper.ts ?mode=settle pass: fetch one close price per
// asset, post it, send every Resolve for that asset at once.
// Sharded since 8 Dec 2026: --shard=house, crypto-a, crypto-b,
// stocks-a or stocks-b settles only that shard, so five
// separate jobs settle the roll in parallel. Without --shard
// the pass settles all shards in order, house first, for
// manual use.
//
// Two separate keepers, not one pass doing everything.
//   Settle keeper: node keeper/recurring.mjs --settle-only.
//   Runs at :00 and :30, ahead of anything else. It never
//   creates markets. It settles every still-open market that
//   closed inside the 6 hour late window, not only the last
//   600 seconds, so a missed roll is retried on the next
//   passes until it settles or ages out. Sharded since 8 Dec 2026:
//   five separate jobs, one per shard (--shard=house,
//   crypto-a, crypto-b, stocks-a, stocks-b), run in parallel,
//   each settling only its own markets. Without --shard the
//   pass still settles all shards in order, house first, then
//   Tier crypto, then stocks, for manual use.
//   Create keeper: node keeper/recurring.mjs --create-only.
//   Runs every 5 minutes, offset 3 minutes after the half
//   hour, so it never starts on a close. It creates the current
//   markets, pre-creates the next 30m, 1h and 4h markets 5
//   minutes before close, and posts live prices. It never
//   settles, so a create failure can never block a settle and
//   a settle failure can never block a create: they run in
//   separate processes on separate crons. Each keeper catches
//   its own errors per market and retries every RPC call, so
//   one fetch failure never kills a pass, the bug that killed
//   the 21:16, 21:21 and 21:26 WAT passes three in a row.
//   The full pass (no flag) still runs both in order for manual
//   use, but no cron runs it. The Vercel keeper is the same
//   split in api/keeper.ts (?mode=settle, ?mode=create), so the
//   local and Vercel keepers are separate fallbacks for each
//   other: if the local settle keeper fails, the Vercel settle
//   job still settles, and if the local create keeper fails,
//   the Vercel create job still creates.
//   One shared-account rule: the create keeper never posts a
//   live price in the first two minutes after a close, so a
//   live price can never overwrite a close price the settle
//   keeper is about to resolve against.
//
// Helius RPC, 11 Dec 2026: the keeper uses the new Helius key (second
// free account, created 10 Dec, connected 11 Dec as custom.helius)
// through the Secure Vault surrogate. At startup it asks authd for a
// fresh surrogate via keeper/get-helius-surrogate.py and uses that as
// the api-key; Sentinel swaps the surrogate for the real key on the
// outbound request, so the real key never sits in a file, an env var
// or a log. If the surrogate fetch fails, it falls back to
// HELIUS_API_KEY from the environment or
// hidden_files/helius-rpc-url.txt (the old Gerda-2 key), and without
// either it falls back to the public devnet RPC. The Vercel keeper
// cannot use the surrogate (no authd on Vercel), so api/keeper.ts
// still reads HELIUS_API_KEY from Vercel env vars, and the two
// keepers now use different keys by design. Never paste a key into
// any file to work around this; the surrogate is the route.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
function heliusSurrogate() {
  try {
    const out = execFileSync('python3', [path.join(__dirname, 'get-helius-surrogate.py')], { encoding: 'utf8', timeout: 10000 }).trim();
    return out.startsWith('hsurr:') ? out : '';
  } catch { return ''; }
}
const HELIUS_API_KEY = heliusSurrogate() || process.env.HELIUS_API_KEY || (() => {
  try {
    const p = path.join(__dirname, '..', 'hidden_files', 'helius-rpc-url.txt');
    return fs.readFileSync(p, 'utf8').trim();
  } catch { return ''; }
})();
const RPC_URL = HELIUS_API_KEY
  ? `https://devnet.helius-rpc.com/?api-key=${encodeURIComponent(HELIUS_API_KEY)}`
  : 'https://api.devnet.solana.com';
const RPC_URL_FALLBACK = 'https://api.devnet.solana.com';
const PROGRAM_ID = new PublicKey('8zZ8mgcMB2dQt4dJPBxRNEoFxk9pCByC4vvjaDhQM1A2');
const USDC_MINT = new PublicKey('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
const SETTLE_WINDOW_SECS = 600;
// Late settlement, 9 Dec 2026: the program now judges
// settlement by price time, not wall clock (commit 83e45255,
// deploy tx 2vxGZE5qzqHxRGMTWPoQ3LxtMTGaGrEVcKKWody58BQfRgZTSKgvvL9ThuJ86tE3ryiWkn7Zet7MX6Wfh3915efQ).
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
// The CoinGecko key comes from COINGECKO_API_KEY in the
// environment, or from hidden_files/coingecko-api-key.txt, same
// pattern as the Helius key, mode 600, never in GitHub, never
// logged. Without it the keeper falls back to the public
// CoinGecko API, which is rate limited but needs no key.
const COINGECKO_API_KEY = process.env.COINGECKO_API_KEY || (() => {
  try {
    const p = path.join(__dirname, '..', 'hidden_files', 'coingecko-api-key.txt');
    return fs.readFileSync(p, 'utf8').trim();
  } catch { return ''; }
})();
const COINGECKO_PRO_BASE = 'https://pro-api.coingecko.com/api/v3';
const COINGECKO_PUBLIC_BASE = 'https://api.coingecko.com/api/v3';
const SITE_URL = process.env.AGORA_API_BASE || 'https://regcmnrlrohjnwquatgd.supabase.co/functions/v1/agora-api';
const SETTLE_WAIT_POLLS = 10;
const SETTLE_WAIT_MS = 2000;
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
// only has to settle. 1d is never pre-created: it rolls once a
// day and its create cost is one market per asset.
const PRECREATE_SECS = 300;
const HOUSE_ASSETS = new Set(['SOL', 'ETH', 'BTC']);
const KEYPAIR_PATH = path.join(__dirname, '..', 'hidden_files', 'agora-wallet.json');

// Retry a single RPC call on 429 or a transient fetch failure,
// with growing backoff. The public devnet RPC rate limits under
// parallel load, and one 429 must never kill a pass.
async function withRpcRetry(fn, label, attempts = 5) {
  let delayMs = 500;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      const msg = String(e && e.message ? e.message : e);
      const retryable = msg.includes('429') || msg.includes('fetch failed')
        || msg.includes('Too Many Requests') || msg.includes('ECONNRESET')
        || msg.includes('timed out') || msg.includes('ETIMEDOUT');
      if (!retryable || i === attempts - 1) throw e;
      log({ action: 'rpc retry', label, attempt: i + 1, error: msg.slice(0, 200) });
      await sleep(delayMs);
      delayMs = Math.min(delayMs * 2, 8000);
    }
  }
}

// Batched account reads, 100 per call, each call retried.
// web3.js 1.x names this getMultipleAccountsInfo; the 2.x
// name getMultipleAccounts does not exist here and throws.
async function getMultipleAccountsSafe(connection, addresses) {
  // Batches run in parallel, order preserved: the settle
  // candidate read is up to 9 batches and running them one
  // after another put seconds between close and first resolve.
  const batches = [];
  for (let start = 0; start < addresses.length; start += 100) {
    batches.push(addresses.slice(start, start + 100));
  }
  const parts = await Promise.all(batches.map((batch) => withRpcRetry(
    () => connection.getMultipleAccountsInfo(batch),
    'getMultipleAccountsInfo',
  )));
  return parts.flat();
}

// Run items through fn with at most concurrency workers in
// flight. Workers take the next item when they finish, so a
// slow asset never blocks the rest of its shard.
async function runSharded(items, concurrency, fn) {
  const results = [];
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

function log(obj) {
  console.log(JSON.stringify({ at: new Date().toISOString(), ...obj }));
}

// Chain clock: the program rejects a price whose price_ts is
// ahead of the chain clock (0xe PostedPriceTimestampOutOfRange),
// and the keeper wall clock drifts ahead of the chain clock by
// a few seconds, so a few live price posts fail every pass. The
// chain time is read once per pass from the latest block, and
// the offset against the wall clock is applied to every price
// stamp in the pass. A pass takes seconds and the offset drifts
// slowly, so one read per pass is enough. If the read fails,
// the offset stays 0 and the pass stamps with the wall clock
// as before. The measured offset is biased a couple of seconds
// toward the past (the block was produced before it was read),
// which is the safe direction: a stamp can never be ahead.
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
async function measureChainOffset(connection) {
  chainOffsetSecs = 0;
  try {
    const slot = await withRpcRetry(() => connection.getSlot('confirmed'), 'getSlot chain clock', 3);
    for (let s = slot; s > slot - 5; s -= 1) {
      const t = await withRpcRetry(() => connection.getBlockTime(s), 'getBlockTime chain clock', 3);
      if (t !== null && t !== undefined) {
        chainOffsetSecs = t - Math.floor(Date.now() / 1000);
        log({ action: 'chain clock measured', slot: s, chainTime: t, offsetSecs: chainOffsetSecs });
        return;
      }
    }
    log({ action: 'chain clock unreadable, keeping wall clock' });
  } catch (e) {
    log({ action: 'chain clock read failed, keeping wall clock', error: String(e && e.message ? e.message : e) });
  }
}
// Chain now: the wall clock shifted by the measured offset.
// When the keeper clock runs ahead of the chain, this is the
// chain time; when it runs behind, the wall time is already in
// the past, so the stamp is the wall time.
function chainNowSecs() {
  return Math.floor(Date.now() / 1000) + chainOffsetSecs;
}
// Price stamp: the chain now, 10 seconds back, so the bank
// the RPC simulates against never sees a future timestamp even
// when it lags the tip by a few seconds. Still fresh: live
// prices are good for 300 seconds for cash out and 600 for
// betting, so 10 seconds costs nothing.
const CHAIN_CLOCK_MARGIN_SECS = 10;
function priceStampSecs() {
  return chainNowSecs() - CHAIN_CLOCK_MARGIN_SECS;
}
// Close price stamp: the chain time of the read, kept inside
// the settlement window [close, close+300] the program
// accepts. A read in the first seconds after close stamps at
// the chain time of the read, never before close and never
// past close+300.
function closePriceTs(closeTs) {
  return Math.max(closeTs, Math.min(priceStampSecs(), closeTs + 300));
}

// ETH series, same ranges as the program,
// source_id_for_market_id in state.rs. BTC series: BTC bases
// 25000000 to 28000000. One shared pool for all three assets.
// Rounding is 2 decimals for ETH, same as SOL, whole dollars
// for BTC. Every series is house odds, mode 1.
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

// Threshold is the exact live price in micro USD, no rounding
// by size. Rounding put DOGE at $0.0469 against a $0.05
// threshold and hid the exact price on small markets.
function thresholdForAsset(asset, priceUsd) {
  return Math.max(1, Math.round(priceUsd * 1_000_000)) / 1_000_000;
}

// Tier series, 8 Dec 2026: all four durations per Top 20 member
// that is not already on chain as SOL, ETH or BTC. The list
// comes from /api/top20 at run time, crypto 0 to 19 then stocks
// 20 to 39, never a fixed list of names. A symbol that drops out
// of the top 20 gets no market, a new one gets one, no code
// change, no redeploy. The 1d base is 100000000 plus the combined
// lock index times 1000000, unchanged since 8 Dec, so the 1d
// markets already live keep the same market id. The short
// durations live in a fresh region, 200000000 and up, three
// million blocks per lock index, one million block per duration:
// slot 0 is 30m, slot 1 is 1h, slot 2 is 4h. A fresh region,
// not the 100000000 region, because the 1d bases already occupy
// 100000000 to 139000000 and reusing them would collide with a
// live 1d market. Same rule as frontend/src/lib/recurring.ts,
// keep the three in sync. Sigma at creation is 150 bps for
// crypto, 60 bps for stocks, both inside the program clamp of
// 50 to 200. The daily list decides WHICH 40 assets are tradable
// that day, the four durations decide HOW LONG each market runs.
const TIER_BASE = 100_000_000;
const TIER_SHORT_BASE = 200_000_000;

function tierSeriesForMember(member, combinedIndex) {
  const isStock = combinedIndex >= 20;
  const sigmaBps = isStock ? 60 : 150;
  const assetClass = isStock ? 'stocks' : 'crypto';
  const short = (label, seconds, slot) => ({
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

function buildTierSeries(lockCrypto, lockStocks) {
  const out = [];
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
// shard only, so five separate processes settle the roll in
// parallel instead of one process working through house, then
// Tier crypto, then stocks in order. The 21:00 UTC roll took
// 3m10s in one process; the shards run at the same time, so
// the roll finishes when the slowest shard finishes, not when
// all three add up. House is smallest and fastest, like Gerda:
// SOL, ETH, BTC only, 3 assets, 12 series. Tier crypto splits
// in two by lock index, stocks splits in two by lock index.
// The split is derived from the series base id, never from a
// fixed list of names: a short series lives at
// TIER_SHORT_BASE + combinedIndex * 3M + slot * 1M and a 1d
// series at TIER_BASE + combinedIndex * 1M, so the combined
// lock index falls out of the base id, and the shard follows
// the lock. Crypto combined indices 0 to 9 settle as
// crypto-a, 10 to 19 as crypto-b; stocks 20 to 29 as
// stocks-a, 30 to 39 as stocks-b. On the 8 Dec lock that is
// crypto-a 7 assets (BNB, XRP, TRX, HYPE, ZEC, LEO, DOGE),
// crypto-b 10 assets, stocks-a 10, stocks-b 10. Every series
// belongs to exactly one shard, none is missed and none is
// settled twice by two shards. A shard call is
// node recurring.mjs --once --settle-only --shard=house, and
// the Vercel keeper takes the same shard as
// ?mode=settle&shard=house.
const SHARD_NAMES = ['house', 'crypto-a', 'crypto-b', 'stocks-a', 'stocks-b'];

function shardOfSeries(series) {
  if (HOUSE_ASSETS.has(series.asset)) return 'house';
  let combinedIndex = null;
  if (series.baseId >= TIER_SHORT_BASE) {
    combinedIndex = Math.floor((series.baseId - TIER_SHORT_BASE) / 3_000_000);
  } else if (series.baseId >= TIER_BASE) {
    combinedIndex = Math.floor((series.baseId - TIER_BASE) / 1_000_000);
  }
  if (combinedIndex === null || combinedIndex < 0 || combinedIndex > 39) {
    // Unknown layout: fall back to asset class so the series
    // still lands in exactly one shard, never dropped.
    return series.assetClass === 'stocks' ? 'stocks-b' : 'crypto-b';
  }
  if (combinedIndex < 20) return combinedIndex < 10 ? 'crypto-a' : 'crypto-b';
  return combinedIndex < 30 ? 'stocks-a' : 'stocks-b';
}

function parseShardArg(argv) {
  for (const arg of argv) {
    if (arg.startsWith('--shard=')) return arg.slice('--shard='.length);
  }
  return '';
}

// The Top 20 lock, from the site endpoint, crypto then stocks.
// Returns { crypto, stocks } member lists, or null when the
// endpoint is down, so the caller can fall back to building
// the list straight from CoinGecko.
function lagosDateString(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

async function fetchTop20Lock(date = '') {
  const out = { crypto: null, stocks: null };
  for (const assetClass of ['crypto', 'stocks']) {
    try {
      const res = await fetch(`${SITE_URL}/api/top20?asset_class=${assetClass}${date ? `&date=${date}` : ''}`);
      if (!res.ok) continue;
      const data = await res.json();
      if (Array.isArray(data?.members) && data.members.length === 20 && (!date || data.lock_date === date)) out[assetClass] = data.members;
    } catch {
      // Fall through to the CoinGecko fallback below.
    }
  }
  if (out.crypto && out.stocks) return out;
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

function isTokenizedRwaName(name) {
  const lower = String(name || '').toLowerCase();
  return lower.includes('tokenized') || lower.includes('bstocks')
    || lower.includes('xstock') || lower.includes('heloc');
}

const STABLECOIN_NAMES = new Set([
  'tether', 'usdc', 'usds', 'ripple usd', 'global dollar',
  'paypal usd', 'world liberty financial usd', 'euro coin',
  'dai', 'usde', 'frax', 'usdd', 'usdt0', 'usd1',
]);

function isExcludedCrypto(id, symbol, name) {
  return TIER1_EXCLUDE_IDS.has(id) || TIER1_EXCLUDE_SYMBOLS.has(symbol)
    || isTokenizedRwaName(name) || STABLECOIN_NAMES.has(String(name || '').toLowerCase().trim());
}

async function buildLockFromCoinGecko() {
  const crypto = [];
  const cryptoData = await coingeckoFetch('/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=30&page=1&price_change_percentage=24h');
  if (Array.isArray(cryptoData)) {
    for (const item of cryptoData) {
      const id = typeof item.id === 'string' ? item.id : '';
      const symbol = typeof item.symbol === 'string' ? item.symbol.toUpperCase() : '';
      if (!id || !symbol) continue;
      if (isExcludedCrypto(id, symbol, item.name)) continue;
      crypto.push({ id, symbol, name: typeof item.name === 'string' ? item.name : symbol });
      if (crypto.length >= 20) break;
    }
  }
  const stocks = [];
  const stockData = await coingeckoFetch('/rwas/markets?asset_type=stock&per_page=100');
  if (Array.isArray(stockData)) {
    const rows = [];
    for (const item of stockData) {
      if (typeof item.asset_type === 'string' && item.asset_type !== 'stock') continue;
      const symbol = typeof item.symbol === 'string' ? item.symbol.toUpperCase()
        : typeof item.ticker === 'string' ? String(item.ticker).toUpperCase() : '';
      if (!symbol) continue;
      const tmd = item.tokenized_market_data ?? {};
      rows.push({
        id: typeof item.id === 'string' ? item.id : symbol,
        symbol,
        name: typeof item.name === 'string' ? item.name : symbol,
        marketCapUsd: typeof tmd.market_cap === 'number' ? tmd.market_cap : 0,
      });
    }
    rows.sort((a, b) => (b.marketCapUsd ?? 0) - (a.marketCapUsd ?? 0));
    for (const r of rows.slice(0, 20)) stocks.push({ id: r.id, symbol: r.symbol, name: r.name });
  }
  if (crypto.length !== 20 || stocks.length !== 20) return null;
  return { crypto, stocks };
}

function thresholdTextForAsset(asset, thresholdUsd) {
  const size = Math.abs(thresholdUsd);
  const decimals = size >= 1000 ? 0 : size >= 100 ? 1 : size >= 10 ? 2 : size >= 1 ? 3 : size >= 0.1 ? 4 : size >= 0.01 ? 5 : size >= 0.001 ? 6 : 7;
  return thresholdUsd.toFixed(decimals);
}

function sourceIdBytes(asset) {
  const out = new Uint8Array(32);
  const bytes = new TextEncoder().encode(asset);
  out.set(bytes.slice(0, 32));
  return out;
}

function marketPda(creator, id) {
  const idBytes = new Uint8Array(8);
  new DataView(idBytes.buffer).setBigUint64(0, BigInt(id), true);
  return PublicKey.findProgramAddressSync(
    [Buffer.from('market'), creator.toBuffer(), idBytes],
    PROGRAM_ID,
  );
}

function vaultPda(market) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('vault'), market.toBuffer()],
    PROGRAM_ID,
  );
}

function configPda() {
  return PublicKey.findProgramAddressSync([Buffer.from('config')], PROGRAM_ID);
}

function postedPricePda(sourceId) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('price'), sourceId],
    PROGRAM_ID,
  );
}

function borshU64(v) {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(v), true);
  return out;
}
function borshU32(v) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, v, true);
  return out;
}
function borshI64(v) {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigInt64(0, BigInt(v), true);
  return out;
}
function borshString(s) {
  const bytes = new TextEncoder().encode(s);
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length, true);
  out.set(bytes, 4);
  return out;
}
function concatParts(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
function instructionData(discriminant, ...parts) {
  const disc = new Uint8Array(1);
  disc[0] = discriminant;
  return Buffer.from(concatParts([disc, ...parts]));
}

function createMarketIx(creator, id, question, thresholdMicroUsd, closeTs, mode = 1, sigmaBps = 0, sourceId = '') {
  const [market] = marketPda(creator, id);
  const [vault] = vaultPda(market);
  // Source id, the asset symbol, appended as 32 zero padded
  // bytes after sigma_bps. Empty means 32 zero bytes, and the
  // program falls back to deriving the id from the market id.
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

function createConfigIx(keeper) {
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

function postPriceIx(keeper, asset, priceMicroUsd, priceTs) {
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

function resolveIx(resolver, market, asset) {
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

function decodeMarket(data) {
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

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function coingeckoFetch(path) {
  const headers = { accept: 'application/json' };
  let base = COINGECKO_PUBLIC_BASE;
  if (COINGECKO_API_KEY) {
    base = COINGECKO_PRO_BASE;
    headers['x-cg-pro-api-key'] = COINGECKO_API_KEY;
  }
  // One retry on failure, 10 Dec 2026: a single 429 or
  // timeout used to kill a whole asset class for the pass,
  // because the callers return an empty map on null. The
  // retry is short, 1 second then a 5 second timeout.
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

async function fetchLivePriceUsd(coingeckoId) {
  const data = await coingeckoFetch(`/simple/price?ids=${coingeckoId}&vs_currencies=usd`);
  const price = data?.[coingeckoId]?.usd;
  return typeof price === 'number' && price > 0 ? price : null;
}

// Live prices for many CoinGecko ids in one call, keyed by id.
// One call for all crypto ids, instead of one call per asset.
async function fetchLivePricesCrypto(coingeckoIds) {
  const out = new Map();
  if (coingeckoIds.length === 0) return out;
  const data = await coingeckoFetch(`/simple/price?ids=${coingeckoIds.join(',')}&vs_currencies=usd`);
  if (!data) return out;
  for (const id of coingeckoIds) {
    const price = data?.[id]?.usd;
    if (typeof price === 'number' && price > 0) out.set(id, price);
  }
  return out;
}

// Live prices for all tokenized stocks in one call, keyed by
// symbol. /simple/price does not work for RWA ids: some, like
// "apple", collide with unrelated tokens, so stocks are priced
// from /rwas/markets, the same endpoint /api/top20 builds the
// stock list from.
async function fetchLivePricesStocks() {
  const out = new Map();
  // per_page=100, not 20: CoinGecko's default order puts some
  // locked stocks past the first 20 (SECZ was 21st, so per_page=20
  // silently dropped it from every price poll, and its close price
  // could never be read). A missing price skips that asset, so
  // the page must cover the whole lock.
  const data = await coingeckoFetch('/rwas/markets?asset_type=stock&per_page=100');
  if (!Array.isArray(data)) return out;
  for (const item of data) {
    const symbol = typeof item.symbol === 'string' ? item.symbol.toUpperCase() : '';
    const price = item?.tokenized_market_data?.current_price;
    if (symbol && typeof price === 'number' && price > 0) out.set(symbol, price);
  }
  return out;
}

// Live prices for every series asset, keyed by symbol. Crypto
// ids go through one bulk /simple/price call, stocks through
// one /rwas/markets call. Crypto and stocks fetch in parallel,
// 10 Dec 2026: they used to run one after the other. A crypto
// asset still missing after CoinGecko falls back to DIA's free
// quotation API (no key, verified fresh and correct 10 Dec
// 2026 for these 17 symbols only). A DIA quote older than 10
// minutes is rejected, so a stale fallback can never post.
// Stocks have no free fallback. A missing price means that
// asset is skipped this pass, never a stale price and never a
// blocked pass for the other assets.
const DIA_FALLBACK_SYMBOLS = new Set([
  'BTC', 'ETH', 'BNB', 'XRP', 'SOL', 'TRX', 'HYPE', 'ZEC',
  'DOGE', 'XMR', 'LINK', 'ADA', 'XLM', 'NEAR', 'BCH', 'LTC', 'AVAX',
]);

async function diaFetchPrice(asset) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 5000);
    try {
      const res = await fetch(`https://api.diadata.org/v1/quotation/${asset}`, { headers: { accept: 'application/json' }, signal: ctrl.signal });
      if (!res.ok) return null;
      const data = await res.json();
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

async function fetchLivePricesForSeries(allSeries) {
  const prices = new Map();
  const cryptoIds = [...new Set(allSeries.filter((s) => s.assetClass !== 'stocks').map((s) => s.coingeckoId))];
  const hasStocks = allSeries.some((s) => s.assetClass === 'stocks');
  const [cryptoPrices, stockPrices] = await Promise.all([
    fetchLivePricesCrypto(cryptoIds),
    hasStocks ? fetchLivePricesStocks() : Promise.resolve(new Map()),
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
  const missingCrypto = [...new Set(allSeries.filter((s) => s.assetClass !== 'stocks' && !prices.has(s.asset)).map((s) => s.asset))].filter((a) => DIA_FALLBACK_SYMBOLS.has(a));
  if (missingCrypto.length > 0) {
    const fallback = await Promise.all(missingCrypto.map(async (asset) => ({ asset, price: await diaFetchPrice(asset) })));
    for (const { asset, price } of fallback) {
      if (price !== null) {
        prices.set(asset, price);
        log({ asset, action: 'DIA fallback price used, CoinGecko missed this asset', priceUsd: price });
      }
    }
  }
  return prices;
}

// Pick the first point at or after close out of one chart
// response, or null when it has none in [close, close+300].
// Crypto charts return the points under `prices`; the RWA
// chart returns them under `tokenized_prices`, same shape.
function firstClosePoint(data, closeTs) {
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

async function fetchClosePrice(coingeckoId, closeTs) {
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

// Close price for a tokenized stock from the RWA chart.
// /coins/{id}/market_chart does not exist for RWA ids
// ("coin not found" on the public API, 9 Dec 2026), but
// /rwas/{id}/market_chart?vs_currency=usd&days=1 returns the
// tokenized price history as tokenized_prices, 5 minute
// points, with a point exactly at each close (verified for
// NVDA and AAPL at the 04:00 UTC close, 9 Dec 2026). The
// endpoint needs a paid CoinGecko plan: the public API
// answers 401, so the local keeper (no key) gets null here
// and cannot late-settle stocks. The Vercel keeper has the
// Pro key and can. days=1 covers the last 24 hours, so the
// 6 hour late window sits well inside it.
async function fetchClosePriceStockChart(coingeckoId, closeTs) {
  const data = await coingeckoFetch(`/rwas/${coingeckoId}/market_chart?vs_currency=usd&days=1`);
  return firstClosePoint(data, closeTs);
}

// Close price for a tokenized stock. /coins/{id}/market_chart
// does not exist for RWA ids, so the close price is the live
// RWA price read at or just after close, with price_ts set to
// the read time. The program accepts a price whose price_ts is
// at close and no more than 300 seconds after it, so a read in
// the first seconds after close settles the market, same as
// the chart route does for crypto. Past close+300 the live
// price is no longer the close price, so a late close is read
// off the RWA chart instead, same rule as crypto: the first
// point at or after close, price_ts in [close, close+300].
async function fetchClosePriceStock(symbol, closeTs, shared, coingeckoId) {
  const now = Math.floor(Date.now() / 1000);
  if (now < closeTs) return null;
  if (now > closeTs + 300) {
    if (!coingeckoId) return null;
    return fetchClosePriceStockChart(coingeckoId, closeTs);
  }
  let prices = null;
  // Cache reuse needs a fetch made at or after close: a fetch
  // from before close is a pre-close price and must never be
  // served as the close price. An empty fetch is never cached,
  // so the settle wait polls really do refetch.
  if (shared && shared.rwa && shared.rwa.map.size > 0
    && shared.rwa.atMs >= closeTs * 1000
    && Date.now() - shared.rwa.atMs < 30000) {
    prices = shared.rwa.map;
  } else {
    prices = await fetchLivePricesStocks();
    if (shared && prices.size > 0) shared.rwa = { atMs: Date.now(), map: prices };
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
async function fetchClosePriceCrypto(coingeckoId, closeTs, shared) {
  const now = Math.floor(Date.now() / 1000);
  if (now < closeTs) return null;
  if (now > closeTs + 300) {
    if (!coingeckoId) return null;
    return fetchClosePrice(coingeckoId, closeTs);
  }
  let prices = null;
  // Same cache rule as stocks: only a fetch made at or after
  // close may serve as the close price, and an empty fetch is
  // never cached, so the settle wait polls really do refetch.
  if (shared && shared.crypto && shared.crypto.map.size > 0
    && shared.crypto.atMs >= closeTs * 1000
    && Date.now() - shared.crypto.atMs < 30000) {
    prices = shared.crypto.map;
  } else {
    const ids = (shared && Array.isArray(shared.cryptoIds) && shared.cryptoIds.length > 0)
      ? shared.cryptoIds
      : (coingeckoId ? [coingeckoId] : []);
    prices = await fetchLivePricesCrypto(ids);
    if (shared && prices.size > 0) shared.crypto = { atMs: Date.now(), map: prices };
  }
  const priceUsd = prices.get(coingeckoId);
  if (priceUsd === undefined) return null;
  return { priceUsd, priceTs: closePriceTs(closeTs) };
}

// Format a getSignatureStatus result.err so the program error
// code survives in the thrown message: { InstructionError:
// [0, { Custom: 3 }] } becomes 'custom program error: 0x3'.
// Without this the 0x3 race check in settlePartition never
// sees the code, because the old throw discarded result.err.
function formatTxErr(err) {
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
}

// A send that fails simulation with 'Blockhash not found' is
// retried with a fresh blockhash. web3.js caches the blockhash
// for 30 seconds, so one bad blockhash from the RPC fails every
// send in that window, which is what killed whole rolls. A
// failed simulation never submits, so the retry cannot double
// send. Each retry fetches a fresh blockhash, re-signs the same
// transaction and sends it raw.
function isBlockhashNotFound(e) {
  const msg = String(e && e.message ? e.message : e).toLowerCase();
  return msg.includes('blockhash not found');
}

async function sendWithFreshBlockhash(connection, tx, signers, label) {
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

async function sendAndConfirmHttps(connection, tx, signers, label) {
  // A send that hits a 429 is retried: Solana dedups a
  // re-sent identical transaction, so a retry is safe.
  let sig;
  let lastErr = null;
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
    } catch (e) {
      if (!isBlockhashNotFound(e) || attempt === 2) throw e;
      lastErr = e;
    }
  }
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    let status = null;
    try {
      status = await connection.getSignatureStatus(sig, { searchTransactionHistory: true });
    } catch {
      // Transient read failure while confirming: wait and poll
      // again instead of failing the transaction.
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
  throw new Error(`${label} sent but not confirmed in time`);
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
function newSettleContext() {
  return { blockhash: null, blockhashAtMs: 0, blockhashPromise: null, refreshQueue: [] };
}

async function passBlockhash(connection, ctx, label, force = false) {
  if (!force && ctx.blockhash && Date.now() - ctx.blockhashAtMs < 45000) return ctx.blockhash;
  if (!force && ctx.blockhashPromise) return ctx.blockhashPromise;
  ctx.blockhashPromise = withRpcRetry(
    () => connection.getLatestBlockhash('confirmed'),
    `${label} blockhash`,
  ).then((latest) => {
    ctx.blockhash = latest.blockhash;
    ctx.blockhashAtMs = Date.now();
    ctx.blockhashPromise = null;
    return ctx.blockhash;
  }).catch((e) => {
    ctx.blockhashPromise = null;
    throw e;
  });
  return ctx.blockhashPromise;
}

// Send one settle transaction raw on the pass blockhash, no
// confirmation wait: executeSettle confirms the whole wave in
// one batched poll. Blockhash not found refreshes the pass
// blockhash and retries, same guard as sendAndConfirmHttps.
async function sendSettleTx(connection, ctx, tx, keeper, label) {
  let lastErr = null;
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
    } catch (e) {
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
async function confirmSignatures(connection, sigs) {
  const out = new Map();
  const pending = new Set(sigs);
  const deadline = Date.now() + 20_000;
  while (pending.size > 0 && Date.now() < deadline) {
    let values = null;
    try {
      const res = await connection.getSignatureStatuses([...pending], { searchTransactionHistory: true });
      values = res && res.value;
    } catch {
      await sleep(1000);
      continue;
    }
    [...pending].forEach((sig, i) => {
      const v = values ? values[i] : null;
      if (!v) return;
      if (v.err) {
        out.set(sig, { err: v.err });
        pending.delete(sig);
      } else if (v.confirmationStatus === 'confirmed' || v.confirmationStatus === 'finalized') {
        out.set(sig, { err: null });
        pending.delete(sig);
      }
    });
    if (pending.size > 0) await sleep(400);
  }
  for (const sig of pending) out.set(sig, { err: null, unconfirmed: true });
  return out;
}

async function ensureConfig(connection, keeper, dryRun) {
  const [config] = configPda();
  const info = await withRpcRetry(() => connection.getAccountInfo(config), 'getAccountInfo config');
  if (info) return;
  if (dryRun) {
    log({ action: 'would create config' });
    return;
  }
  const tx = new Transaction().add(createConfigIx(keeper.publicKey));
  const sig = await sendAndConfirmHttps(connection, tx, [keeper], 'create config');
  log({ action: 'config created', signature: sig });
}

// Close price for one asset at one close, cached per pass.
// All durations that close at the same time share one fetch:
// at a triple roll the 30m, 1h and 4h markets of one asset
// close together, so one chart fetch serves three markets.
// Only a found price is cached; a miss is fetched again on
// the next poll, while CoinGecko indexes the close.
// Shared RWA price cache for one pass: all stock assets read
// the same /rwas/markets list, so one fetch per poll round
// serves every stock asset instead of one fetch per asset per
// poll. Without it, 10 stock assets polling 10 times each fire
// 100 identical fetches at the public CoinGecko API, which
// rate limits, and the close price reads as missing even though
// it exists. That is what missed 18 of 20 stock markets at the
// 21:30 UTC close on 8 Dec 2026: only STRC and NVDA settled,
// the other 18 polled a missing price 10 times each. The cache
// lives 30 seconds, so a poll round reuses the last fetch and
// the next round refetches.
async function fetchClosePriceCached(cache, series, closeTs, shared) {
  const key = `${series.asset}:${closeTs}`;
  if (cache.has(key)) return cache.get(key);
  const close = series.assetClass === 'stocks'
    ? await fetchClosePriceStock(series.asset, closeTs, shared, series.coingeckoId)
    : await fetchClosePriceCrypto(series.coingeckoId, closeTs, shared);
  if (close) cache.set(key, close);
  return close;
}

// Settle every closing market of one asset at one close.
// One close price is fetched and posted once, then that
// asset's resolves go out in parallel: resolves only read the
// price account and write different market accounts, so they
// do not conflict. A resolve is only counted as settled after
// an on-chain re-read shows status 1.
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
async function settleAsset(connection, keeper, group, dryRun, closeCache, shared, seriesByAsset, ctx) {
  const { asset, closeTs, list } = group;
  const settled = [];
  const failed = [];
  const skipped = [];
  const pending = [];
  const partitions = new Map();
  for (const c of list) {
    const stored = (c.storedSourceId || '').trim() || asset;
    // A market created under yesterday's lock can carry a
    // stored asset that dropped out of today's Top 20, while
    // its market id slot now belongs to a different asset
    // (AVAX and CC swapped index 19 on 12 Dec 2026, and the
    // AVAX market settled at CC's price). Price it only from
    // its own asset's series, today or yesterday's lock,
    // never from the slot series. Unknown stored asset: skip
    // the market, a late settle beats a wrong settle.
    const series = settleSeriesForStored(stored, asset, c.series, seriesByAsset);
    if (!series) {
      log({ series: c.series.label, asset: stored, id: c.marketId, action: 'settle skipped, stored asset not in today or yesterday lock, refusing slot price' });
      skipped.push({ series: c.series.label, asset: stored, id: c.marketId, action: 'stored asset unknown, slot price refused' });
      continue;
    }
    if (!partitions.has(stored)) partitions.set(stored, { asset: stored, series, list: [] });
    partitions.get(stored).list.push(c);
  }
  for (const part of partitions.values()) {
    const r = await settlePartition(connection, keeper, part, closeTs, dryRun, closeCache, shared, ctx);
    settled.push(...r.settled);
    failed.push(...r.failed);
    skipped.push(...r.skipped);
    pending.push(...r.pending);
  }
  return { settled, failed, skipped, pending };
}

// Fallback for one partition when the batched transaction
// fails: the old per-market path, post once then one resolve
// transaction per market, so one bad resolve cannot block the
// rest. Error codes and race handling match the old path: a
// failure re-reads the market, status 1 counts as settled by
// the other keeper, only a still-open market is a failure.
async function settlePartitionFallback(connection, keeper, part, close, ctx) {
  const { asset, list } = part;
  const settled = [];
  const failed = [];
  const priceMicroUsd = Math.round(close.priceUsd * 1_000_000);
  try {
    const postTx = new Transaction().add(postPriceIx(keeper.publicKey, asset, priceMicroUsd, close.priceTs));
    await sendAndConfirmHttps(connection, postTx, [keeper], `post close price ${asset}`);
  } catch (e) {
    for (const c of list) {
      log({ series: c.series.label, asset, id: c.marketId, action: 'settle failed', error: String(e && e.message ? e.message : e) });
      failed.push({ series: c.series.label, asset, id: c.marketId, action: 'close price post failed', error: String(e && e.message ? e.message : e) });
    }
    return { settled, failed };
  }
  const outcomes = await Promise.all(list.map(async (c) => {
    const [market] = marketPda(keeper.publicKey, c.marketId);
    try {
      const resolveTx = new Transaction().add(resolveIx(keeper.publicKey, market, asset));
      const sig = await sendAndConfirmHttps(connection, resolveTx, [keeper], `resolve ${asset}`);
      const info = await withRpcRetry(() => connection.getAccountInfo(market), `verify settle ${asset} ${c.marketId}`);
      const decoded = info ? decodeMarket(info.data) : null;
      if (!decoded || decoded.status !== 1) {
        log({ series: c.series.label, asset, id: c.marketId, action: 'settle not verified', signature: sig, status: decoded ? decoded.status : null });
        return { kind: 'failed', item: { series: c.series.label, asset, id: c.marketId, action: 'resolve sent but status not 1 on chain', signature: sig } };
      }
      log({ series: c.series.label, asset, id: c.marketId, action: 'resolved', signature: sig, priceUsd: close.priceUsd, winningSide: decoded.winningSide });
      ctx.refreshQueue.push(market);
      return { kind: 'settled', item: { series: c.series.label, asset, id: c.marketId, signature: sig, priceUsd: close.priceUsd, winningSide: decoded.winningSide } };
    } catch (e) {
      const msg = String(e && e.message ? e.message : e);
      try {
        const verifyInfo = await withRpcRetry(() => connection.getAccountInfo(market), `verify settle failure ${asset} ${c.marketId}`);
        const verifyDecoded = verifyInfo ? decodeMarket(verifyInfo.data) : null;
        if (verifyDecoded && verifyDecoded.status === 1) {
          log({ series: c.series.label, asset, id: c.marketId, action: 'already settled by the other keeper', error: msg, winningSide: verifyDecoded.winningSide });
          return { kind: 'settled', item: { series: c.series.label, asset, id: c.marketId, action: 'already settled by the other keeper', signature: null, priceUsd: close.priceUsd, winningSide: verifyDecoded.winningSide, alreadySettled: true } };
        }
      } catch (verifyErr) {
        log({ series: c.series.label, asset, id: c.marketId, action: 'settle failed, verification read failed', error: msg });
      }
      log({ series: c.series.label, asset, id: c.marketId, action: 'settle failed', error: msg });
      return { kind: 'failed', item: { series: c.series.label, asset, id: c.marketId, action: 'settle failed', error: msg } };
    }
  }));
  for (const o of outcomes) {
    if (o.kind === 'settled') settled.push(o.item);
    else failed.push(o.item);
  }
  return { settled, failed };
}

// One partition: one stored source at one close. The close
// price is fetched once, then ONE transaction carries the
// PostPrice and every Resolve for the partition. Submission
// only: executeSettle confirms the wave in one batched poll
// and verifies with one batched read. If submission itself
// fails, the per-market fallback runs immediately.
async function settlePartition(connection, keeper, part, closeTs, dryRun, closeCache, shared, ctx) {
  const { asset, series, list } = part;
  const settled = [];
  const failed = [];
  const skipped = [];
  const pending = [];
  let close = null;
  // A late close is historical: the chart either has the
  // point or it never will, so one try, no 10 poll loop. A
  // fresh close polls while CoinGecko indexes it.
  const maxPolls = closeTs < Math.floor(Date.now() / 1000) - SETTLE_WINDOW_SECS ? 1 : SETTLE_WAIT_POLLS;
  for (let i = 0; i < maxPolls; i++) {
    close = await fetchClosePriceCached(closeCache, series, closeTs, shared);
    if (close) break;
    await sleep(SETTLE_WAIT_MS);
  }
  if (!close) {
    for (const c of list) {
      log({ series: c.series.label, asset, id: c.marketId, action: 'close price not ready' });
      skipped.push({ series: c.series.label, asset, id: c.marketId, action: 'close price not ready' });
    }
    return { settled, failed, skipped, pending };
  }
  // Price sanity guard: a close price more than 20x away
  // from the market threshold is a wrong-asset price, not a
  // market move (AVAX threshold $5.67, CC price $0.069158,
  // 82x away). Skip untouched; late settle retries, and a
  // market that never settles refunds through CancelStale.
  const insane = closePriceInsane(close.priceUsd, list) ? list.find((c) => c.thresholdUsd > 0 && (close.priceUsd > c.thresholdUsd * 20 || close.priceUsd < c.thresholdUsd / 20)) : null;
  if (insane) {
    log({ series: insane.series.label, asset, id: insane.marketId, action: 'settle skipped, close price sanity guard', priceUsd: close.priceUsd, thresholdUsd: insane.thresholdUsd });
    for (const c of list) skipped.push({ series: c.series.label, asset, id: c.marketId, action: 'close price sanity guard' });
    return { settled, failed, skipped, pending };
  }
  if (dryRun) {
    for (const c of list) {
      log({ series: c.series.label, asset, id: c.marketId, action: 'would resolve', closeTs, priceUsd: close.priceUsd, priceTs: close.priceTs });
      skipped.push({ series: c.series.label, asset, id: c.marketId, action: 'would resolve' });
    }
    return { settled, failed, skipped, pending };
  }
  const priceMicroUsd = Math.round(close.priceUsd * 1_000_000);
  const tx = new Transaction().add(postPriceIx(keeper.publicKey, asset, priceMicroUsd, close.priceTs));
  for (const c of list) {
    const [market] = marketPda(keeper.publicKey, c.marketId);
    tx.add(resolveIx(keeper.publicKey, market, asset));
  }
  try {
    const sig = await sendSettleTx(connection, ctx, tx, keeper, `settle ${asset}`);
    pending.push({ part, close, sig });
  } catch (e) {
    const msg = String(e && e.message ? e.message : e);
    log({ action: 'batched settle submit failed, falling back per market', asset, error: msg });
    const r = await settlePartitionFallback(connection, keeper, part, close, ctx);
    settled.push(...r.settled);
    failed.push(...r.failed);
  }
  return { settled, failed, skipped, pending };
}

// Settle every still-open market that closed inside the late
// window (LATE_SETTLE_WINDOW_SECS, 6 hours), not only the
// markets that closed in the last 600 seconds: since the
// program change of 9 Dec 2026 settlement is judged by price
// time, so a market that missed its window is retried on
// every pass until it settles or ages out. In parallel shards:
// house first, then Tier crypto, then stocks. Each shard runs
// up to SETTLE_CONCURRENCY assets at once; inside one asset
// the close price is posted once and its resolves run
// together. The candidate list is read in batched calls
// instead of sequential reads. Returns the settled, failed
// and skipped lists, so the caller can report exact market
// ids. A market already status 1 is skipped, never settled
// twice: the re-read below is what makes a retry safe.
// Prepare half of a settle pass: candidate list, batched
// account reads, grouping and ordering. Split from execution
// 11 Dec 2026 so settleOnlyPass can do these reads while
// waiting for the close instead of after it: reading hundreds
// of candidate accounts after close was the measured 30 to
// 39 second settlement delay. Candidates are computed as of
// `now`, which may be the upcoming wake time, so the fresh
// close is included before it happens. Prices are never
// fetched here before close: prefetchPrices is only true when
// `now` is real current time and every candidate close has
// already happened, and then the bulk price fetch runs in
// parallel with the account reads.
async function prepareSettle(connection, keeper, allSeries, now, shardFilter = '', prefetchPrices = false, prevSeries = []) {
  const result = { settled: [], failed: [], skipped: [] };
  const candidates = [];
  for (const s of allSeries) {
    // Every close inside the late window, not only the latest
    // epoch. The latest close is floor(now / seconds) *
    // seconds; older closes step back one duration at a time
    // while still inside the window.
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
  const shared = { rwa: null, crypto: null, cryptoIds: [...new Set([...allSeries, ...prevSeries].filter((s) => s.assetClass !== 'stocks').map((s) => s.coingeckoId))] };
  const closeCache = new Map();
  const seriesByAsset = new Map([...prevSeries, ...allSeries].map((s) => [s.asset, s]));
  const freshCloseTs = shardCandidates.reduce((m, c) => Math.max(m, c.closeTs), 0);
  if (shardCandidates.length === 0) {
    log({ action: 'settle phase, no closing markets in window', shard: shardFilter || 'all' });
    return { result, ordered: [], shared, closeCache, seriesByAsset, freshCloseTs, missingFresh: [], readFailed: false };
  }
  // Bulk close prices in parallel with the account reads
  // below. Only when every candidate close is already past,
  // so a pre-close fetch can never enter the cache.
  const prefetch = prefetchPrices ? prefetchClosePrices(shared, shardCandidates) : null;
  let infos;
  try {
    infos = await getMultipleAccountsSafe(
      connection,
      shardCandidates.map((c) => marketPda(keeper.publicKey, c.marketId)[0]),
    );
  } catch (e) {
    log({ action: 'settle phase, market read failed', error: String(e && e.message ? e.message : e) });
    for (const c of shardCandidates) result.failed.push({ series: c.series.label, asset: c.series.asset, id: c.marketId, action: 'market read failed' });
    if (prefetch) await prefetch;
    return { result, ordered: [], shared, closeCache, seriesByAsset, freshCloseTs, missingFresh: [], readFailed: true };
  }
  if (prefetch) await prefetch;
  const open = [];
  const missingFresh = [];
  shardCandidates.forEach((c, i) => {
    const info = infos[i];
    if (!info) {
      // A fresh-close market read before close may simply not
      // be created yet: execution re-reads these after close
      // instead of skipping them for the whole pass.
      if (c.closeTs === freshCloseTs) missingFresh.push(c);
      else result.skipped.push({ series: c.series.label, asset: c.series.asset, id: c.marketId, action: 'no market account' });
      return;
    }
    const decoded = decodeMarket(info.data);
    if (decoded.status !== 0) {
      result.skipped.push({ series: c.series.label, asset: c.series.asset, id: c.marketId, action: 'already settled' });
      return;
    }
    open.push({ ...c, storedSourceId: decoded.sourceId || c.series.asset, thresholdUsd: Number(decoded.thresholdMicroUsd) / 1e6 });
  });
  if (open.length === 0 && missingFresh.length === 0) {
    log({ action: 'settle phase, no open closing markets' });
    return { result, ordered: [], shared, closeCache, seriesByAsset, freshCloseTs, missingFresh, readFailed: false };
  }
  const groups = new Map();
  for (const c of open) {
    const key = `${c.series.asset}:${c.closeTs}`;
    if (!groups.has(key)) groups.set(key, { asset: c.series.asset, closeTs: c.closeTs, list: [] });
    groups.get(key).list.push(c);
  }
  const ordered = [...groups.values()];
  const houseOrder = ['SOL', 'ETH', 'BTC'];
  const rankOf = (g) => {
    if (HOUSE_ASSETS.has(g.asset)) return 0;
    return g.list[0].series.assetClass === 'stocks' ? 2 : 1;
  };
  // Stable sort: house first in SOL, ETH, BTC order, then Tier
  // crypto in lock order, then stocks in lock order.
  ordered.sort((a, b) => {
    const r = rankOf(a) - rankOf(b);
    if (r !== 0) return r;
    if (rankOf(a) === 0) return houseOrder.indexOf(a.asset) - houseOrder.indexOf(b.asset);
    return 0;
  });
  return { result, ordered, shared, closeCache, seriesByAsset, freshCloseTs, missingFresh, readFailed: false };
}

// Bulk close-price prefetch into the shared cache, crypto and
// stocks in parallel. Callers only run this once the closes
// it serves have happened, and the cache guards in
// fetchClosePriceCrypto and fetchClosePriceStock refuse any
// fetch stamped before a close, so a pre-close price can
// never be served as a close price. Empty fetches are not
// cached, so the settle wait polls still refetch.
async function prefetchClosePrices(shared, candidates) {
  const needCrypto = candidates.some((c) => c.series.assetClass !== 'stocks');
  const needStocks = candidates.some((c) => c.series.assetClass === 'stocks');
  const jobs = [];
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
async function executeSettle(connection, keeper, prepared, dryRun, shardFilter = '') {
  const { result, shared, closeCache, seriesByAsset, freshCloseTs } = prepared;
  let ordered = prepared.ordered;
  if (prepared.readFailed) return result;
  // Re-read fresh-close markets that had no account when the
  // candidates were read before close: the create keeper
  // pre-creates them 5 minutes ahead, but a settle pass that
  // prepared early can still race that creation.
  if (prepared.missingFresh.length > 0) {
    let infos = null;
    try {
      infos = await getMultipleAccountsSafe(
        connection,
        prepared.missingFresh.map((c) => marketPda(keeper.publicKey, c.marketId)[0]),
      );
    } catch (e) {
      log({ action: 'settle phase, fresh market re-read failed', error: String(e && e.message ? e.message : e) });
    }
    const extra = [];
    prepared.missingFresh.forEach((c, i) => {
      const info = infos ? infos[i] : null;
      if (!info) {
        result.skipped.push({ series: c.series.label, asset: c.series.asset, id: c.marketId, action: 'no market account' });
        return;
      }
      const decoded = decodeMarket(info.data);
      if (decoded.status !== 0) {
        result.skipped.push({ series: c.series.label, asset: c.series.asset, id: c.marketId, action: 'already settled' });
        return;
      }
      extra.push({ ...c, storedSourceId: decoded.sourceId || c.series.asset, thresholdUsd: Number(decoded.thresholdMicroUsd) / 1e6 });
    });
    if (extra.length > 0) {
      const groups = new Map(ordered.map((g) => [`${g.asset}:${g.closeTs}`, g]));
      for (const c of extra) {
        const key = `${c.series.asset}:${c.closeTs}`;
        if (!groups.has(key)) groups.set(key, { asset: c.series.asset, closeTs: c.closeTs, list: [] });
        groups.get(key).list.push(c);
      }
      ordered = [...groups.values()];
    }
  }
  if (ordered.length === 0) return result;
  // Close prices for the fresh close, fetched now that it
  // has happened, crypto and stocks in parallel, unless the
  // prepare half already prefetched them after close.
  const freshCandidates = ordered.filter((g) => g.closeTs === freshCloseTs).flatMap((g) => g.list);
  if (freshCandidates.length > 0 && Math.floor(Date.now() / 1000) >= freshCloseTs) {
    await prefetchClosePrices(shared, freshCandidates);
  }
  const houseOrder = ['SOL', 'ETH', 'BTC'];
  const rankOf = (g) => {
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
      const shardName = shardFilter || shardNames[shard];
      log({ action: 'settle shard start', shard: shardName, closeTs, assets: shardGroups.length, markets: shardGroups.reduce((n, g) => n + g.list.length, 0) });
      const assetTasks = shardGroups.map((g) => async () => settleAsset(connection, keeper, g, dryRun, closeCache, shared, seriesByAsset, ctx));
      const shardResults = await runSharded(assetTasks, SETTLE_SHARD_CONCURRENCY, (task) => task());
      let waveSettled = 0;
      let waveFailed = 0;
      const wavePending = [];
      for (const r of shardResults) {
        result.settled.push(...r.settled);
        result.failed.push(...r.failed);
        result.skipped.push(...r.skipped);
        waveSettled += r.settled.length;
        waveFailed += r.failed.length;
        wavePending.push(...r.pending);
      }
      // Confirm the whole wave in one batched status poll,
      // then verify every market in one batched read. A
      // partition whose transaction failed on chain, timed
      // out, or did not verify falls back to the per-market
      // path for its still-open markets only.
      if (wavePending.length > 0) {
        const confirmations = await confirmSignatures(connection, wavePending.map((p) => p.sig));
        const verifyAddresses = wavePending.flatMap((p) => p.part.list.map((c) => marketPda(keeper.publicKey, c.marketId)[0]));
        let verifyInfos = null;
        try {
          verifyInfos = await getMultipleAccountsSafe(connection, verifyAddresses);
        } catch (e) {
          log({ action: 'settle verify batch read failed', error: String(e && e.message ? e.message : e) });
        }
        let verifyIdx = 0;
        for (const p of wavePending) {
          const { asset, list } = p.part;
          const conf = confirmations.get(p.sig) || { err: null, unconfirmed: true };
          const stillOpen = [];
          for (const c of list) {
            const info = verifyInfos ? verifyInfos[verifyIdx] : null;
            verifyIdx += 1;
            const decoded = info ? decodeMarket(info.data) : null;
            if (decoded && decoded.status === 1) {
              const already = Boolean(conf.err || conf.unconfirmed);
              log({ series: c.series.label, asset, id: c.marketId, action: already ? 'already settled by the other keeper' : 'resolved', signature: already ? null : p.sig, priceUsd: p.close.priceUsd, winningSide: decoded.winningSide });
              result.settled.push({ series: c.series.label, asset, id: c.marketId, signature: already ? null : p.sig, priceUsd: p.close.priceUsd, winningSide: decoded.winningSide, ...(already ? { alreadySettled: true } : {}) });
              waveSettled += 1;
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
            const r = await settlePartitionFallback(connection, keeper, { ...p.part, list: stillOpen }, p.close, ctx);
            result.settled.push(...r.settled);
            result.failed.push(...r.failed);
            waveSettled += r.settled.length;
            waveFailed += r.failed.length;
          }
        }
      }
      log({ action: 'settle shard done', shard: shardName, closeTs, settled: waveSettled, failed: waveFailed });
    }
  }
  // Supabase refreshes run after settlement, in parallel,
  // never inside the per-market settle path: 2 awaited HTTP
  // calls per market stretched the roll. Failures are logged
  // inside the refresh helpers and never block settlement.
  if (ctx.refreshQueue.length > 0) {
    await Promise.all(ctx.refreshQueue.flatMap((market) => [
      refreshSupabaseBets(keeper, market),
      refreshSupabaseMultis(keeper, market),
    ]));
  }
  return result;
}

async function settleClosingMarkets(connection, keeper, allSeries, now, dryRun, shardFilter = '', prevSeries = []) {
  const prepared = await prepareSettle(connection, keeper, allSeries, now, shardFilter, true, prevSeries);
  return executeSettle(connection, keeper, prepared, dryRun, shardFilter);
}

async function refreshSupabaseBets(keeper, marketAddress) {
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
  } catch (e) {
    log({ action: 'supabase refresh failed', market: marketAddress.toBase58(), error: String(e && e.message ? e.message : e) });
  }
}

async function refreshSupabaseMultis(keeper, marketAddress) {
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
  } catch (e) {
    log({ action: 'supabase multi refresh failed', market: marketAddress.toBase58(), error: String(e && e.message ? e.message : e) });
  }
}

async function settleOnlyPass(connection, keeper, dryRun, allSeries, shardFilter = '', prevSeries = []) {
  const now = Math.floor(Date.now() / 1000);
  await ensureConfig(connection, keeper, dryRun);
  let settleNow = now;
  {
    let nextClose = Infinity;
    for (const s of allSeries) {
      const epoch = Math.floor(now / s.seconds);
      const close = (epoch + 1) * s.seconds;
      if (close < nextClose) nextClose = close;
    }
    // Wait for the next close when it is less than 5 minutes
    // away, not just 10 seconds: an interval cron can fire up
    // to 5 minutes early, and a pass that starts before the
    // close would otherwise settle nothing and exit. Sleeping
    // until the close makes the early fire harmless. The
    // pre-close price cache guard refuses pre-close prices,
    // and the settle wait polls cover a missing price, so
    // waking at close plus 0 is safe.
    if (nextClose - now <= 300 && nextClose - now > 0) {
      // Candidate reads happen now, while waiting, not after
      // the close: they were the measured settlement delay.
      // Candidates are computed as of the wake time so the
      // fresh close is included. No prices are fetched before
      // close; execution fetches them after waking.
      const prepared = await prepareSettle(connection, keeper, allSeries, nextClose, shardFilter, false, prevSeries);
      await sleep(Math.max(0, nextClose * 1000 - Date.now()));
      const result = await executeSettle(connection, keeper, prepared, dryRun, shardFilter);
      log({ action: 'settle-only pass done', shard: shardFilter || 'all', settled: result.settled.length, failed: result.failed.length, skipped: result.skipped.length });
      return;
    }
  }
  // No fresh-only gate: the pass settles every still-open
  // market inside the 6 hour late window, so a late start
  // still settles the rollover it was scheduled for, and a
  // missed roll is retried on the next passes until it settles
  // or ages out.
  const result = await settleClosingMarkets(connection, keeper, allSeries, settleNow, dryRun, shardFilter, prevSeries);
  log({ action: 'settle-only pass done', shard: shardFilter || 'all', settled: result.settled.length, failed: result.failed.length, skipped: result.skipped.length });
}

// The full series for this pass: the old 12 plus four series
// per Top 20 member that is not SOL, ETH or BTC, 30m, 1h, 4h
// and 1d, 160 series in all. The lock is read from /api/top20, with a direct CoinGecko build as
// fallback. When both fail, the pass still runs the old 12, so
// SOL, ETH and BTC markets never stop on a lock outage.
async function loadAllSeries() {
  let lock = await fetchTop20Lock();
  let lockSource = 'top20';
  if (!lock) {
    lock = await buildLockFromCoinGecko();
    lockSource = 'coingecko';
  }
  if (!lock) {
    log({ action: 'top20 lock unavailable, running old 12 series only' });
    return { allSeries: SERIES, prevSeries: [], lockSource: 'none', tierCount: 0 };
  }
  const tier = buildTierSeries(lock.crypto, lock.stocks);
  // Yesterday's dropped members, 12 Dec 2026: a market created
  // under yesterday's lock can still be open after midnight,
  // and its asset may have dropped out of today's Top 20
  // (AVAX out, CC in at index 19). Its cash out needs a fresh
  // posted price and its settle needs its own close price,
  // so yesterday's members missing from today ride along as
  // price-only series: never created, never settle candidates
  // by id, only priced and settled by stored asset.
  // Two prior days, not one: a 1d market created under the
  // lock two days ago closes at midnight and its 6 hour
  // late settle window runs past the second midnight, when
  // yesterday's lock may no longer carry the asset either.
  let prevSeries = [];
  try {
    const priorLocks = [];
    for (const offset of [-1, -2]) {
      priorLocks.push(await fetchTop20Lock(lagosDateString(offset)));
    }
    prevSeries = droppedMembers(lock, priorLocks).map((m) => ({
      label: 'prev', seconds: 86400, baseId: -1, mode: 1,
      asset: m.symbol, coingeckoId: m.id, assetClass: m.assetClass,
      sigmaBps: m.assetClass === 'stocks' ? 60 : 150,
    }));
  } catch {
    prevSeries = [];
  }
  log({ action: 'top20 lock loaded', source: lockSource, crypto: lock.crypto.length, stocks: lock.stocks.length, tierSeries: tier.length, prevDropped: prevSeries.map((s) => s.asset) });
  return { allSeries: [...SERIES, ...tier], prevSeries, lockSource, tierCount: tier.length };
}

// Late settlement, live since the program change of 9 Dec
// 2026 (commit 83e45255). The note below used to say catch-up
// cannot work, because PostPrice rejected any price older than
// MAX_POSTED_PRICE_AGE_SECS (600 seconds) against the clock.
// That was true until the redeploy: PostPrice now only checks
// the price is not in the future, and Resolve judges the
// price by price time, price_ts in [close, close+300], never
// by the clock (oracle.rs posted_price_from_account_for_
// settlement and validate_settlement_price). A close price
// posted hours late settles, proven the same day on all 60
// missed 04:00 UTC crypto markets, resolved 56 to 59 minutes
// after close. So the catch-up is settleClosingMarkets
// itself, with LATE_SETTLE_WINDOW_SECS as its bound, and
// there is no separate catch-up pass. A market that misses
// its window now waits for the next pass, not for CancelStale.
// The 600 second clock check stays only for live prices used
// by betting and cash out, untouched by this change.

// True in the first two minutes after a 30 minute boundary,
// while the settle keeper may still be posting close prices.
// The create keeper must not post live prices then: a live
// price posted between the settle keeper's close price post
// and its resolve would overwrite the close price the resolve
// reads. Creates are unaffected, they write new market
// accounts, not the price account. The next create pass posts
// the prices instead.
function tooSoonAfterClose(now) {
  return now % 1800 < 120;
}

// The create keeper's work: create the current markets and
// pre-create the next short ones. Prices are fetched and
// posted BEFORE this phase runs, 10 Dec 2026, so a
// create-heavy pass cannot delay the price posts, and the
// price values the thresholds use are the same fresh fetch.
// Every create catches its own error and every RPC read
// retries, so one bad market or one failed fetch never kills
// the pass.
async function createPhase(connection, keeper, allSeries, now, dryRun, prices) {
  for (const asset of ['SOL', 'ETH', 'BTC']) {
    if (prices.has(asset)) log({ asset, livePriceUsd: prices.get(asset), thresholdUsd: thresholdForAsset(asset, prices.get(asset)) });
  }
  log({ series: allSeries.map((s) => `${s.label}:${s.baseId}:mode${s.mode}:${s.asset}`) });

  // Existence of every current market and every next short
  // market near close, in batched reads instead of 160
  // sequential reads.
  const createJobs = [];
  const checkList = [];
  for (const series of allSeries) {
    const epoch = Math.floor(now / series.seconds);
    const id = series.baseId + epoch;
    const closeTs = (epoch + 1) * series.seconds;
    checkList.push({ kind: 'current', series, marketId: id, closeTs, address: marketPda(keeper.publicKey, id)[0] });
    // Pre-create: the next 30m, 1h and 4h market, when the
    // current epoch closes within 5 minutes. At close the pass
    // then only has to settle. 1d is never pre-created.
    if (series.seconds <= 14400 && closeTs - now <= PRECREATE_SECS) {
      // Never pre-create across Lagos midnight, 12 Dec 2026:
      // the next epoch starts under a new daily lock, which
      // may give this slot to another asset (SPCX and CRCL
      // swapped stock slots). Baking today's asset into that
      // slot showed CRCL's $44.56 threshold under SPCX at
      // $143.7. The first create pass of the new Lagos day
      // creates it under the new lock instead.
      if (precreateCrossesLockDay(now, closeTs)) {
        log({ series: series.label, asset: series.asset, action: 'pre-create skipped, next epoch starts on a new Lagos lock day' });
      } else {
        const nextId = series.baseId + epoch + 1;
        const nextClose = (epoch + 2) * series.seconds;
        checkList.push({ kind: 'precreate', series, marketId: nextId, closeTs: nextClose, address: marketPda(keeper.publicKey, nextId)[0] });
      }
    }
  }
  let existingInfos;
  let createReadFailed = false;
  try {
    existingInfos = await getMultipleAccountsSafe(connection, checkList.map((c) => c.address));
  } catch (e) {
    // A failed existence read must never turn into blind
    // creates: without the read every market looks missing and
    // the pass would fire a create at each one, failing on the
    // ones that already exist. Skip creates this pass instead;
    // the next create pass retries.
    log({ action: 'create phase skipped, market existence read failed', error: String(e && e.message ? e.message : e) });
    createReadFailed = true;
    existingInfos = [];
  }
  if (!createReadFailed) {
    checkList.forEach((c, i) => {
      if (existingInfos[i]) {
        const m = decodeMarket(existingInfos[i].data);
        // Slot identity guard, 12 Dec 2026: an existing slot
        // market stored for another asset (lock reorder,
        // SPCX/CRCL swap) is not this asset's market. The
        // PDA is taken, so this asset has no market this
        // epoch and creation cannot fix it; log it plainly
        // instead of claiming the market exists, and never
        // price or show it under this asset. Settle already
        // follows the stored source, so it closes correctly
        // as its own asset, and the next epoch is created
        // under the new lock.
        if (!slotMarketMatchesAsset(m.sourceId, c.series.asset)) {
          log({ series: c.series.label, asset: c.series.asset, id: c.marketId, action: 'slot market belongs to another asset, lock reorder, no market for this asset this epoch', storedSourceId: m.sourceId, status: m.status, closeTs: Number(m.closeTs) });
          return;
        }
        log({ series: c.series.label, id: c.marketId, action: c.kind === 'precreate' ? 'pre-created market exists' : 'exists', status: m.status, closeTs: Number(m.closeTs) });
        return;
      }
      if (c.kind === 'current' && c.closeTs <= now + 600) {
        log({ series: c.series.label, id: c.marketId, action: 'skip, less than 10 minutes left in this epoch, next epoch will be created' });
        return;
      }
      const priceUsd = prices.get(c.series.asset);
      if (priceUsd === undefined) {
        log({ series: c.series.label, asset: c.series.asset, id: c.marketId, action: 'skip, live price unavailable for this asset' });
        return;
      }
      createJobs.push(c);
    });
  }
  // Creates are independent accounts, so they run in parallel,
  // house first, then Tier crypto, then stocks.
  const createRank = (c) => {
    if (HOUSE_ASSETS.has(c.series.asset)) return 0;
    return c.series.assetClass === 'stocks' ? 2 : 1;
  };
  createJobs.sort((a, b) => createRank(a) - createRank(b));
  const created = [];
  const createFailed = [];
  await runSharded(createJobs, SETTLE_CONCURRENCY, async (c) => {
    const series = c.series;
    const priceUsd = prices.get(series.asset);
    const thresholdUsd = thresholdForAsset(series.asset, priceUsd);
    const question = `Will ${series.asset} close above $${thresholdTextForAsset(series.asset, thresholdUsd)} in ${series.label}?`;
    if (dryRun) {
      log({ series: series.label, id: c.marketId, mode: series.mode, action: c.kind === 'precreate' ? 'would pre-create' : 'would create', question, closeTs: c.closeTs });
      return;
    }
    // Race guard: the Vercel keeper creates the same markets
    // on the same schedule. Re-check existence right before
    // sending, so a market the other keeper just made is
    // skipped instead of failing with 0xf. If the re-check
    // read itself fails, proceed with the create; the failure
    // path below re-reads and sorts the race from a real
    // failure.
    try {
      const already = await withRpcRetry(() => connection.getAccountInfo(c.address), `re-check ${series.asset} ${c.marketId}`);
      if (already) {
        const alreadyMarket = decodeMarket(already.data);
        if (!slotMarketMatchesAsset(alreadyMarket.sourceId, series.asset)) {
          log({ series: series.label, asset: series.asset, id: c.marketId, action: 'slot market belongs to another asset, lock reorder, not created for this asset', storedSourceId: alreadyMarket.sourceId });
          return;
        }
        log({ series: series.label, id: c.marketId, action: 'already created by the other keeper' });
        created.push({ series: series.label, asset: series.asset, id: c.marketId, closeTs: c.closeTs, signature: null, threshold: thresholdUsd, precreated: c.kind === 'precreate', alreadyCreated: true });
        return;
      }
    } catch (recheckErr) {
      log({ series: series.label, id: c.marketId, action: 'existence re-check failed, proceeding with create', error: String(recheckErr && recheckErr.message ? recheckErr.message : recheckErr) });
    }
    try {
      const tx = new Transaction().add(
        createMarketIx(keeper.publicKey, c.marketId, question, BigInt(Math.round(thresholdUsd * 1000000)), c.closeTs, series.mode, series.sigmaBps ?? 0, series.asset),
      );
      const sig = await sendAndConfirmHttps(connection, tx, [keeper], 'CreateMarket');
      log({ series: series.label, id: c.marketId, action: c.kind === 'precreate' ? 'pre-created' : 'created', question, closeTs: c.closeTs, signature: sig });
      created.push({ series: series.label, asset: series.asset, id: c.marketId, closeTs: c.closeTs, signature: sig, threshold: thresholdUsd, precreated: c.kind === 'precreate' });
    } catch (e) {
      // The other keeper may have created the market between
      // the re-check and the send. Re-read the market PDA: if
      // it exists now this was the race, not a failure. Only
      // count a real failure when the market still does not
      // exist.
      let existsNow = null;
      try {
        existsNow = await withRpcRetry(() => connection.getAccountInfo(c.address), `verify create failure ${series.asset} ${c.marketId}`);
      } catch (verifyErr) {
        log({ series: series.label, asset: series.asset, id: c.marketId, action: 'create failed, verification read failed', error: String(e && e.message ? e.message : e) });
      }
      if (existsNow) {
        const existsMarket = decodeMarket(existsNow.data);
        if (!slotMarketMatchesAsset(existsMarket.sourceId, series.asset)) {
          log({ series: series.label, asset: series.asset, id: c.marketId, action: 'slot market belongs to another asset, lock reorder, not created for this asset', storedSourceId: existsMarket.sourceId, error: String(e && e.message ? e.message : e) });
          return;
        }
        log({ series: series.label, id: c.marketId, action: 'already created by the other keeper', error: String(e && e.message ? e.message : e) });
        created.push({ series: series.label, asset: series.asset, id: c.marketId, closeTs: c.closeTs, signature: null, threshold: thresholdUsd, precreated: c.kind === 'precreate', alreadyCreated: true });
        return;
      }
      log({ series: series.label, asset: series.asset, id: c.marketId, action: 'create failed', error: String(e && e.message ? e.message : e) });
      createFailed.push({ series: series.label, asset: series.asset, id: c.marketId, error: String(e && e.message ? e.message : e) });
    }
  });
  log({ action: 'create phase done', created: created.length, failed: createFailed.length, createdIds: created.map((m) => m.id) });
  return { created, createFailed };
}

// Post one live price per asset, in parallel. Skipped when a
// close just happened, see tooSoonAfterClose, so a live price
// can never overwrite a close price the settle keeper is
// about to resolve against. Returns the counts, 10 Dec 2026,
// so the pass summary shows a partial post instead of hiding
// it: a missing price used to log one line per asset and
// never a total.
async function postLivePricesPhase(connection, keeper, allSeries, prices, now, dryRun) {
  if (tooSoonAfterClose(now)) {
    log({ action: 'live price posts skipped, close just happened, settle keeper owns the price accounts right now' });
    return { posted: 0, noPrice: 0, failed: 0, closeWindow: [...new Set(allSeries.map((s) => s.asset))].length };
  }
  const liveAssets = [...new Set(allSeries.map((s) => s.asset))];
  let posted = 0;
  let noPrice = 0;
  let failed = 0;
  await runSharded(liveAssets, SETTLE_CONCURRENCY, async (asset) => {
    const priceUsd = prices.get(asset);
    if (priceUsd === undefined) {
      noPrice++;
      log({ asset, action: 'live price unavailable, skipping this asset' });
      return;
    }
    if (dryRun) {
      log({ asset, action: 'would post price', priceUsd });
      posted++;
      return;
    }
    let priceTs;
    try {
      const priceMicroUsd = Math.round(priceUsd * 1_000_000);
      priceTs = priceStampSecs();
      const tx = new Transaction().add(postPriceIx(keeper.publicKey, asset, priceMicroUsd, priceTs));
      const sig = await sendAndConfirmHttps(connection, tx, [keeper], `post price ${asset}`);
      log({ action: 'price posted', asset, priceUsd, priceTs, signature: sig });
      posted++;
    } catch (e) {
      failed++;
      log({ asset, action: 'price post failed', priceTs, error: String(e && e.message ? e.message : e) });
    }
  });
  log({ action: 'price phase done', posted, noPrice, failed, total: liveAssets.length });
  return { posted, noPrice, failed, closeWindow: 0 };
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const settleOnly = process.argv.includes('--settle-only');
  const createOnly = process.argv.includes('--create-only');
  const pricesOnly = process.argv.includes('--prices-only');
  const shardArg = parseShardArg(process.argv);
  if (shardArg && !SHARD_NAMES.includes(shardArg)) {
    log({ error: `unknown shard ${shardArg}, use one of ${SHARD_NAMES.join(', ')}` });
    process.exit(1);
  }
  const now = Math.floor(Date.now() / 1000);
  const connection = new Connection(RPC_URL, 'confirmed');
  const secret = JSON.parse(fs.readFileSync(KEYPAIR_PATH, 'utf8'));
  const keeper = Keypair.fromSecretKey(Uint8Array.from(secret));
  // Startup reads in parallel: balance, chain clock and the
  // Top 20 series load used to run one after another before
  // the first settle, seconds of the settlement delay.
  const balancePromise = withRpcRetry(() => connection.getBalance(keeper.publicKey), 'getBalance deploy wallet');
  const offsetPromise = measureChainOffset(connection);
  const seriesPromise = loadAllSeries();
  seriesPromise.catch(() => {});
  const balance = await balancePromise;
  log({ keeper: keeper.publicKey.toBase58(), balanceLamports: balance, balanceSol: balance / 1e9, dryRun, settleOnly, createOnly, pricesOnly, shard: shardArg || 'all', now });
  await offsetPromise;

  // Two separate keepers, two separate processes, two separate
  // crons. The settle keeper only settles, the create keeper
  // only creates and posts live prices. A create failure can
  // never block a settle, and a settle failure can never block
  // a create, because they never run in the same process. The
  // full pass below (no flag) still runs both phases in order
  // for manual use, but no cron runs it.
  if (settleOnly) {
    const { allSeries, prevSeries } = await seriesPromise;
    await settleOnlyPass(connection, keeper, dryRun, allSeries, shardArg, prevSeries || []);
    return;
  }

  // Prices-only pass, 10 Dec 2026: one minute cadence. No
  // settle, no creates, no config. Posts a fresh price for
  // every asset, so the price accounts stay under 60 seconds
  // old between passes.
  if (pricesOnly) {
    const { allSeries, prevSeries } = await seriesPromise;
    const priceSeries = [...allSeries, ...(prevSeries || [])];
    const prices = await fetchLivePricesForSeries(priceSeries);
    await postLivePricesPhase(connection, keeper, priceSeries, prices, now, dryRun);
    return;
  }

  await ensureConfig(connection, keeper, dryRun);
  const { allSeries, prevSeries } = await seriesPromise;

  if (!createOnly) {
    // Settle phase, only in the full pass. The settle keeper
    // does this on its own schedule instead.
    const settleResult = await settleClosingMarkets(connection, keeper, allSeries, now, dryRun, shardArg, prevSeries || []);
    log({ action: 'settle phase done', settled: settleResult.settled.length, failed: settleResult.failed.length, skipped: settleResult.skipped.length, settledIds: settleResult.settled.map((m) => m.id) });
  }

  // Prices before creates, 10 Dec 2026: a create-heavy pass
  // used to delay the price posts, so the posted values were
  // minutes old by the time they went on chain. The create
  // phase takes the same fetched prices for its thresholds.
  const priceSeries = [...allSeries, ...(prevSeries || [])];
  const prices = await fetchLivePricesForSeries(priceSeries);
  await postLivePricesPhase(connection, keeper, priceSeries, prices, now, dryRun);
  await createPhase(connection, keeper, allSeries, now, dryRun, prices);

  // Late settlement lives in the settle phase above: the
  // program now judges settlement by price time, so a market
  // that missed its 600 second window is retried inside the
  // 6 hour late window on the next settle pass. Past the
  // window a market waits for CancelStale.
}

main().catch((e) => {
  log({ error: String(e && e.message ? e.message : e) });
  process.exit(1);
});
