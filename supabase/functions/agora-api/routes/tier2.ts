import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  Transaction,
  TransactionInstruction,
} from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountInstruction,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';

// /api/tier2: Tier 2 user-created pool markets on memecoins,
// one function for both actions because the Hobby plan allows
// 12 serverless functions and api/ was at 13 with the check
// and markets endpoints split (deployment failed 11 Dec 2026,
// exceeded_serverless_functions_per_deployment).
//
// POST /api/tier2?action=check { mint, creator? }: can this
// token have a Tier 2 market? Rules agreed 11 Dec 2026, checked
// server side because the program cannot read CoinGecko: token
// listed on CoinGecko, DEX liquidity at least 50,000 USD, 24h
// DEX volume at least 10,000 USD, GT score at least 60, mint
// and freeze authority revoked, one live series per token, max
// 3 live created series per wallet. Answer is always JSON
// with ok and plain English reasons, one per failed check.
// Upstream failure is ok false with a retry reason, never a
// 500 stack. This action only checks, it creates nothing.
//
// GET /api/tier2?action=markets: the public Long Tail list.
// A series is visible here only for 24 hours from the
// earliest leg creation (chain created_ts, falling back to
// the recorded created_at). After that it is gone from this
// list completely, even if a leg is still open or a payout
// is unclaimed. Closed legs inside the 24 hour window are
// included. Pool totals and live price are read from chain
// and CoinGecko by the site, this list is the index of
// which markets exist, with createdTs, startPriceTs and
// closePriceTs from the market account where available.
//
// GET /api/tier2?action=profile-markets: every recorded
// market, newest first, limit 1000, hidden test markets
// excluded, with no 24 hour visibility cut. The profile
// sections read this so positions, claims and creator fee
// history stay reachable after a series leaves the public
// list. It returns the same market shape as the public list.
//
// POST /api/tier2?action=prepare-create { mint, creator }:
// re-runs every check, fetches a fresh start price with its
// exact timestamp (CoinGecko simple/price
// include_last_updated_at for the CoinGecko id where
// possible, otherwise a fresh onchain price stamped with
// the server fetch time the recorder attests), reads the
// series durations, creator fee and per market seed live
// from the program config, then builds the series create
// transactions and co-signs them as recorder. The create
// args append start_price_ts i64 after duration_index, and
// each leg closes at the next UTC calendar boundary for
// its nominal duration, rolling to the following boundary
// when under 300 seconds remains. The reply carries
// startPriceTs and the expected aligned closeTs per leg.
// One transaction when the serialized size fits, otherwise
// two legs per transaction. The program requires the
// recorder signature held in its config, so a series
// created by calling the program directly cannot exist.
// Creator still signs in their wallet and pays the fee and
// rent. Recorder key is the house wallet secret already in
// Supabase Edge Function secrets for the keeper, server
// only, never returned.
//
// POST /api/tier2?action=prepare-sell { market, bettor, side,
// stakeBaseUnits }: prices a sell of part or all of a position
// back to the pool from the live CoinGecko price, builds the
// SellShares transaction and co-signs it as recorder. The
// recorder signature attests the live price and quote time in
// the instruction, the program computes the payout itself from
// that price, the time left and the sigma and sell fee held in
// config, and refuses a quote older than its freshness window,
// so the browser cannot name its own sell price. No new route:
// this is one more action on the existing tier2 endpoint.
//
// POST /api/tier2?action=record-sell { wallet, tx_signature,
// quote? }: verifies a landed SellShares transaction on chain
// and confirms its long_tail_sells row. prepare-sell writes
// the quote row first, with exact shares and price, so a full
// sell that leaves a zero position still shows in profile
// history. The chain transaction is the authority for seller,
// market, side, stake and payout, never the caller.
//
// GET /api/tier2?action=sell-history&wallet=...: confirmed
// Long Tail sells for that wallet, newest first. Before
// reading, recent wallet transactions are scanned for
// SellShares instructions with no record yet and backfilled
// from chain, so sells placed before this table existed, or
// from another client, still land in history. Sells are
// public chain data, same as the profile market list.
//
// POST /api/tier2?action=refresh: keeper only, signed with
// the keeper wallet. Syncs the user_markets row from the
// market account after the Tier 2 keeper settles or voids,
// because the local keeper holds no service role key.
//
// POST /api/tier2?action=markets: records a series after the
// creator signed the create transactions, or one legacy single
// market. The record is never taken on trust: every leg
// account is read from devnet and must belong to the Tier 2
// program, and creator, token mint, start price, close time,
// duration and market id must match what is on chain. One
// live series per token and max 3 live created series per
// wallet are checked again here, and duplicate market
// addresses are rejected. The keeper settles from this table,
// so a market that is not recorded here does not settle.
//
// Sources: CoinGecko onchain token and token info endpoints,
// Solana mainnet mint account (mint and freeze authority),
// devnet market account, Supabase user_markets. Keys come from
// env, server only, never returned, never logged.
const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY =
  process.env.AGORA_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
const HELIUS_API_KEY = process.env.HELIUS_API_KEY || '';
const DEVNET_RPC = HELIUS_API_KEY
  ? `https://devnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`
  : 'https://api.devnet.solana.com';
const TIER2_PROGRAM_ID = 'AupCJcRQi26yVHebP2HnMxWxoyRMrvhuhUedRW4md3nL';
const MAX_LIVE_SERIES_PER_CREATOR = 3;
const RECENT_CLOSED_SECS = 7 * 24 * 3600;
// Public visibility window and the close boundary roll rule.
// A leg closes at the next UTC calendar boundary for its
// nominal duration (close_ts is a whole multiple of the
// duration), unless under 300 seconds remains at creation,
// in which case it rolls to the following boundary. The
// start price must be at most 300 seconds old when prepared.
const PUBLIC_VISIBILITY_SECS = 24 * 3600;
const CLOSE_ROLL_SECS = 300;
const START_PRICE_MAX_AGE_SECS = 300;

function alignedCloseTs(fromTs: number, durationSecs: number): number {
  const next = (Math.floor(fromTs / durationSecs) + 1) * durationSecs;
  return next - fromTs < CLOSE_ROLL_SECS ? next + durationSecs : next;
}

// A recorded close is valid when it is calendar aligned for
// the nominal duration with 0 < close - created <= nominal
// + 300 (the roll case), or when it is a legacy market whose
// close was anchored to creation (close - created matches
// the nominal duration within two minutes, covering the gap
// between the create transactions landing).
function closeMatchesDuration(
  createdTs: number,
  closeTs: number,
  durationSecs: number,
): boolean {
  if (!(durationSecs > 0) || !(closeTs > createdTs)) return false;
  const aligned =
    closeTs % durationSecs === 0 &&
    closeTs - createdTs <= durationSecs + CLOSE_ROLL_SECS;
  const legacy = Math.abs(closeTs - createdTs - durationSecs) <= 120;
  return aligned || legacy;
}
// Markets hidden from every listing, by address. The ANSEM
// keeper test market from 11 Dec 2026 proved settlement, it
// is not a user market and must not show. Records stay in
// Supabase and on chain, only the listing excludes them.
const HIDDEN_MARKET_ADDRESSES = new Set([
  '7bYqEERuskuZghFRkEX4uo8wk6a3fwLUSvNtmC74Kuzo',
]);

function json(res: any, status: number, body: unknown): void {
  res.setHeader('content-type', 'application/json');
  res.status(status).json(body);
}

const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58Decode(s: string): Uint8Array {
  let n = 0n;
  for (const ch of s) {
    const v = B58_ALPHABET.indexOf(ch);
    if (v < 0) throw new Error('bad base58');
    n = n * 58n + BigInt(v);
  }
  let leading = 0;
  for (const ch of s) {
    if (ch !== '1') break;
    leading += 1;
  }
  const body: number[] = [];
  while (n > 0n) {
    body.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  const out = new Uint8Array(leading + body.length);
  out.set(body, leading);
  return out;
}

function base58Encode(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let s = '';
  while (n > 0n) {
    s = B58_ALPHABET[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b === 0) s = '1' + s;
    else break;
  }
  return s || '1';
}

function isPubkey(s: unknown): s is string {
  if (typeof s !== 'string') return false;
  const t = s.trim();
  if (t.length < 32 || t.length > 44) return false;
  try {
    return base58Decode(t).length === 32;
  } catch {
    return false;
  }
}

async function sb(path: string, method = 'GET', body?: unknown, prefer?: string): Promise<any> {
  if (!SUPABASE_URL || !SERVICE_KEY) throw new Error('Supabase not configured');
  const headers: Record<string, string> = {
    apikey: SERVICE_KEY,
    Authorization: `Bearer ${SERVICE_KEY}`,
    'content-type': 'application/json',
  };
  if (prefer) headers.Prefer = prefer;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8_000);
  let res: Response;
  try {
    res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  if (!res.ok) {
    let detail = '';
    try {
      const parsed = JSON.parse(text);
      const code = typeof parsed.code === 'string' ? parsed.code : '';
      const msg = typeof parsed.message === 'string' ? parsed.message : '';
      detail = [code, msg].filter(Boolean).join(' ');
    } catch {
      detail = '';
    }
    throw new Error(`Supabase request failed (${res.status})${detail ? `: ${detail}` : ''}`);
  }
  return text ? JSON.parse(text) : null;
}

const SELECT =
  'market_id,market_address,token_mint,coingecko_id,token_name,token_symbol,token_image,' +
  'creator_wallet,threshold_usd,close_ts,status,winner_side,close_price_usd,create_tx,created_at,' +
  'series_id,duration_secs,pool_yes_usdc,pool_no_usdc,total_pool_usdc';

// Legacy rows recorded before durations were stored (ANSEM,
// 11 Dec 2026) carry no duration_secs. Backfill from the
// recorded creation time to close, rounded to the nearest
// known leg length when close, so the question names its
// duration without needing a chain read.
function legacyDurationSecs(row: any): number | null {
  if (row.duration_secs !== null && row.duration_secs !== undefined) {
    return Number(row.duration_secs);
  }
  const closeTs = Number(row.close_ts);
  const createdTs = row.created_at ? Math.floor(Date.parse(row.created_at) / 1000) : NaN;
  if (!Number.isFinite(closeTs) || !Number.isFinite(createdTs) || closeTs <= createdTs) return null;
  const raw = closeTs - createdTs;
  const known = [1800, 3600, 14400, 86400];
  const nearest = known.reduce((a, b) => (Math.abs(b - raw) < Math.abs(a - raw) ? b : a));
  return Math.abs(nearest - raw) <= 900 ? nearest : raw;
}

function createdTsOfRow(row: any, chain?: any): number | null {
  if (chain && Number(chain.createdTs) > 0) return Number(chain.createdTs);
  if (row.created_at) {
    const parsed = Math.floor(Date.parse(row.created_at) / 1000);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

// One market shaped for the site and profile. Chain values
// win where the market account was read: status, winning
// side, close price and the three timestamps. createdTs
// falls back to the recorded created_at, startPriceTs and
// closePriceTs are null on legacy markets created before
// the reserved timestamp fields existed (zero on chain).
function shapeMarket(row: any, chain?: any): any {
  const chainStatus = chain
    ? chain.status === 1
      ? 'resolved'
      : chain.status === 2
        ? 'void'
        : 'open'
    : null;
  return {
    marketId: row.market_id === null || row.market_id === undefined ? null : Number(row.market_id),
    address: row.market_address || null,
    mint: row.token_mint,
    coingeckoId: row.coingecko_id,
    name: row.token_name || null,
    symbol: row.token_symbol || null,
    image: row.token_image || null,
    creator: row.creator_wallet,
    startPriceUsd:
      chain && chain.startPriceMicroUsd > 0
        ? chain.startPriceMicroUsd / 1_000_000
        : row.threshold_usd === null
          ? null
          : Number(row.threshold_usd),
    closeTs: chain ? Number(chain.closeTs) : Number(row.close_ts),
    status: chainStatus || row.status,
    winningSide: chain
      ? chain.status === 1
        ? Number(chain.winningSide)
        : null
      : row.winner_side === null || row.winner_side === undefined
        ? null
        : Number(row.winner_side),
    closePriceUsd:
      chain && chain.status === 1
        ? chain.closePriceMicroUsd / 1_000_000
        : row.close_price_usd === null || row.close_price_usd === undefined
          ? null
          : Number(row.close_price_usd),
    yesPoolUsdc: chain
      ? chain.yesTotalBase / 1_000_000
      : row.pool_yes_usdc === null || row.pool_yes_usdc === undefined
        ? null
        : Number(row.pool_yes_usdc),
    noPoolUsdc: chain
      ? chain.noTotalBase / 1_000_000
      : row.pool_no_usdc === null || row.pool_no_usdc === undefined
        ? null
        : Number(row.pool_no_usdc),
    distributableUsdc: chain ? chain.distributableBase / 1_000_000 : null,
    effectivePoolUsdc: chain
      ? (chain.yesTotalBase + chain.noTotalBase + chain.sellResidualBase) / 1_000_000
      : null,
    sellResidualUsdc: chain ? chain.sellResidualBase / 1_000_000 : null,
    seedUsdc: chain ? chain.seedBase / 1_000_000 : null,
    createTx: row.create_tx || null,
    createdAt: row.created_at || null,
    createdTs: createdTsOfRow(row, chain),
    startPriceTs: chain && chain.startPriceTs > 0 ? Number(chain.startPriceTs) : null,
    closePriceTs: chain && chain.closePriceTs > 0 ? Number(chain.closePriceTs) : null,
    seriesId: row.series_id ? String(row.series_id) : null,
    durationSecs: legacyDurationSecs(row),
  };
}

// A live series is the set of open legs sharing one series_id.
// A legacy row with no series_id counts as one series on its
// own, keyed by its market address.
function liveSeriesCount(rows: any, excludeSeriesId?: string): number {
  if (!Array.isArray(rows)) return 0;
  const keys = new Set<string>();
  for (const row of rows) {
    const seriesId = row.series_id ? String(row.series_id) : null;
    if (excludeSeriesId && seriesId === excludeSeriesId) continue;
    keys.add(seriesId || `legacy:${row.market_address || row.id || ''}`);
  }
  return keys.size;
}

// Tier 2 market account, 220 bytes: discriminator 0, creator 8,
// token_mint 40, coingecko_id 72, start_price_micro_usd 104,
// close_price_micro_usd 112, created_ts 120, close_ts 128,
// seed_base 136, yes_total 144, no_total 152, distributable 160,
// resolved_ts 168, market_id 176, status 184, winning_side 185,
// reserved 188. Inside reserved, sell residual i64 at 204 is
// vault minus remaining stake totals after sells, void pool
// flag at 212, accounting tracked flag at 213. [0..8] is start_price_ts
// i64 (the exact timestamp of the starting price, attested
// by the recorder at creation) and [8..16] is close_price_ts
// i64 (the exact timestamp of the settlement price, stamped
// at close). Both are zero on legacy markets.
function decodeTier2MarketAccount(info: any): any | null {
  if (!info || info.owner !== TIER2_PROGRAM_ID) return null;
  const buf = Buffer.from(info.data[0], 'base64');
  if (buf.length < 220) return null;
  if (buf.subarray(0, 7).toString('utf8') !== 'AGT2MKT') return null;
  return {
    creator: base58Encode(buf.subarray(8, 40)),
    tokenMint: base58Encode(buf.subarray(40, 72)),
    coingeckoId: buf.subarray(72, 104).toString('utf8').replace(/\0.*$/, ''),
    startPriceMicroUsd: Number(buf.readBigUInt64LE(104)),
    createdTs: Number(buf.readBigInt64LE(120)),
    closePriceMicroUsd: Number(buf.readBigUInt64LE(112)),
    closeTs: Number(buf.readBigInt64LE(128)),
    seedBase: Number(buf.readBigUInt64LE(136)),
    yesTotalBase: Number(buf.readBigUInt64LE(144)),
    noTotalBase: Number(buf.readBigUInt64LE(152)),
    distributableBase: Number(buf.readBigUInt64LE(160)),
    resolvedTs: Number(buf.readBigInt64LE(168)),
    marketId: Number(buf.readBigUInt64LE(176)),
    status: buf[184],
    winningSide: buf[185],
    startPriceTs: Number(buf.readBigInt64LE(188)),
    closePriceTs: Number(buf.readBigInt64LE(196)),
    sellResidualBase: Number(buf.readBigInt64LE(204)),
    voidPoolRecorded: buf[212] !== 0,
    sellAccountingTracked: buf[213] !== 0,
  };
}

async function readTier2Market(address: string): Promise<any | null> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 10_000);
  try {
    const res = await fetch(DEVNET_RPC, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getAccountInfo',
        params: [address, { encoding: 'base64' }],
      }),
      signal: ctrl.signal,
    });
    const data: any = await res.json();
    if (!res.ok || data.error) throw new Error('Chain read failed');
    return decodeTier2MarketAccount(data.result?.value);
  } finally {
    clearTimeout(t);
  }
}

// Batched market account read for the listing endpoints, 100
// accounts per RPC call. A failed batch reads as nulls and
// the caller falls back to the recorded row, never a guess.
async function readTier2Markets(addresses: string[]): Promise<(any | null)[]> {
  const batches: string[][] = [];
  for (let start = 0; start < addresses.length; start += 100) {
    batches.push(addresses.slice(start, start + 100));
  }
  const readBatch = async (batch: string[]): Promise<(any | null)[]> => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 8_000);
      try {
        const res = await fetch(DEVNET_RPC, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'getMultipleAccounts',
            params: [batch, { encoding: 'base64' }],
          }),
          signal: ctrl.signal,
        });
        const data: any = await res.json();
        if (!res.ok || data.error || !Array.isArray(data.result?.value)) {
          throw new Error('Chain read failed');
        }
        return data.result.value.map((info: any) => decodeTier2MarketAccount(info));
      } catch {
        if (attempt === 1) return batch.map(() => null);
        await new Promise((resolve) => setTimeout(resolve, 400));
      } finally {
        clearTimeout(t);
      }
    }
    return batch.map(() => null);
  };
  const parts = await Promise.all(batches.map(readBatch));
  return parts.flat();
}

// Shape recorded rows with their chain accounts, hidden test
// markets excluded, duplicates by address dropped. Each leg
// also carries visibleUntilTs: earliest leg creation in its
// series plus 24 hours, the moment it leaves public lists.
async function shapeRecordedMarkets(rows: any[]): Promise<any[]> {
  const seen = new Set<string>();
  const kept: any[] = [];
  for (const row of rows) {
    if (!row?.market_address || HIDDEN_MARKET_ADDRESSES.has(row.market_address)) continue;
    if (seen.has(row.market_address)) continue;
    seen.add(row.market_address);
    kept.push(row);
  }
  const chains = await readTier2Markets(kept.map((row: any) => row.market_address));
  const shaped = kept.map((row: any, i: number) => shapeMarket(row, chains[i]));
  const earliestBySeries = new Map<string, number>();
  for (const leg of shaped) {
    if (leg.createdTs === null) continue;
    const key = leg.seriesId || `legacy:${leg.address}`;
    const known = earliestBySeries.get(key);
    if (known === undefined || leg.createdTs < known) earliestBySeries.set(key, leg.createdTs);
  }
  for (const leg of shaped) {
    const earliest = earliestBySeries.get(leg.seriesId || `legacy:${leg.address}`);
    leg.visibleUntilTs = earliest === undefined ? null : earliest + PUBLIC_VISIBILITY_SECS;
  }
  return shaped;
}

const listingResponseCache = new Map<string, { at: number; body: any }>();
const listingResponseInFlight = new Map<string, Promise<any>>();

async function cachedListing(key: string, build: () => Promise<any>): Promise<any> {
  const cached = listingResponseCache.get(key);
  if (cached && Date.now() - cached.at < 5_000) return cached.body;
  const shared = listingResponseInFlight.get(key);
  if (shared) return shared;
  const read = build().then((body) => {
    listingResponseCache.set(key, { at: Date.now(), body });
    return body;
  });
  listingResponseInFlight.set(key, read);
  try {
    return await read;
  } finally {
    listingResponseInFlight.delete(key);
  }
}

async function handleGet(res: any): Promise<void> {
  const body = await cachedListing('markets', buildMarketsBody);
  json(res, 200, body);
}

async function buildMarketsBody(): Promise<any> {
  const now = Math.floor(Date.now() / 1000);
  const visibilityStartIso = new Date((now - PUBLIC_VISIBILITY_SECS) * 1000).toISOString();
  // Candidate rows are a superset of the visible set: open
  // legs, legs closed in the last 7 days, and anything
  // recorded inside the visibility window (which catches a
  // leg voided early, before its close time). The 24 hour
  // rule itself is applied below on the earliest leg
  // creation in each series, chain created_ts first.
  const [live, recent, recorded] = await Promise.all([
    sb(
      `user_markets?status=eq.open&close_ts=gt.${now}&select=${SELECT}` +
        `&order=close_ts.asc&limit=200`,
    ),
    sb(
      `user_markets?close_ts=lte.${now}&close_ts=gt.${now - RECENT_CLOSED_SECS}&select=${SELECT}` +
        `&order=close_ts.desc&limit=200`,
    ),
    sb(
      `user_markets?created_at=gte.${encodeURIComponent(visibilityStartIso)}&select=${SELECT}` +
        `&order=created_at.desc&limit=1000`,
    ),
  ]);
  const shaped = await shapeRecordedMarkets([
    ...(Array.isArray(live) ? live : []),
    ...(Array.isArray(recent) ? recent : []),
    ...(Array.isArray(recorded) ? recorded : []),
  ]);
  // Gone fully once the series is 24 hours old, open or
  // closed, claimed or not. Claims live on in the profile.
  const visible = shaped.filter(
    (leg: any) => leg.visibleUntilTs !== null && now < leg.visibleUntilTs,
  );
  const isLive = (leg: any) => leg.status === 'open' && leg.closeTs > now;
  return {
    ok: true,
    live: visible.filter(isLive).sort((a: any, b: any) => a.closeTs - b.closeTs),
    recentlyClosed: visible
      .filter((leg: any) => !isLive(leg))
      .sort((a: any, b: any) => b.closeTs - a.closeTs),
  };
}

// Profile list: all recorded markets, limit 1000, hidden
// excluded, no visibility cut, so a claim or creator fee
// record is still reachable after the public 24 hours end.
async function handleProfileMarkets(res: any): Promise<void> {
  const body = await cachedListing('profile-markets', async () => {
    const rows = await sb(
      `user_markets?select=${SELECT}&order=created_at.desc&limit=1000`,
    );
    const markets = await shapeRecordedMarkets(Array.isArray(rows) ? rows : []);
    return { ok: true, count: markets.length, markets };
  });
  json(res, 200, body);
}


// Series record: four legs, one row each, all verified on
// chain before anything is inserted. The legs must share the
// creator, mint, start price and start price timestamp, each
// close time must match the chain exactly, and each close
// must fit its nominal duration under the calendar boundary
// rule (aligned, 0 < close - created <= nominal + 300) or
// the legacy creation anchored rule for markets created
// before aligned closes existed.
async function handleSeriesPost(body: any, res: any): Promise<void> {
  const seriesId = typeof body.seriesId === 'string' ? body.seriesId.trim() : '';
  const legs = Array.isArray(body.markets) ? body.markets : [];
  const mint = typeof body.mint === 'string' ? body.mint.trim() : '';
  const coingeckoId = typeof body.coingeckoId === 'string' ? body.coingeckoId.trim() : '';
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 100) : '';
  const symbol = typeof body.symbol === 'string' ? body.symbol.trim().slice(0, 20) : '';
  const image = typeof body.image === 'string' ? body.image.trim().slice(0, 500) : '';
  const creator = typeof body.creator === 'string' ? body.creator.trim() : '';
  const startPriceUsd = Number(body.startPriceUsd);
  const startPriceTs =
    body.startPriceTs === null || body.startPriceTs === undefined
      ? null
      : Number(body.startPriceTs);
  const createTx = typeof body.createTx === 'string' ? body.createTx.trim() : '';

  if (!seriesId || seriesId.length > 100) {
    json(res, 400, { ok: false, error: 'seriesId is required' });
    return;
  }
  if (legs.length !== 4) {
    json(res, 400, { ok: false, error: 'These markets have four legs' });
    return;
  }
  if (!isPubkey(mint) || !isPubkey(creator)) {
    json(res, 400, { ok: false, error: 'mint and creator must be Solana addresses' });
    return;
  }
  if (!coingeckoId || coingeckoId.length > 100) {
    json(res, 400, { ok: false, error: 'coingeckoId is required' });
    return;
  }
  if (!Number.isFinite(startPriceUsd) || startPriceUsd <= 0) {
    json(res, 400, { ok: false, error: 'startPriceUsd must be above zero' });
    return;
  }
  if (startPriceTs !== null && (!Number.isInteger(startPriceTs) || startPriceTs <= 0)) {
    json(res, 400, { ok: false, error: 'startPriceTs must be a unix timestamp' });
    return;
  }
  if (createTx && !/^[1-9A-HJ-NP-Za-km-z]{64,100}$/.test(createTx)) {
    json(res, 400, { ok: false, error: 'createTx is not a transaction signature' });
    return;
  }
  const parsedLegs = legs.map((leg: any) => ({
    marketId: Number(leg?.marketId),
    address: typeof leg?.address === 'string' ? leg.address.trim() : '',
    durationSecs: Number(leg?.durationSecs),
    closeTs: Number(leg?.closeTs),
  }));
  for (const leg of parsedLegs) {
    if (
      !Number.isInteger(leg.marketId) || leg.marketId <= 0 ||
      !isPubkey(leg.address) ||
      !Number.isInteger(leg.durationSecs) || leg.durationSecs <= 0 ||
      !Number.isInteger(leg.closeTs) || leg.closeTs <= 0
    ) {
      json(res, 400, { ok: false, error: 'Each market needs a marketId, address, durationSecs and closeTs' });
      return;
    }
  }
  if (
    new Set(parsedLegs.map((leg: any) => leg.address)).size !== parsedLegs.length ||
    new Set(parsedLegs.map((leg: any) => leg.marketId)).size !== parsedLegs.length ||
    new Set(parsedLegs.map((leg: any) => leg.durationSecs)).size !== parsedLegs.length
  ) {
    json(res, 400, { ok: false, error: 'Markets must not repeat an address, marketId or duration' });
    return;
  }

  let onChainLegs: any[];
  try {
    onChainLegs = await Promise.all(parsedLegs.map((leg: any) => readTier2Market(leg.address)));
  } catch {
    json(res, 502, { ok: false, error: 'Could not check the markets. Try again in a moment.' });
    return;
  }
  for (let i = 0; i < parsedLegs.length; i += 1) {
    const leg = parsedLegs[i];
    const onChain = onChainLegs[i];
    if (!onChain) {
      json(res, 400, { ok: false, error: 'Those markets were not found' });
      return;
    }
    if (
      onChain.marketId !== leg.marketId ||
      onChain.creator !== creator ||
      onChain.tokenMint !== mint ||
      onChain.closeTs !== leg.closeTs ||
      Math.abs(onChain.startPriceMicroUsd - Math.round(startPriceUsd * 1_000_000)) > 1 ||
      !closeMatchesDuration(onChain.createdTs, onChain.closeTs, leg.durationSecs) ||
      (startPriceTs !== null &&
        onChain.startPriceTs > 0 &&
        onChain.startPriceTs !== startPriceTs)
    ) {
      json(res, 400, { ok: false, error: 'Market details do not match' });
      return;
    }
  }
  // Every leg of one series carries the same start price
  // timestamp. A mix means the legs did not come from one
  // prepared series. Legacy legs all read zero and pass.
  if (new Set(onChainLegs.map((leg: any) => leg.startPriceTs)).size !== 1) {
    json(res, 400, { ok: false, error: 'Market details do not match' });
    return;
  }

  const now = Math.floor(Date.now() / 1000);
  const addressList = parsedLegs.map((leg: any) => leg.address).join(',');
  const [dup, liveForToken, creatorLive] = await Promise.all([
    sb(`user_markets?market_address=in.(${addressList})&select=market_address&limit=10`),
    sb(
      `user_markets?token_mint=eq.${encodeURIComponent(mint)}&status=eq.open&close_ts=gt.${now}` +
        `&select=market_address,series_id&limit=20`,
    ),
    sb(
      `user_markets?creator_wallet=eq.${encodeURIComponent(creator)}&status=eq.open&close_ts=gt.${now}` +
        `&select=market_address,series_id&limit=100`,
    ),
  ]);
  if (Array.isArray(dup) && dup.length > 0) {
    json(res, 409, { ok: false, error: 'These markets are already live' });
    return;
  }
  const otherLiveForToken = (Array.isArray(liveForToken) ? liveForToken : []).filter(
    (row: any) => String(row.series_id || '') !== seriesId,
  );
  if (otherLiveForToken.length > 0) {
    json(res, 409, { ok: false, error: 'This token already has live markets' });
    return;
  }
  if (liveSeriesCount(creatorLive, seriesId) >= MAX_LIVE_SERIES_PER_CREATOR) {
    json(res, 409, { ok: false, error: `You already have ${MAX_LIVE_SERIES_PER_CREATOR} live market groups` });
    return;
  }

  await sb('users', 'POST', { wallet_address: creator }, 'resolution=ignore-duplicates');

  const rows = parsedLegs.map((leg: any) => ({
    creator_wallet: creator,
    coingecko_id: coingeckoId,
    token_mint: mint,
    direction: 'yes',
    threshold_usd: startPriceUsd,
    close_ts: leg.closeTs,
    status: 'open',
    market_id: leg.marketId,
    market_address: leg.address,
    token_name: name || null,
    token_symbol: symbol || null,
    token_image: image || null,
    create_tx: createTx || null,
    series_id: seriesId,
    duration_secs: leg.durationSecs,
  }));
  const saved = await sb('user_markets', 'POST', rows, 'return=representation');
  const savedRows = Array.isArray(saved) ? saved : rows;
  json(res, 200, {
    ok: true,
    seriesId,
    markets: savedRows.map((row: any, i: number) =>
      shapeMarket({ ...rows[i], ...row }, onChainLegs[i]),
    ),
  });
}

async function handlePost(req: any, res: any): Promise<void> {
  let body: any = {};
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
  } catch {
    body = {};
  }
  if (Array.isArray(body.markets) || typeof body.seriesId === 'string') {
    await handleSeriesPost(body, res);
    return;
  }
  const marketId = Number(body.marketId);
  const address = typeof body.address === 'string' ? body.address.trim() : '';
  const mint = typeof body.mint === 'string' ? body.mint.trim() : '';
  const coingeckoId = typeof body.coingeckoId === 'string' ? body.coingeckoId.trim() : '';
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 100) : '';
  const symbol = typeof body.symbol === 'string' ? body.symbol.trim().slice(0, 20) : '';
  const image = typeof body.image === 'string' ? body.image.trim().slice(0, 500) : '';
  const creator = typeof body.creator === 'string' ? body.creator.trim() : '';
  const startPriceUsd = Number(body.startPriceUsd);
  const startPriceTs =
    body.startPriceTs === null || body.startPriceTs === undefined
      ? null
      : Number(body.startPriceTs);
  const durationSecs =
    body.durationSecs === null || body.durationSecs === undefined
      ? null
      : Number(body.durationSecs);
  const closeTs = Number(body.closeTs);
  const createTx = typeof body.createTx === 'string' ? body.createTx.trim() : '';

  if (!Number.isInteger(marketId) || marketId <= 0) {
    json(res, 400, { ok: false, error: 'marketId is required' });
    return;
  }
  if (!isPubkey(address) || !isPubkey(mint) || !isPubkey(creator)) {
    json(res, 400, { ok: false, error: 'address, mint and creator must be Solana addresses' });
    return;
  }
  if (!coingeckoId || coingeckoId.length > 100) {
    json(res, 400, { ok: false, error: 'coingeckoId is required' });
    return;
  }
  if (!Number.isFinite(startPriceUsd) || startPriceUsd <= 0) {
    json(res, 400, { ok: false, error: 'startPriceUsd must be above zero' });
    return;
  }
  if (!Number.isInteger(closeTs) || closeTs <= 0) {
    json(res, 400, { ok: false, error: 'closeTs is required' });
    return;
  }
  if (startPriceTs !== null && (!Number.isInteger(startPriceTs) || startPriceTs <= 0)) {
    json(res, 400, { ok: false, error: 'startPriceTs must be a unix timestamp' });
    return;
  }
  if (durationSecs !== null && (!Number.isInteger(durationSecs) || durationSecs <= 0)) {
    json(res, 400, { ok: false, error: 'durationSecs must be above zero' });
    return;
  }
  if (createTx && !/^[1-9A-HJ-NP-Za-km-z]{64,100}$/.test(createTx)) {
    json(res, 400, { ok: false, error: 'createTx is not a transaction signature' });
    return;
  }

  // Chain truth first: the market must exist, belong to the
  // Tier 2 program, and match the record being saved.
  let onChain: any;
  try {
    onChain = await readTier2Market(address);
  } catch {
    json(res, 502, { ok: false, error: 'Could not check the market. Try again in a moment.' });
    return;
  }
  if (!onChain) {
    json(res, 400, { ok: false, error: 'That market was not found' });
    return;
  }
  // Nominal duration for the close rule: the supplied
  // duration when present, else the known leg length whose
  // aligned or legacy close matches the chain. A legacy
  // single market with no matching known length still
  // records on its actual run time, as before.
  const nominalDurationSecs =
    durationSecs ??
    [1800, 3600, 14400, 86400].find((secs) =>
      closeMatchesDuration(onChain.createdTs, onChain.closeTs, secs),
    ) ??
    Math.max(0, onChain.closeTs - onChain.createdTs);
  if (
    onChain.marketId !== marketId ||
    onChain.creator !== creator ||
    onChain.tokenMint !== mint ||
    onChain.closeTs !== closeTs ||
    Math.abs(onChain.startPriceMicroUsd - Math.round(startPriceUsd * 1_000_000)) > 1 ||
    (durationSecs !== null &&
      !closeMatchesDuration(onChain.createdTs, onChain.closeTs, durationSecs)) ||
    (startPriceTs !== null &&
      onChain.startPriceTs > 0 &&
      onChain.startPriceTs !== startPriceTs)
  ) {
    json(res, 400, { ok: false, error: 'Market details do not match' });
    return;
  }

  const now = Math.floor(Date.now() / 1000);
  const [dup, liveForToken, creatorLive] = await Promise.all([
    sb(`user_markets?market_address=eq.${encodeURIComponent(address)}&select=id&limit=1`),
    sb(
      `user_markets?token_mint=eq.${encodeURIComponent(mint)}&status=eq.open&close_ts=gt.${now}` +
        `&select=market_address&limit=1`,
    ),
    sb(
      `user_markets?creator_wallet=eq.${encodeURIComponent(creator)}&status=eq.open&close_ts=gt.${now}` +
        `&select=market_address,series_id&limit=100`,
    ),
  ]);
  if (Array.isArray(dup) && dup.length > 0) {
    json(res, 409, { ok: false, error: 'This market is already live' });
    return;
  }
  if (Array.isArray(liveForToken) && liveForToken.length > 0) {
    json(res, 409, { ok: false, error: 'This token already has live markets' });
    return;
  }
  if (liveSeriesCount(creatorLive) >= MAX_LIVE_SERIES_PER_CREATOR) {
    json(res, 409, { ok: false, error: `You already have ${MAX_LIVE_SERIES_PER_CREATOR} live market groups` });
    return;
  }

  // user_markets.creator_wallet references users, so make sure
  // the creator row exists before inserting the market.
  await sb('users', 'POST', { wallet_address: creator }, 'resolution=ignore-duplicates');

  const row = {
    creator_wallet: creator,
    coingecko_id: coingeckoId,
    token_mint: mint,
    direction: 'yes',
    threshold_usd: startPriceUsd,
    close_ts: closeTs,
    status: 'open',
    market_id: marketId,
    market_address: address,
    token_name: name || null,
    token_symbol: symbol || null,
    token_image: image || null,
    create_tx: createTx || null,
    series_id: null,
    duration_secs: nominalDurationSecs,
  };
  const saved = await sb('user_markets', 'POST', row, 'return=representation');
  const savedRow = Array.isArray(saved) ? saved[0] : saved;
  json(res, 200, {
    ok: true,
    market: savedRow ? shapeMarket({ ...row, ...savedRow }, onChain) : shapeMarket(row, onChain),
  });
}

// POST /api/tier2?action=refresh: keeper only. The local
// Tier 2 keeper settles on chain, then calls this signed with
// the keeper wallet, same sign-in message as api/bets.ts. The
// row is synced from the market account read here, never from
// keeper-supplied values, so the record can only ever match
// chain truth. This is how Supabase learns a market resolved
// or voided: the local keeper holds no service role key.
const KEEPER_WALLET = 'H9WXQz3gKVg2SPWRvyHYtwogVSRRh3tVvFkvLDey78J9';
const AUTH_WINDOW_SECS = 600;

async function verifyKeeperAuth(body: any): Promise<void> {
  const wallet = body?.wallet;
  const message = body?.message;
  const signature = body?.signature;
  if (wallet !== KEEPER_WALLET) throw new Error('Not the keeper wallet');
  if (typeof message !== 'string' || typeof signature !== 'string') {
    throw new Error('Missing message or signature');
  }
  const parts = message.split('\n');
  if (parts.length !== 3 || parts[0] !== 'Agora sign in' || parts[1] !== `Wallet: ${wallet}`) {
    throw new Error('Bad sign in message');
  }
  const timeSecs = Number(parts[2].replace('Time: ', ''));
  if (!Number.isFinite(timeSecs)) throw new Error('Bad sign in time');
  const nowSecs = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSecs - timeSecs) > AUTH_WINDOW_SECS) throw new Error('Sign in expired');
  if (message !== `Agora sign in\nWallet: ${wallet}\nTime: ${timeSecs}`) {
    throw new Error('Bad sign in message');
  }
  const sigBytes = Uint8Array.from(Buffer.from(signature, 'base64'));
  if (sigBytes.length !== 64) throw new Error('Bad signature');
  const key = await crypto.subtle.importKey('raw', base58Decode(wallet), { name: 'Ed25519' }, false, ['verify']);
  const ok = await crypto.subtle.verify('Ed25519', key, sigBytes, new TextEncoder().encode(message));
  if (!ok) throw new Error('Signature does not match this wallet');
}

async function handleRefresh(req: any, res: any): Promise<void> {
  try {
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, error: 'POST only' });
      return;
    }
    let body: any = {};
    try {
      body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    } catch {
      body = {};
    }
    await verifyKeeperAuth(body);
    const address = typeof body.market_address === 'string' ? body.market_address.trim() : '';
    if (!isPubkey(address)) {
      json(res, 400, { ok: false, error: 'Bad market address' });
      return;
    }
    const chain = await readTier2Market(address);
    if (!chain) {
      json(res, 404, { ok: false, error: 'Market not found' });
      return;
    }
    const status = chain.status === 1 ? 'resolved' : chain.status === 2 ? 'void' : 'open';
    const patch = {
      status,
      winner_side: chain.status === 1 ? chain.winningSide : null,
      close_price_usd: chain.status === 1 ? chain.closePriceMicroUsd / 1e6 : null,
      resolved_at: chain.resolvedTs > 0 ? new Date(chain.resolvedTs * 1000).toISOString() : null,
      pool_yes_usdc: chain.yesTotalBase / 1e6,
      pool_no_usdc: chain.noTotalBase / 1e6,
      total_pool_usdc: (chain.yesTotalBase + chain.noTotalBase) / 1e6,
    };
    const updated = await sb(
      `user_markets?market_address=eq.${encodeURIComponent(address)}`,
      'PATCH',
      patch,
      'return=representation',
    );
    if (!Array.isArray(updated) || updated.length === 0) {
      json(res, 404, { ok: false, error: 'Market not found' });
      return;
    }
    json(res, 200, {
      ok: true,
      status,
      marketId: chain.marketId,
      createdTs: chain.createdTs > 0 ? chain.createdTs : null,
      startPriceTs: chain.startPriceTs > 0 ? chain.startPriceTs : null,
      closePriceTs: chain.closePriceTs > 0 ? chain.closePriceTs : null,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Refresh failed';
    const authFailure = /keeper|sign|signature/i.test(msg);
    json(res, authFailure ? 401 : 502, { ok: false, error: msg });
  }
}

async function handleMarkets(req: any, res: any): Promise<void> {
  try {
    if (req.method === 'GET') {
      await handleGet(res);
      return;
    }
    if (req.method === 'POST') {
      await handlePost(req, res);
      return;
    }
    json(res, 405, { error: 'GET or POST only' });
  } catch (e) {
    json(res, 502, {
      ok: false,
      error: 'Long Tail markets are unavailable right now. Try again in a moment.',
    });
    void e;
  }
}

const COINGECKO_API_KEY = process.env.COINGECKO_API_KEY;
const COINGECKO_PRO_BASE = 'https://pro-api.coingecko.com/api/v3';
const COINGECKO_PUBLIC_BASE = 'https://api.coingecko.com/api/v3';
const MAINNET_RPC = 'https://api.mainnet-beta.solana.com';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

const MIN_LIQUIDITY_USD = 50_000;
const MIN_VOLUME_24H_USD = 10_000;
const MIN_GT_SCORE = 60;

function usd(n: number): string {
  return '$' + Math.round(n).toLocaleString('en-US');
}

async function fetchJson(url: string, init?: any): Promise<{ status: number; data: any }> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 10_000);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { status: res.status, data };
  } finally {
    clearTimeout(t);
  }
}

async function coingecko(path: string): Promise<{ status: number; data: any }> {
  const base = COINGECKO_API_KEY ? COINGECKO_PRO_BASE : COINGECKO_PUBLIC_BASE;
  const headers: Record<string, string> = { accept: 'application/json' };
  if (COINGECKO_API_KEY) headers['x-cg-pro-api-key'] = COINGECKO_API_KEY;
  return fetchJson(`${base}${path}`, { headers });
}

// Mint and freeze authority from the mainnet mint account.
// SPL mint layout: mintAuthorityOption u32 at 0, supply u64 at
// 36, decimals at 44, isInitialized at 45, freezeAuthorityOption
// u32 at 46. Token-2022 mints keep the same first 82 bytes.
async function mintAuthorities(mint: string): Promise<
  | { kind: 'ok'; mintRevoked: boolean; freezeRevoked: boolean }
  | { kind: 'missing' }
  | { kind: 'not-a-mint' }
  | { kind: 'error' }
> {
  try {
    const { status, data } = await fetchJson(MAINNET_RPC, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getAccountInfo',
        params: [mint, { encoding: 'base64' }],
      }),
    });
    if (status !== 200 || !data || data.error) return { kind: 'error' };
    const info = data.result?.value;
    if (!info) return { kind: 'missing' };
    if (info.owner !== TOKEN_PROGRAM && info.owner !== TOKEN_2022_PROGRAM) {
      return { kind: 'not-a-mint' };
    }
    const buf = Buffer.from(info.data[0], 'base64');
    if (buf.length < 82) return { kind: 'not-a-mint' };
    return {
      kind: 'ok',
      mintRevoked: buf.readUInt32LE(0) === 0,
      freezeRevoked: buf.readUInt32LE(46) === 0,
    };
  } catch {
    return { kind: 'error' };
  }
}

async function checkToken(mint: string, creator: string): Promise<any> {
  if (!isPubkey(mint)) {
    return {
      ok: false,
      reasons: ['That is not a valid Solana contract address. Check it and try again.'],
      token: null,
      liveMarket: null,
      creatorLiveCount: null,
    };
  }
  if (creator && !isPubkey(creator)) {
    return {
      ok: false,
      reasons: ['That creator wallet address is not valid.'],
      token: null,
      liveMarket: null,
      creatorLiveCount: null,
    };
  }

  const now = Math.floor(Date.now() / 1000);
  const reasons: string[] = [];
  let token: any = null;
  let liveMarket: any = null;
  let creatorLiveCount: number | null = null;

  const [cgToken, cgInfo, auth, liveRows, creatorRows] = await Promise.all([
    coingecko(`/onchain/networks/solana/tokens/${mint}`).catch(() => ({ status: 0, data: null })),
    coingecko(`/onchain/networks/solana/tokens/${mint}/info`).catch(() => ({ status: 0, data: null })),
    mintAuthorities(mint),
    sb(
      `user_markets?token_mint=eq.${encodeURIComponent(mint)}&status=eq.open&close_ts=gt.${now}` +
        `&select=market_id,market_address,close_ts,series_id,duration_secs&order=close_ts.asc&limit=20`,
    ).catch(() => null),
    creator
      ? sb(
          `user_markets?creator_wallet=eq.${encodeURIComponent(creator)}&status=eq.open&close_ts=gt.${now}` +
            `&select=market_address,series_id&limit=100`,
        ).catch(() => null)
      : Promise.resolve(null),
  ]);

  // CoinGecko token: listing, liquidity, volume, price.
  const attrs = cgToken.data?.data?.attributes;
  if (cgToken.status === 404) {
    reasons.push('This token is not listed on CoinGecko, so it cannot have markets yet.');
  } else if (cgToken.status !== 200 || !attrs) {
    reasons.push('Could not check this token on CoinGecko right now. Try again in a moment.');
  } else {
    const liquidityUsd = Number(attrs.total_reserve_in_usd);
    const volume24hUsd = Number(attrs.volume_usd?.h24);
    const priceUsd = Number(attrs.price_usd);
    const gtScore = Number(cgInfo.data?.data?.attributes?.gt_score);
    token = {
      mint,
      coingeckoId: typeof attrs.coingecko_coin_id === 'string' ? attrs.coingecko_coin_id : null,
      name: typeof attrs.name === 'string' ? attrs.name : null,
      symbol: typeof attrs.symbol === 'string' ? attrs.symbol : null,
      image: typeof attrs.image_url === 'string' ? attrs.image_url : null,
      priceUsd: Number.isFinite(priceUsd) && priceUsd > 0 ? priceUsd : null,
      liquidityUsd: Number.isFinite(liquidityUsd) ? liquidityUsd : null,
      volume24hUsd: Number.isFinite(volume24hUsd) ? volume24hUsd : null,
      gtScore: Number.isFinite(gtScore) ? gtScore : null,
      mintAuthorityRevoked: auth.kind === 'ok' ? auth.mintRevoked : null,
      freezeAuthorityRevoked: auth.kind === 'ok' ? auth.freezeRevoked : null,
    };
    if (!token.coingeckoId) {
      reasons.push('This token is not listed on CoinGecko, so it cannot have markets yet.');
    }
    if (token.liquidityUsd === null || token.liquidityUsd < MIN_LIQUIDITY_USD) {
      reasons.push(
        `Liquidity is ${token.liquidityUsd === null ? 'unknown' : usd(token.liquidityUsd)}, below the ${usd(MIN_LIQUIDITY_USD)} minimum.`,
      );
    }
    if (token.volume24hUsd === null || token.volume24hUsd < MIN_VOLUME_24H_USD) {
      reasons.push(
        `24 hour volume is ${token.volume24hUsd === null ? 'unknown' : usd(token.volume24hUsd)}, below the ${usd(MIN_VOLUME_24H_USD)} minimum.`,
      );
    }
    if (token.gtScore === null) {
      reasons.push('Could not read the safety score for this token. Try again in a moment.');
    } else if (token.gtScore < MIN_GT_SCORE) {
      reasons.push(`Safety score is ${Math.round(token.gtScore)}, below the ${MIN_GT_SCORE} minimum.`);
    }
    if (token.priceUsd === null) {
      reasons.push('No live price for this token right now. Try again in a moment.');
    }
  }

  // Mint and freeze authority, from chain, not from CoinGecko.
  if (auth.kind === 'missing') {
    reasons.push('This contract address was not found on Solana. Check the address and try again.');
  } else if (auth.kind === 'not-a-mint') {
    reasons.push('That address is not a token. Paste the token contract address.');
  } else if (auth.kind === 'error') {
    reasons.push('Could not check this token right now. Try again in a moment.');
  } else {
    if (!auth.mintRevoked) {
      reasons.push('More of this token can still be created, so the supply is not fixed. It cannot have markets.');
    }
    if (!auth.freezeRevoked) {
      reasons.push('Wallets holding this token can still be frozen. It cannot have markets.');
    }
  }

  // One live series per token, max 3 live series per creator.
  // Any open leg blocks a new series for the token, and the
  // link points at the earliest closing leg of the live market groups.
  if (liveRows === null) {
    reasons.push('Could not check for existing markets right now. Try again in a moment.');
  } else if (Array.isArray(liveRows) && liveRows.length > 0) {
    const row = liveRows[0];
    liveMarket = {
      marketId: row.market_id === null || row.market_id === undefined ? null : Number(row.market_id),
      address: row.market_address || null,
      closeTs: Number(row.close_ts),
      seriesId: row.series_id ? String(row.series_id) : null,
      durationSecs:
        row.duration_secs === null || row.duration_secs === undefined
          ? null
          : Number(row.duration_secs),
    };
    reasons.push('This token already has a live market groups. Bet on that one instead.');
  }
  if (creator) {
    if (creatorRows === null) {
      reasons.push('Could not check your live markets right now. Try again in a moment.');
    } else if (Array.isArray(creatorRows)) {
      creatorLiveCount = liveSeriesCount(creatorRows);
      if (creatorLiveCount >= MAX_LIVE_SERIES_PER_CREATOR) {
        reasons.push(
          `You already have ${creatorLiveCount} live market groups. The limit is ${MAX_LIVE_SERIES_PER_CREATOR} at a time, wait for one to close.`,
        );
      }
    }
  }

  return {
    ok: reasons.length === 0,
    reasons,
    token,
    liveMarket,
    creatorLiveCount,
  };
}

async function handleCheck(req: any, res: any): Promise<void> {
  if (req.method !== 'POST') {
    json(res, 405, { error: 'POST only' });
    return;
  }
  let body: any = {};
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
  } catch {
    body = {};
  }
  const mint = typeof body.mint === 'string' ? body.mint.trim() : '';
  const creator = typeof body.creator === 'string' ? body.creator.trim() : '';
  json(res, 200, await checkToken(mint, creator));
}

// Recorder co-sign. The recorder is the house wallet, its
// secret is already in Supabase Edge Function secrets for the keeper. The program
// config holds the recorder pubkey and refuses creation
// without its signature, so this endpoint is the only door:
// checks pass here first, then the recorder signs, then the
// creator signs in their wallet and pays.
const USDC_MINT_DEVNET = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';

function pda(seeds: (Buffer | Uint8Array)[], programId: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(seeds, programId)[0];
}


// Program config, 153 bytes: creator fee lamports at 40, seed
// base units at 48, legacy duration at 56, grace at 65,
// recorder at 73, and the four series durations as i64 values
// at 121. Fee, seed and durations are read live from chain
// here, never held as constants, so the amounts and durations
// returned to the site always match what the program charges
// and opens. A config shorter than 153 bytes, or any series
// duration unset, means series creation is not switched on.
async function readTier2Config(connection: Connection): Promise<{
  creatorFeeSol: number;
  seedUsdcPerMarket: number;
  seriesDurationsSecs: number[];
} | null> {
  const programId = new PublicKey(TIER2_PROGRAM_ID);
  const config = pda([Buffer.from('t2config')], programId);
  const info = await connection.getAccountInfo(config).catch(() => null);
  if (!info || !info.owner.equals(programId) || info.data.length < 153) return null;
  const buf = Buffer.from(info.data);
  const seriesDurationsSecs = [121, 129, 137, 145].map((offset) =>
    Number(buf.readBigInt64LE(offset)),
  );
  if (seriesDurationsSecs.some((secs) => !(secs > 0))) return null;
  if (new Set(seriesDurationsSecs).size !== seriesDurationsSecs.length) return null;
  return {
    creatorFeeSol: Number(buf.readBigUInt64LE(40)) / 1_000_000_000,
    seedUsdcPerMarket: Number(buf.readBigUInt64LE(48)) / 1_000_000,
    seriesDurationsSecs,
  };
}

// Fresh start price with its exact timestamp, fetched at
// prepare time so the price and the timestamp always come
// from the same source. First choice is CoinGecko
// simple/price with include_last_updated_at for the token
// CoinGecko id: the price used is that reply's price and
// the timestamp is its last_updated_at, rejected when over
// 300 seconds old. When that route has no usable price or
// timestamp, a fresh onchain token price is fetched and
// stamped with the server fetch time, which the recorder
// signature attests. The older check price is never paired
// with a newer timestamp.
async function fetchFreshStartPrice(
  token: any,
  mint: string,
): Promise<
  | { priceUsd: number; startPriceTs: number; source: string }
  | { error: string }
> {
  if (token.coingeckoId) {
    try {
      const res = await coingecko(
        `/simple/price?ids=${encodeURIComponent(token.coingeckoId)}` +
          '&vs_currencies=usd&include_last_updated_at=true',
      );
      const entry = res.data?.[token.coingeckoId];
      const priceUsd = Number(entry?.usd);
      if (res.status === 200 && priceUsd > 0) {
        const updatedAt = Number(entry?.last_updated_at);
        if (Number.isFinite(updatedAt) && updatedAt > 0) {
          const now = Math.floor(Date.now() / 1000);
          if (now - updatedAt > START_PRICE_MAX_AGE_SECS) {
            return {
              error: 'The live price for this token is stale. Try again in a moment.',
            };
          }
          // The program accepts a start stamp at most 60
          // seconds ahead of the chain clock at creation.
          if (updatedAt - now > 60) {
            return {
              error: 'Could not read a fresh price for this token. Try again in a moment.',
            };
          }
          return { priceUsd, startPriceTs: Math.floor(updatedAt), source: 'coingecko' };
        }
        // Price with no timestamp: stamp the server fetch
        // time for this exact reply, attested by the recorder.
        return {
          priceUsd,
          startPriceTs: Math.floor(Date.now() / 1000),
          source: 'server-fetch',
        };
      }
    } catch {
      // Fall through to the fresh onchain fetch below.
    }
  }
  try {
    const res = await coingecko(`/onchain/networks/solana/tokens/${mint}`);
    const priceUsd = Number(res.data?.data?.attributes?.price_usd);
    if (res.status === 200 && priceUsd > 0) {
      return {
        priceUsd,
        startPriceTs: Math.floor(Date.now() / 1000),
        source: 'server-fetch',
      };
    }
  } catch {
    // Reported as unavailable below.
  }
  return { error: 'Could not read a fresh price for this token. Try again in a moment.' };
}

async function handlePrepareCreate(req: any, res: any): Promise<void> {
  if (req.method !== 'POST') {
    json(res, 405, { error: 'POST only' });
    return;
  }
  let body: any = {};
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
  } catch {
    body = {};
  }
  const mint = typeof body.mint === 'string' ? body.mint.trim() : '';
  const creator = typeof body.creator === 'string' ? body.creator.trim() : '';
  if (!isPubkey(creator)) {
    json(res, 200, { ok: false, reasons: ['Connect your wallet first, then create the markets.'] });
    return;
  }
  // Every check runs again here. A check result from the
  // browser is never taken on trust for the recorder signature.
  const check = await checkToken(mint, creator);
  if (!check.ok || !check.token) {
    json(res, 200, { ok: false, reasons: check.reasons, token: check.token, liveMarket: check.liveMarket });
    return;
  }
  const token = check.token;
  // Fresh start price and its exact timestamp, from one
  // source, never the check price with a new stamp.
  const fresh = await fetchFreshStartPrice(token, mint);
  if ('error' in fresh) {
    json(res, 200, { ok: false, reasons: [fresh.error], token, liveMarket: check.liveMarket });
    return;
  }
  const startPriceMicroUsd = Math.round(fresh.priceUsd * 1_000_000);
  if (!(startPriceMicroUsd > 0)) {
    json(res, 200, { ok: false, reasons: ['This token price is too small to start markets.'] });
    return;
  }
  const startPriceUsd = startPriceMicroUsd / 1_000_000;
  const startPriceTs = fresh.startPriceTs;
  const walletSecret = process.env.DEPLOY_WALLET_SECRET;
  if (!walletSecret) {
    json(res, 500, { ok: false, error: 'Market creation is unavailable right now. Try again in a moment.' });
    return;
  }
  let recorder: Keypair;
  try {
    recorder = Keypair.fromSecretKey(base58Decode(walletSecret.trim()));
  } catch {
    json(res, 500, { ok: false, error: 'Market creation is unavailable right now. Try again in a moment.' });
    return;
  }
  if (recorder.publicKey.toBase58() !== KEEPER_WALLET) {
    json(res, 500, { ok: false, error: 'Market creation is unavailable right now. Try again in a moment.' });
    return;
  }
  try {
    const programId = new PublicKey(TIER2_PROGRAM_ID);
    const creatorKey = new PublicKey(creator);
    const houseKey = new PublicKey(KEEPER_WALLET);
    const mintKey = new PublicKey(mint);
    const usdcMint = new PublicKey(USDC_MINT_DEVNET);
    const config = pda([Buffer.from('t2config')], programId);
    const seedVault = pda([Buffer.from('t2seedvault')], programId);
    const connection = new Connection(DEVNET_RPC, 'confirmed');
    // Fee, seed and durations come from the config account on
    // chain. If the series durations are not set there, series
    // creation fails plainly here instead of guessing values.
    const chainConfig = await readTier2Config(connection);
    if (!chainConfig) {
      json(res, 200, {
        ok: false,
        reasons: ['Market creation is not switched on yet. Try again in a moment.'],
      });
      return;
    }
    const durations = chainConfig.seriesDurationsSecs;
    // One base id for the series, one distinct market id per
    // leg. The series id is the first market id as a string.
    const baseMarketId = Date.now() * 1000 + Math.floor(Math.random() * 1000);
    // Expected close per leg: the next UTC calendar
    // boundary for the nominal duration from now, rolling
    // one boundary when under 300 seconds remains. The
    // program sets the exact close from the chain clock at
    // creation, so a slow signature across a boundary can
    // move it, and the site reads the chain close back.
    const preparedAt = Math.floor(Date.now() / 1000);
    const legs = durations.map((durationSecs, durationIndex) => {
      const marketId = baseMarketId + durationIndex;
      const idBytes = Buffer.alloc(8);
      idBytes.writeBigUInt64LE(BigInt(marketId));
      const market = pda([Buffer.from('t2market'), idBytes], programId);
      return {
        marketId,
        idBytes,
        market,
        durationSecs,
        durationIndex,
        closeTs: alignedCloseTs(preparedAt, durationSecs),
      };
    });
    const seriesId = String(legs[0].marketId);
    const coingeckoIdBytes = Buffer.alloc(32);
    coingeckoIdBytes.write(String(token.coingeckoId).slice(0, 32), 'utf8');
    const priceBytes = Buffer.alloc(8);
    priceBytes.writeBigUInt64LE(BigInt(startPriceMicroUsd));
    const startPriceTsBytes = Buffer.alloc(8);
    startPriceTsBytes.writeBigInt64LE(BigInt(startPriceTs));
    // CreateSeriesMarket, instruction 10, same accounts as the
    // legacy create. Args append start_price_ts i64 after
    // duration_index. The program charges the creator fee
    // only on the first leg, seeds every leg with the config
    // seed, takes each leg duration from the config list by
    // index, closes each leg at its UTC calendar boundary,
    // and stores start_price_ts in reserved[0..8], so nothing
    // about amounts, durations, closes or the start stamp is
    // decided by this endpoint beyond the attested price or
    // by the browser.
    const legInstruction = (leg: (typeof legs)[number]): TransactionInstruction => {
      const vault = pda([Buffer.from('t2vault'), leg.market.toBuffer()], programId);
      const housePosition = pda(
        [Buffer.from('t2position'), leg.market.toBuffer(), houseKey.toBuffer()],
        programId,
      );
      return new TransactionInstruction({
        programId,
        keys: [
          { pubkey: creatorKey, isSigner: true, isWritable: true },
          { pubkey: houseKey, isSigner: false, isWritable: true },
          { pubkey: config, isSigner: false, isWritable: true },
          { pubkey: leg.market, isSigner: false, isWritable: true },
          { pubkey: vault, isSigner: false, isWritable: true },
          { pubkey: housePosition, isSigner: false, isWritable: true },
          { pubkey: seedVault, isSigner: false, isWritable: true },
          { pubkey: usdcMint, isSigner: false, isWritable: false },
          { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
          { pubkey: recorder.publicKey, isSigner: true, isWritable: false },
        ],
        data: Buffer.concat([
          Buffer.from([10]),
          leg.idBytes,
          mintKey.toBuffer(),
          coingeckoIdBytes,
          priceBytes,
          Buffer.from([leg.durationIndex]),
          startPriceTsBytes,
        ]),
      });
    };
    // Creator fee at resolve lands in the creator USDC
    // account, make sure it exists in the first transaction.
    const creatorAta = getAssociatedTokenAddressSync(usdcMint, creatorKey);
    const ataInfo = await connection.getAccountInfo(creatorAta).catch(() => null);
    const { blockhash } = await connection.getLatestBlockhash('confirmed');
    const MAX_TX_BYTES = 1232;
    // Build one candidate transaction for a group of legs and
    // measure its real serialized size. A compute budget is
    // added only when the group is big enough to need the
    // headroom and the serialized size still fits: four legs
    // in one transaction, or any group carrying the token
    // account creation. Smaller groups keep the default budget.
    const buildTx = (group: typeof legs, withAta: boolean): Transaction | null => {
      const attempts: boolean[] = group.length > 2 || withAta ? [true, false] : [false];
      for (const withBudget of attempts) {
        const tx = new Transaction();
        if (withBudget) {
          tx.add(
            ComputeBudgetProgram.setComputeUnitLimit({
              units: Math.min(1_400_000, 350_000 * group.length + (withAta ? 50_000 : 0)),
            }),
          );
        }
        if (withAta) {
          tx.add(createAssociatedTokenAccountInstruction(creatorKey, creatorAta, creatorKey, usdcMint));
        }
        for (const leg of group) tx.add(legInstruction(leg));
        tx.recentBlockhash = blockhash;
        tx.feePayer = creatorKey;
        tx.partialSign(recorder);
        // serialize throws when the transaction is too large
        // instead of returning a size, that attempt just fails
        // and the caller splits the legs smaller.
        let size = 0;
        try {
          size = tx.serialize({ requireAllSignatures: false }).length;
        } catch {
          continue;
        }
        if (size <= MAX_TX_BYTES) return tx;
      }
      return null;
    };
    // One transaction for the whole series when it fits,
    // otherwise two legs per transaction, in duration index
    // order so the fee leg always lands first.
    let txs: Transaction[] | null = null;
    const whole = buildTx(legs, !ataInfo);
    if (whole) {
      txs = [whole];
    } else {
      const first = buildTx(legs.slice(0, 2), !ataInfo);
      const second = buildTx(legs.slice(2), false);
      if (first && second) txs = [first, second];
    }
    if (!txs) {
      json(res, 502, { ok: false, error: 'Could not get the markets ready. Try again in a moment.' });
      return;
    }
    json(res, 200, {
      ok: true,
      transactions: txs.map((tx) =>
        tx.serialize({ requireAllSignatures: false }).toString('base64'),
      ),
      markets: legs.map((leg) => ({
        marketId: leg.marketId,
        address: leg.market.toBase58(),
        durationSecs: leg.durationSecs,
        closeTs: leg.closeTs,
      })),
      seriesId,
      token: { ...token, priceUsd: startPriceUsd },
      startPriceUsd,
      startPriceTs,
      startPriceSource: fresh.source,
      creatorFeeSol: chainConfig.creatorFeeSol,
      seedUsdcPerMarket: chainConfig.seedUsdcPerMarket,
      seriesSeedUsdc: chainConfig.seedUsdcPerMarket * legs.length,
    });
  } catch {
    json(res, 502, { ok: false, error: 'Could not get the markets ready. Try again in a moment.' });
  }
}

// Sell quote maths, mirroring program-tier2 state::sell_payout
// exactly: win payout is stake over side total times 98 percent
// of the pool, live value is win payout times the side win
// probability from the live price against the start price
// (lognormal, config sigma, time left), less the config sell
// fee. The program recomputes this on chain from the attested
// price, so this quote is a preview, never the authority.
function normCdf(z: number): number {
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t +
      0.254829592) *
      t *
      Math.exp(-x * x);
  return 0.5 * (1 + sign * erf);
}

function sellQuoteBase(args: {
  stakeBase: number;
  side: number;
  sideTotalBase: number;
  poolBase: number;
  effectivePoolBase: number;
  maxPayoutBase: number;
  startPriceMicroUsd: number;
  livePriceMicroUsd: number;
  secsLeft: number;
  sigmaBps: number;
  sellFeeBps: number;
}): { payoutBase: number; winProbability: number; capped: boolean } | null {
  const { stakeBase, side, sideTotalBase, poolBase, effectivePoolBase, maxPayoutBase } = args;
  if (!(stakeBase > 0) || !(sideTotalBase > 0) || !(poolBase > 0)) return null;
  if (!(effectivePoolBase > 0) || !(maxPayoutBase > 0)) return null;
  if (stakeBase > sideTotalBase) return null;
  if (!(args.startPriceMicroUsd > 0) || !(args.livePriceMicroUsd > 0)) return null;
  if (!(args.sigmaBps > 0) || args.sellFeeBps >= 10_000) return null;
  const tau = Math.max(30, args.secsLeft);
  const sigma = (args.sigmaBps / 10_000) * Math.sqrt(tau / 3600);
  const z = Math.log(args.livePriceMicroUsd / args.startPriceMicroUsd) / sigma;
  const pYes = Math.min(0.99, Math.max(0.01, normCdf(z)));
  const pSide = side === 1 ? pYes : 1 - pYes;
  // Win payout from the resolve distributable of the
  // effective pool: fees on the smaller of stake totals and
  // effective pool, matching the program.
  const feeBase = Math.min(poolBase, effectivePoolBase);
  const distributable = effectivePoolBase
    - Math.floor((feeBase * 150) / 10_000)
    - Math.floor((feeBase * 50) / 10_000);
  const winPayout = (stakeBase / sideTotalBase) * distributable;
  const value = winPayout * pSide * (1 - args.sellFeeBps / 10_000);
  const uncapped = Math.floor(value);
  const payoutBase = Math.min(uncapped, maxPayoutBase);
  if (!(payoutBase >= 1) || payoutBase >= effectivePoolBase) return null;
  return { payoutBase, winProbability: pSide, capped: payoutBase < uncapped };
}


// Long Tail sell history, 12 Dec 2026. A full sell leaves a
// zero position, which the profile position list drops, so
// the sell showed nowhere. long_tail_sells is the record:
// prepare-sell writes the quote, record-sell confirms it from
// the landed transaction, sell-history backfills any sell the
// table missed by scanning recent wallet transactions.
async function sellMarketMeta(marketAddress: string, chain: any): Promise<any> {
  let row: any = null;
  try {
    const rows = await sb(
      `user_markets?market_address=eq.${encodeURIComponent(marketAddress)}&select=${SELECT}&limit=1`,
    );
    row = Array.isArray(rows) ? rows[0] : null;
  } catch {
    row = null;
  }
  const nominal = [1800, 3600, 14400, 86400];
  let durationSecs = row ? legacyDurationSecs(row) : null;
  if (!durationSecs && chain && chain.closeTs > chain.createdTs) {
    const raw = chain.closeTs - chain.createdTs;
    const nearest = nominal.reduce((a, b) => (Math.abs(b - raw) < Math.abs(a - raw) ? b : a));
    durationSecs = Math.abs(nearest - raw) <= 900 ? nearest : raw;
  }
  return {
    market_id: chain?.marketId ?? (row?.market_id === null || row?.market_id === undefined ? null : Number(row.market_id)),
    series_id: row?.series_id === null || row?.series_id === undefined ? null : Number(row.series_id),
    token_mint: chain?.tokenMint || row?.token_mint || null,
    coingecko_id: chain?.coingeckoId || row?.coingecko_id || null,
    token_symbol: row?.token_symbol || null,
    token_name: row?.token_name || null,
    token_image: row?.token_image || null,
    duration_secs: durationSecs,
  };
}

function shapeSell(row: any): any {
  const num = (v: unknown): number | null =>
    v === null || v === undefined || v === '' ? null : Number(v);
  return {
    id: row.id,
    wallet: row.wallet_address,
    marketAddress: row.market_address,
    marketId: num(row.market_id),
    seriesId: row.series_id === null || row.series_id === undefined ? null : String(row.series_id),
    mint: row.token_mint,
    coingeckoId: row.coingecko_id,
    symbol: row.token_symbol,
    name: row.token_name,
    image: row.token_image,
    durationSecs: num(row.duration_secs),
    side: Number(row.side),
    stakeUsdc: Number(row.stake_usdc),
    sharesSold: num(row.shares_sold),
    payoutUsdc: num(row.payout_usdc),
    minPayoutUsdc: num(row.min_payout_usdc),
    sellPriceCents: num(row.sell_price_cents),
    poolSplitPercent: num(row.pool_split_percent),
    winProbability: num(row.win_probability),
    sellFeeBps: num(row.sell_fee_bps),
    livePriceUsd: num(row.live_price_usd),
    quoteTs: num(row.quote_ts),
    txSignature: row.tx_signature,
    soldAt: row.sold_at,
  };
}

async function recordSellQuote(args: {
  wallet: string;
  marketAddress: string;
  chain: any;
  side: number;
  stakeBase: number;
  sharesSold: number;
  payoutBase: number;
  minPayoutBase: number;
  sellPriceCents: number;
  poolSplitPercent: number;
  winProbability: number;
  sellFeeBps: number;
  livePriceUsd: number;
  livePriceMicroUsd: number;
  quoteTs: number;
}): Promise<void> {
  const meta = await sellMarketMeta(args.marketAddress, args.chain);
  const row = {
    wallet_address: args.wallet,
    market_address: args.marketAddress,
    ...meta,
    side: args.side,
    stake_usdc: args.stakeBase / 1_000_000,
    shares_sold: args.sharesSold,
    payout_usdc: args.payoutBase / 1_000_000,
    min_payout_usdc: args.minPayoutBase / 1_000_000,
    sell_price_cents: args.sellPriceCents,
    pool_split_percent: args.poolSplitPercent,
    win_probability: args.winProbability,
    sell_fee_bps: args.sellFeeBps,
    live_price_usd: args.livePriceUsd,
    live_price_micro_usd: args.livePriceMicroUsd,
    quote_ts: args.quoteTs,
    status: 'quoted',
    updated_at: new Date().toISOString(),
  };
  // One row per exact co-signed quote: a retried prepare for
  // the same quote refreshes it, never duplicates. Select then
  // insert or update, because the quote key is a partial unique
  // index and PostgREST on_conflict cannot name its predicate.
  const existing = await sb(
    `long_tail_sells?wallet_address=eq.${encodeURIComponent(args.wallet)}` +
      `&market_address=eq.${encodeURIComponent(args.marketAddress)}` +
      `&side=eq.${args.side}&stake_usdc=eq.${args.stakeBase / 1_000_000}` +
      `&quote_ts=eq.${args.quoteTs}&live_price_micro_usd=eq.${args.livePriceMicroUsd}` +
      `&select=id,status&limit=1`,
  );
  const hit = Array.isArray(existing) ? existing[0] : null;
  if (hit && hit.status === 'confirmed') return;
  if (hit) {
    await sb(`long_tail_sells?id=eq.${hit.id}`, 'PATCH', row, 'return=minimal');
    return;
  }
  await sb('long_tail_sells', 'POST', row, 'return=minimal');
}

interface ChainSell {
  wallet: string;
  marketAddress: string;
  side: number;
  stakeBase: number;
  livePriceMicroUsd: number;
  quoteTs: number;
  minPayoutBase: number;
  payoutBase: number;
  marketIdFromLog: number | null;
  blockTime: number;
}

// Parse every SellShares instruction in one landed
// transaction. The seller must be a signer, the market,
// side, stake, live price and quote time come from the
// instruction the recorder co-signed, and the payout comes
// from the program log, so a caller cannot invent a sell.
async function parseChainSells(signature: string): Promise<ChainSell[]> {
  const connection = new Connection(DEVNET_RPC, 'confirmed');
  const tx: any = await connection.getTransaction(signature, {
    maxSupportedTransactionVersion: 0,
  });
  if (!tx || tx.meta?.err || !tx.blockTime) return [];
  const message: any = tx.transaction.message;
  const staticKeys: string[] = (message.staticAccountKeys || message.accountKeys || []).map(
    (k: any) => (typeof k === 'string' ? k : k.toBase58()),
  );
  const loaded = tx.meta?.loadedAddresses;
  const keys = [
    ...staticKeys,
    ...((loaded?.writable || []).map((k: any) => k.toBase58())),
    ...((loaded?.readonly || []).map((k: any) => k.toBase58())),
  ];
  const isSigner = (index: number): boolean => {
    if (typeof message.isAccountSigner === 'function') return message.isAccountSigner(index);
    return index < Number(message.header?.numRequiredSignatures || 0);
  };
  const logs: string[] = Array.isArray(tx.meta?.logMessages) ? tx.meta.logMessages : [];
  const logSells = logs
    .map((line) => line.match(/Tier 2 sell: market (\d+) side (\d+) stake (\d+) payout (\d+) base units/))
    .filter(Boolean)
    .map((m: any) => ({
      marketId: Number(m[1]),
      side: Number(m[2]),
      stakeBase: Number(m[3]),
      payoutBase: Number(m[4]),
    }));
  const instructions: any[] = message.compiledInstructions || message.instructions || [];
  const sells: ChainSell[] = [];
  let logIndex = 0;
  for (const ix of instructions) {
    if (keys[ix.programIdIndex] !== TIER2_PROGRAM_ID) continue;
    const data: Uint8Array = ix.data instanceof Uint8Array
      ? ix.data
      : typeof ix.data === 'string'
        ? base58Decode(ix.data)
        : new Uint8Array(ix.data || []);
    if (data.length < 34 || data[0] !== 13) continue;
    const accountIndexes: number[] = ix.accountKeyIndexes || ix.accounts || [];
    if (accountIndexes.length < 2) continue;
    const walletIndex = accountIndexes[0];
    const wallet = keys[walletIndex];
    const marketAddress = keys[accountIndexes[1]];
    if (!wallet || !marketAddress || !isSigner(walletIndex)) continue;
    const buf = Buffer.from(data);
    const side = buf[1];
    const stakeBase = Number(buf.readBigUInt64LE(2));
    const livePriceMicroUsd = Number(buf.readBigUInt64LE(10));
    const quoteTs = Number(buf.readBigInt64LE(18));
    const minPayoutBase = Number(buf.readBigUInt64LE(26));
    const log = logSells[logIndex] || null;
    logIndex += 1;
    if (!log || log.side !== side || log.stakeBase !== stakeBase) continue;
    sells.push({
      wallet,
      marketAddress,
      side,
      stakeBase,
      livePriceMicroUsd,
      quoteTs,
      minPayoutBase,
      payoutBase: log.payoutBase,
      marketIdFromLog: log.marketId,
      blockTime: tx.blockTime,
    });
  }
  return sells;
}

async function confirmChainSell(
  signature: string,
  sell: ChainSell,
  quoteHint?: any,
): Promise<any> {
  const existing = await sb(
    `long_tail_sells?tx_signature=eq.${encodeURIComponent(signature)}&select=*&limit=1`,
  );
  if (Array.isArray(existing) && existing[0]) return existing[0];

  const chain = await readTier2Market(sell.marketAddress).catch(() => null);
  const meta = await sellMarketMeta(sell.marketAddress, chain);
  if (sell.marketIdFromLog && !meta.market_id) meta.market_id = sell.marketIdFromLog;

  // Exact quote row written by prepare-sell, matched on every
  // field the landed instruction carries.
  const quoteRows = await sb(
    `long_tail_sells?wallet_address=eq.${encodeURIComponent(sell.wallet)}` +
      `&market_address=eq.${encodeURIComponent(sell.marketAddress)}` +
      `&side=eq.${sell.side}&stake_usdc=eq.${sell.stakeBase / 1_000_000}` +
      `&quote_ts=eq.${sell.quoteTs}&live_price_micro_usd=eq.${sell.livePriceMicroUsd}` +
      `&status=eq.quoted&select=*&order=created_at.desc&limit=1`,
  );
  const quoteRow = Array.isArray(quoteRows) ? quoteRows[0] : null;

  // Quote hint from the browser only fills display fields the
  // chain does not carry, and only when it matches the landed
  // instruction exactly. Seller, stake and payout stay chain.
  const hint = quoteHint && typeof quoteHint === 'object' ? quoteHint : null;
  const hintMatches = hint &&
    Number(hint.side) === sell.side &&
    Math.round(Number(hint.stakeUsdc) * 1_000_000) === sell.stakeBase &&
    Number(hint.quoteTs) === sell.quoteTs &&
    Math.round(Number(hint.livePriceUsd) * 1_000_000) === sell.livePriceMicroUsd;
  const sharesSold = quoteRow?.shares_sold !== null && quoteRow?.shares_sold !== undefined
    ? Number(quoteRow.shares_sold)
    : hintMatches && Number(hint.sharesSold) > 0
      ? Number(hint.sharesSold)
      : null;
  const payoutUsdc = sell.payoutBase / 1_000_000;
  const patch = {
    ...meta,
    shares_sold: sharesSold,
    payout_usdc: payoutUsdc,
    min_payout_usdc: sell.minPayoutBase / 1_000_000,
    sell_price_cents: sharesSold && sharesSold > 0 ? (payoutUsdc / sharesSold) * 100 : null,
    pool_split_percent: quoteRow?.pool_split_percent ?? (hintMatches ? Number(hint.poolSplitPercent) : null),
    win_probability: quoteRow?.win_probability ?? (hintMatches ? Number(hint.winProbability) : null),
    sell_fee_bps: quoteRow?.sell_fee_bps ?? (hintMatches ? Number(hint.sellFeeBps) : null),
    live_price_usd: sell.livePriceMicroUsd / 1_000_000,
    live_price_micro_usd: sell.livePriceMicroUsd,
    quote_ts: sell.quoteTs,
    status: 'confirmed',
    tx_signature: signature,
    sold_at: new Date(sell.blockTime * 1000).toISOString(),
    updated_at: new Date().toISOString(),
  };
  if (quoteRow) {
    const updated = await sb(
      `long_tail_sells?id=eq.${quoteRow.id}`,
      'PATCH',
      patch,
      'return=representation',
    );
    return Array.isArray(updated) ? updated[0] : { ...quoteRow, ...patch };
  }
  const inserted = await sb(
    'long_tail_sells?on_conflict=tx_signature',
    'POST',
    {
      wallet_address: sell.wallet,
      market_address: sell.marketAddress,
      side: sell.side,
      stake_usdc: sell.stakeBase / 1_000_000,
      ...patch,
    },
    'resolution=merge-duplicates,return=representation',
  );
  return Array.isArray(inserted) ? inserted[0] : inserted;
}

const sellBackfillCache = new Map<string, { at: number; scanned: Set<string> }>();

// Backfill sells the table missed: recent wallet transactions
// are checked for SellShares instructions and any unrecorded
// sell is confirmed from chain. Bounded to the latest 60
// signatures and cached per wallet for a minute, with scanned
// signatures remembered per instance, so the 15 second
// profile poll does not reparse the same transactions.
async function backfillWalletSells(wallet: string): Promise<void> {
  const cached = sellBackfillCache.get(wallet);
  if (cached && Date.now() - cached.at < 60_000) return;
  const scanned = cached?.scanned || new Set<string>();
  sellBackfillCache.set(wallet, { at: Date.now(), scanned });
  const connection = new Connection(DEVNET_RPC, 'confirmed');
  const signatures = await connection.getSignaturesForAddress(new PublicKey(wallet), {
    limit: 60,
  });
  const recorded = await sb(
    `long_tail_sells?wallet_address=eq.${encodeURIComponent(wallet)}&status=eq.confirmed&select=tx_signature&limit=1000`,
  );
  const recordedSigs = new Set(
    (Array.isArray(recorded) ? recorded : []).map((r: any) => r.tx_signature),
  );
  const todo = signatures
    .filter((s) => !s.err && !recordedSigs.has(s.signature) && !scanned.has(s.signature))
    .map((s) => s.signature);
  for (let start = 0; start < todo.length; start += 8) {
    await Promise.all(todo.slice(start, start + 8).map(async (signature) => {
      scanned.add(signature);
      try {
        const sells = await parseChainSells(signature);
        for (const sell of sells) {
          if (sell.wallet === wallet) await confirmChainSell(signature, sell);
        }
      } catch {
        // One unreadable transaction never blocks history.
        scanned.delete(signature);
      }
    }));
  }
  if (scanned.size > 500) {
    sellBackfillCache.set(wallet, { at: Date.now(), scanned: new Set([...scanned].slice(-250)) });
  }
}

async function handleRecordSell(req: any, res: any): Promise<void> {
  if (req.method !== 'POST') {
    json(res, 405, { error: 'POST only' });
    return;
  }
  let body: any = {};
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
  } catch {
    body = {};
  }
  const wallet = typeof body.wallet === 'string' ? body.wallet.trim() : '';
  const signature = typeof body.tx_signature === 'string' ? body.tx_signature.trim() : '';
  if (!isPubkey(wallet) || !/^[1-9A-HJ-NP-Za-km-z]{64,96}$/.test(signature)) {
    json(res, 400, { ok: false, error: 'Missing wallet or transaction.' });
    return;
  }
  try {
    const sells = await parseChainSells(signature);
    const mine = sells.filter((sell) => sell.wallet === wallet);
    if (mine.length === 0) {
      json(res, 404, { ok: false, error: 'No Long Tail sell found in that transaction.' });
      return;
    }
    const rows = [];
    for (const sell of mine) rows.push(await confirmChainSell(signature, sell, body.quote));
    json(res, 200, { ok: true, sells: rows.map(shapeSell) });
  } catch {
    json(res, 502, { ok: false, error: 'Could not record that sell yet. It will backfill from chain.' });
  }
}

async function handleSellHistory(req: any, res: any): Promise<void> {
  let wallet = '';
  if (req.query && typeof req.query.wallet === 'string') wallet = req.query.wallet.trim();
  if (!wallet && req.body && typeof req.body === 'object') {
    wallet = typeof req.body.wallet === 'string' ? req.body.wallet.trim() : '';
  }
  if (!isPubkey(wallet)) {
    json(res, 400, { ok: false, error: 'Missing wallet.' });
    return;
  }
  try {
    await backfillWalletSells(wallet).catch(() => undefined);
    const rows = await sb(
      `long_tail_sells?wallet_address=eq.${encodeURIComponent(wallet)}&status=eq.confirmed` +
        `&select=*&order=sold_at.desc&limit=200`,
    );
    json(res, 200, {
      ok: true,
      sells: (Array.isArray(rows) ? rows : []).map(shapeSell),
    });
  } catch {
    json(res, 502, { ok: false, error: 'Sell history is unavailable right now. Trying again.' });
  }
}

async function handlePrepareSell(req: any, res: any): Promise<void> {
  if (req.method !== 'POST') {
    json(res, 405, { error: 'POST only' });
    return;
  }
  let body: any = {};
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
  } catch {
    body = {};
  }
  const marketAddress = typeof body.market === 'string' ? body.market.trim() : '';
  const bettor = typeof body.bettor === 'string' ? body.bettor.trim() : '';
  const side = Number(body.side);
  const stakeBase = Math.floor(Number(body.stakeBaseUnits));
  if (!isPubkey(marketAddress) || !isPubkey(bettor)) {
    json(res, 200, { ok: false, reasons: ['Connect your wallet first, then sell.'] });
    return;
  }
  if (side !== 1 && side !== 2) {
    json(res, 200, { ok: false, reasons: ['Pick Yes or No shares to sell.'] });
    return;
  }
  if (!Number.isFinite(stakeBase) || stakeBase < 10_000) {
    json(res, 200, { ok: false, reasons: ['Sell at least 0.01 USDC of stake.'] });
    return;
  }
  const walletSecret = process.env.DEPLOY_WALLET_SECRET;
  if (!walletSecret) {
    json(res, 500, { ok: false, error: 'Selling is unavailable right now. Try again in a moment.' });
    return;
  }
  let recorder: Keypair;
  try {
    recorder = Keypair.fromSecretKey(base58Decode(walletSecret.trim()));
  } catch {
    json(res, 500, { ok: false, error: 'Selling is unavailable right now. Try again in a moment.' });
    return;
  }
  if (recorder.publicKey.toBase58() !== KEEPER_WALLET) {
    json(res, 500, { ok: false, error: 'Selling is unavailable right now. Try again in a moment.' });
    return;
  }
  try {
    const market = await readTier2Market(marketAddress);
    if (!market) {
      json(res, 200, { ok: false, reasons: ['That market was not found.'] });
      return;
    }
    const now = Math.floor(Date.now() / 1000);
    if (market.status !== 0 || now >= market.closeTs) {
      json(res, 200, { ok: false, reasons: ['This market has closed, selling is over. Claim after the result.'] });
      return;
    }
    if (bettor === market.creator) {
      json(res, 200, { ok: false, reasons: ['You created this market, so you hold no shares to sell.'] });
      return;
    }
    if (bettor === KEEPER_WALLET) {
      json(res, 200, { ok: false, reasons: ['The house seed cannot be sold.'] });
      return;
    }
    const programId = new PublicKey(TIER2_PROGRAM_ID);
    const bettorKey = new PublicKey(bettor);
    const marketKey = new PublicKey(marketAddress);
    const usdcMint = new PublicKey(USDC_MINT_DEVNET);
    const config = pda([Buffer.from('t2config')], programId);
    const vault = pda([Buffer.from('t2vault'), marketKey.toBuffer()], programId);
    const position = pda(
      [Buffer.from('t2position'), marketKey.toBuffer(), bettorKey.toBuffer()],
      programId,
    );
    const connection = new Connection(DEVNET_RPC, 'confirmed');
    const [configInfo, positionInfo, vaultInfo] = await connection.getMultipleAccountsInfo([
      config,
      position,
      vault,
    ]);
    if (!configInfo || configInfo.data.length < 153) {
      json(res, 200, { ok: false, reasons: ['Selling is not switched on yet.'] });
      return;
    }
    const configBuf = Buffer.from(configInfo.data);
    const sellFeeBps = configBuf.readUInt16LE(105 + 9);
    const sigmaBps = configBuf.readUInt16LE(105 + 11);
    if (!(sigmaBps > 0)) {
      json(res, 200, { ok: false, reasons: ['Selling is not switched on yet.'] });
      return;
    }
    if (!positionInfo || positionInfo.data.length < 104) {
      json(res, 200, { ok: false, reasons: ['No position found for this wallet on that market.'] });
      return;
    }
    const posBuf = Buffer.from(positionInfo.data);
    const heldBase = Number(posBuf.readBigUInt64LE(side === 1 ? 72 : 80));
    if (posBuf[88] !== 0) {
      json(res, 200, { ok: false, reasons: ['This position was already claimed.'] });
      return;
    }
    if (stakeBase > heldBase) {
      json(res, 200, { ok: false, reasons: ['You hold less than that on this side.'] });
      return;
    }
    if (!market.coingeckoId) {
      json(res, 200, { ok: false, reasons: ['Live price unavailable, try again in a moment.'] });
      return;
    }
    const priceRes = await coingecko(
      `/simple/price?ids=${encodeURIComponent(market.coingeckoId)}&vs_currencies=usd&include_last_updated_at=true`,
    );
    const entry = priceRes.data?.[market.coingeckoId];
    const livePriceUsd = Number(entry?.usd);
    const updatedAt = Number(entry?.last_updated_at);
    if (!(livePriceUsd > 0) || !Number.isFinite(updatedAt) || now - updatedAt > 300) {
      json(res, 200, { ok: false, reasons: ['Live price is stale, try again in a moment.'] });
      return;
    }
    const livePriceMicroUsd = Math.round(livePriceUsd * 1_000_000);
    if (!(livePriceMicroUsd > 0)) {
      json(res, 200, { ok: false, reasons: ['This token price is too small to price a sell.'] });
      return;
    }
    const sideTotalBase = side === 1 ? market.yesTotalBase : market.noTotalBase;
    const poolBase = market.yesTotalBase + market.noTotalBase;
    const vaultBase = vaultInfo && vaultInfo.data.length >= 72
      ? Number(Buffer.from(vaultInfo.data).readBigUInt64LE(64))
      : poolBase;
    const residualBase = market.sellAccountingTracked
      ? market.sellResidualBase
      : vaultBase - poolBase;
    const effectivePoolBase = poolBase + residualBase;
    const maxPayoutBase = Math.min(vaultBase, stakeBase + market.seedBase + residualBase);
    const quote = sellQuoteBase({
      stakeBase,
      side,
      sideTotalBase,
      poolBase,
      effectivePoolBase,
      maxPayoutBase,
      startPriceMicroUsd: market.startPriceMicroUsd,
      livePriceMicroUsd,
      secsLeft: market.closeTs - now,
      sigmaBps,
      sellFeeBps,
    });
    if (!quote) {
      json(res, 200, { ok: false, reasons: ['That sell is worth too little to price. Sell more shares.'] });
      return;
    }
    // Minimum payout the seller accepts: 98 percent of the
    // quote, so pool moves between quote and landing cannot
    // quietly cut the payout, the program refuses instead.
    const minPayoutBase = Math.floor(quote.payoutBase * 0.98);
    const bettorAta = getAssociatedTokenAddressSync(usdcMint, bettorKey);
    const ataInfo = await connection.getAccountInfo(bettorAta).catch(() => null);
    const data = Buffer.alloc(1 + 1 + 8 + 8 + 8 + 8);
    data[0] = 13;
    data[1] = side;
    data.writeBigUInt64LE(BigInt(stakeBase), 2);
    data.writeBigUInt64LE(BigInt(livePriceMicroUsd), 10);
    data.writeBigInt64LE(BigInt(now), 18);
    data.writeBigUInt64LE(BigInt(minPayoutBase), 26);
    const tx = new Transaction();
    if (!ataInfo) {
      tx.add(createAssociatedTokenAccountInstruction(bettorKey, bettorAta, bettorKey, usdcMint));
    }
    tx.add(
      new TransactionInstruction({
        programId,
        keys: [
          { pubkey: bettorKey, isSigner: true, isWritable: true },
          { pubkey: marketKey, isSigner: false, isWritable: true },
          { pubkey: position, isSigner: false, isWritable: true },
          { pubkey: vault, isSigner: false, isWritable: true },
          { pubkey: bettorAta, isSigner: false, isWritable: true },
          { pubkey: config, isSigner: false, isWritable: false },
          { pubkey: recorder.publicKey, isSigner: true, isWritable: false },
          { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        ],
        data,
      }),
    );
    const { blockhash } = await connection.getLatestBlockhash('confirmed');
    tx.recentBlockhash = blockhash;
    tx.feePayer = bettorKey;
    tx.partialSign(recorder);
    const sharesSold = (stakeBase / 1_000_000) / (sideTotalBase / poolBase);
    // Document the quote in Supabase before the wallet signs,
    // so the exact shares survive a full sell leaving a zero
    // position. Best effort: a database failure must not block
    // selling, record-sell and the history backfill rebuild
    // the confirmed row from chain without it.
    await recordSellQuote({
      wallet: bettor,
      marketAddress,
      chain: market,
      side,
      stakeBase,
      sharesSold,
      payoutBase: quote.payoutBase,
      minPayoutBase,
      sellPriceCents: sharesSold > 0 ? (quote.payoutBase / 1_000_000 / sharesSold) * 100 : 0,
      poolSplitPercent: Math.round((sideTotalBase / poolBase) * 100),
      winProbability: quote.winProbability,
      sellFeeBps,
      livePriceUsd,
      livePriceMicroUsd,
      quoteTs: now,
    }).catch(() => undefined);
    json(res, 200, {
      ok: true,
      transaction: tx.serialize({ requireAllSignatures: false }).toString('base64'),
      quote: {
        side,
        stakeUsdc: stakeBase / 1_000_000,
        sharesSold,
        payoutUsdc: quote.payoutBase / 1_000_000,
        minPayoutUsdc: minPayoutBase / 1_000_000,
        livePriceUsd,
        startPriceUsd: market.startPriceMicroUsd / 1_000_000,
        createdTs: market.createdTs > 0 ? market.createdTs : null,
        startPriceTs: market.startPriceTs > 0 ? market.startPriceTs : null,
        closePriceTs: market.closePriceTs > 0 ? market.closePriceTs : null,
        winProbability: quote.winProbability,
        sellFeeBps,
        sellPriceCents: sharesSold > 0 ? (quote.payoutBase / 1_000_000 / sharesSold) * 100 : 0,
        poolSplitPercent: Math.round((sideTotalBase / poolBase) * 100),
        cappedBySeedBuffer: quote.capped,
        quoteTs: now,
        expiresTs: now + 120,
      },
    });
  } catch {
    json(res, 502, { ok: false, error: 'Could not price that sell. Try again in a moment.' });
  }
}

export default async function handler(req: any, res: any): Promise<void> {
  let action = '';
  if (req.query && typeof req.query.action === 'string') {
    action = req.query.action;
  } else if (typeof req.url === 'string') {
    try {
      action = new URL(req.url, 'http://localhost').searchParams.get('action') || '';
    } catch {
      action = '';
    }
  }
  if (action === 'check') {
    await handleCheck(req, res);
    return;
  }
  if (action === 'prepare-create') {
    await handlePrepareCreate(req, res);
    return;
  }
  if (action === 'prepare-sell') {
    await handlePrepareSell(req, res);
    return;
  }
  if (action === 'record-sell') {
    await handleRecordSell(req, res);
    return;
  }
  if (action === 'sell-history') {
    await handleSellHistory(req, res);
    return;
  }
  if (action === 'markets') {
    await handleMarkets(req, res);
    return;
  }
  if (action === 'profile-markets') {
    try {
      if (req.method !== 'GET') {
        json(res, 405, { ok: false, error: 'GET only' });
        return;
      }
      await handleProfileMarkets(res);
    } catch {
      json(res, 502, {
        ok: false,
        error: 'Long Tail markets are unavailable right now. Try again in a moment.',
      });
    }
    return;
  }
  if (action === 'refresh') {
    await handleRefresh(req, res);
    return;
  }
  json(res, 400, { ok: false, error: 'Unknown action' });
}
