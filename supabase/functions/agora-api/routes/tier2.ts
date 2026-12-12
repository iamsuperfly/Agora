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
// GET /api/tier2?action=markets: live markets (open, close in
// the future) and recently closed ones (closed in the last 7
// days) from Supabase user_markets, newest close first. The
// site shows a series for 24 hours from creation, then a
// closed leg only to a wallet with an unclaimed claim on
// it, and creator
// fee history reads the same 7 day window, so the data stays
// complete here and the display rule lives in the site. Pool
// totals and live price are read from chain and CoinGecko by
// the site, this list is the index of which markets exist.
//
// POST /api/tier2?action=prepare-create { mint, creator }:
// re-runs every check, reads the series durations, creator
// fee and per market seed live from the program config, then
// builds the series create transactions and co-signs them as
// recorder. One transaction when the serialized size fits,
// otherwise two legs per transaction. The program requires the recorder
// signature held in its config, so a series created by
// calling the program directly cannot exist. Creator still
// signs in their wallet and pays the fee and rent. Recorder
// key is the house wallet secret already in Supabase Edge Function secrets for
// the keeper, server only, never returned.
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
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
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
  'series_id,duration_secs';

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

function shapeMarket(row: any): any {
  return {
    marketId: row.market_id === null || row.market_id === undefined ? null : Number(row.market_id),
    address: row.market_address || null,
    mint: row.token_mint,
    coingeckoId: row.coingecko_id,
    name: row.token_name || null,
    symbol: row.token_symbol || null,
    image: row.token_image || null,
    creator: row.creator_wallet,
    startPriceUsd: row.threshold_usd === null ? null : Number(row.threshold_usd),
    closeTs: Number(row.close_ts),
    status: row.status,
    winningSide: row.winner_side === null || row.winner_side === undefined ? null : Number(row.winner_side),
    closePriceUsd:
      row.close_price_usd === null || row.close_price_usd === undefined
        ? null
        : Number(row.close_price_usd),
    createTx: row.create_tx || null,
    createdAt: row.created_at || null,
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
// resolved_ts 168, market_id 176, status 184, winning_side 185.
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
    const info = data.result?.value;
    if (!info) return null;
    if (info.owner !== TIER2_PROGRAM_ID) return null;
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
      yesTotalBase: Number(buf.readBigUInt64LE(144)),
      noTotalBase: Number(buf.readBigUInt64LE(152)),
      resolvedTs: Number(buf.readBigInt64LE(168)),
      marketId: Number(buf.readBigUInt64LE(176)),
      status: buf[184],
      winningSide: buf[185],
    };
  } finally {
    clearTimeout(t);
  }
}

async function handleGet(res: any): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const [live, recent] = await Promise.all([
    sb(
      `user_markets?status=eq.open&close_ts=gt.${now}&select=${SELECT}` +
        `&order=close_ts.asc&limit=200`,
    ),
    sb(
      `user_markets?close_ts=lte.${now}&close_ts=gt.${now - RECENT_CLOSED_SECS}&select=${SELECT}` +
        `&order=close_ts.desc&limit=200`,
    ),
  ]);
  const visible = (rows: any) =>
    (Array.isArray(rows) ? rows : [])
      .filter((row: any) => !HIDDEN_MARKET_ADDRESSES.has(row.market_address))
      .map(shapeMarket);
  json(res, 200, {
    ok: true,
    live: visible(live),
    recentlyClosed: visible(recent),
  });
}


// Series record: four legs, one row each, all verified on
// chain before anything is inserted. The legs must share the
// creator, mint and start price, each close time must match
// the chain exactly, and each duration must match the leg's
// close minus created time on chain within two minutes, which
// covers the gap between the transactions landing.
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
  const createTx = typeof body.createTx === 'string' ? body.createTx.trim() : '';

  if (!seriesId || seriesId.length > 100) {
    json(res, 400, { ok: false, error: 'seriesId is required' });
    return;
  }
  if (legs.length !== 4) {
    json(res, 400, { ok: false, error: 'A series has four markets' });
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
      json(res, 400, { ok: false, error: 'Each series market needs a marketId, address, durationSecs and closeTs' });
      return;
    }
  }
  if (
    new Set(parsedLegs.map((leg: any) => leg.address)).size !== parsedLegs.length ||
    new Set(parsedLegs.map((leg: any) => leg.marketId)).size !== parsedLegs.length ||
    new Set(parsedLegs.map((leg: any) => leg.durationSecs)).size !== parsedLegs.length
  ) {
    json(res, 400, { ok: false, error: 'Series markets must not repeat an address, marketId or duration' });
    return;
  }

  let onChainLegs: any[];
  try {
    onChainLegs = await Promise.all(parsedLegs.map((leg: any) => readTier2Market(leg.address)));
  } catch {
    json(res, 502, { ok: false, error: 'Could not check the series. Try again in a moment.' });
    return;
  }
  for (let i = 0; i < parsedLegs.length; i += 1) {
    const leg = parsedLegs[i];
    const onChain = onChainLegs[i];
    if (!onChain) {
      json(res, 400, { ok: false, error: 'That series was not found' });
      return;
    }
    if (
      onChain.marketId !== leg.marketId ||
      onChain.creator !== creator ||
      onChain.tokenMint !== mint ||
      onChain.closeTs !== leg.closeTs ||
      Math.abs(onChain.startPriceMicroUsd - Math.round(startPriceUsd * 1_000_000)) > 1 ||
      Math.abs(onChain.closeTs - onChain.createdTs - leg.durationSecs) > 120
    ) {
      json(res, 400, { ok: false, error: 'Series details do not match' });
      return;
    }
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
    json(res, 409, { ok: false, error: 'This series is already live' });
    return;
  }
  const otherLiveForToken = (Array.isArray(liveForToken) ? liveForToken : []).filter(
    (row: any) => String(row.series_id || '') !== seriesId,
  );
  if (otherLiveForToken.length > 0) {
    json(res, 409, { ok: false, error: 'This token already has a live series' });
    return;
  }
  if (liveSeriesCount(creatorLive, seriesId) >= MAX_LIVE_SERIES_PER_CREATOR) {
    json(res, 409, { ok: false, error: `You already have ${MAX_LIVE_SERIES_PER_CREATOR} live series` });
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
    markets: savedRows.map((row: any, i: number) => shapeMarket({ ...rows[i], ...row })),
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
  if (
    onChain.marketId !== marketId ||
    onChain.creator !== creator ||
    onChain.tokenMint !== mint ||
    onChain.closeTs !== closeTs ||
    Math.abs(onChain.startPriceMicroUsd - Math.round(startPriceUsd * 1_000_000)) > 1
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
    json(res, 409, { ok: false, error: 'This token already has a live series' });
    return;
  }
  if (liveSeriesCount(creatorLive) >= MAX_LIVE_SERIES_PER_CREATOR) {
    json(res, 409, { ok: false, error: `You already have ${MAX_LIVE_SERIES_PER_CREATOR} live series` });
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
    duration_secs: Math.max(0, onChain.closeTs - onChain.createdTs),
  };
  const saved = await sb('user_markets', 'POST', row, 'return=representation');
  const savedRow = Array.isArray(saved) ? saved[0] : saved;
  json(res, 200, { ok: true, market: savedRow ? shapeMarket({ ...row, ...savedRow }) : shapeMarket(row) });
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
    json(res, 200, { ok: true, status, marketId: chain.marketId });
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
    reasons.push('This token is not listed on CoinGecko, so it cannot have a series yet.');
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
      reasons.push('This token is not listed on CoinGecko, so it cannot have a series yet.');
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
      reasons.push('More of this token can still be created, so the supply is not fixed. It cannot have a series.');
    }
    if (!auth.freezeRevoked) {
      reasons.push('Wallets holding this token can still be frozen. It cannot have a series.');
    }
  }

  // One live series per token, max 3 live series per creator.
  // Any open leg blocks a new series for the token, and the
  // link points at the earliest closing leg of the live series.
  if (liveRows === null) {
    reasons.push('Could not check for an existing series right now. Try again in a moment.');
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
    reasons.push('This token already has a live series. Bet on that one instead.');
  }
  if (creator) {
    if (creatorRows === null) {
      reasons.push('Could not check your live series right now. Try again in a moment.');
    } else if (Array.isArray(creatorRows)) {
      creatorLiveCount = liveSeriesCount(creatorRows);
      if (creatorLiveCount >= MAX_LIVE_SERIES_PER_CREATOR) {
        reasons.push(
          `You already have ${creatorLiveCount} live series. The limit is ${MAX_LIVE_SERIES_PER_CREATOR} at a time, wait for one to close.`,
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
    json(res, 200, { ok: false, reasons: ['Connect your wallet first, then create the series.'] });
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
  const startPriceMicroUsd = Math.round(token.priceUsd * 1_000_000);
  if (!(startPriceMicroUsd > 0)) {
    json(res, 200, { ok: false, reasons: ['This token price is too small to start a series.'] });
    return;
  }
  const walletSecret = process.env.DEPLOY_WALLET_SECRET;
  if (!walletSecret) {
    json(res, 500, { ok: false, error: 'Series creation is unavailable right now. Try again in a moment.' });
    return;
  }
  let recorder: Keypair;
  try {
    recorder = Keypair.fromSecretKey(base58Decode(walletSecret.trim()));
  } catch {
    json(res, 500, { ok: false, error: 'Series creation is unavailable right now. Try again in a moment.' });
    return;
  }
  if (recorder.publicKey.toBase58() !== KEEPER_WALLET) {
    json(res, 500, { ok: false, error: 'Series creation is unavailable right now. Try again in a moment.' });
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
        reasons: ['Series creation is not switched on yet. Try again in a moment.'],
      });
      return;
    }
    const durations = chainConfig.seriesDurationsSecs;
    // One base id for the series, one distinct market id per
    // leg. The series id is the first market id as a string.
    const baseMarketId = Date.now() * 1000 + Math.floor(Math.random() * 1000);
    const legs = durations.map((durationSecs, durationIndex) => {
      const marketId = baseMarketId + durationIndex;
      const idBytes = Buffer.alloc(8);
      idBytes.writeBigUInt64LE(BigInt(marketId));
      const market = pda([Buffer.from('t2market'), idBytes], programId);
      return { marketId, idBytes, market, durationSecs, durationIndex };
    });
    const seriesId = String(legs[0].marketId);
    const coingeckoIdBytes = Buffer.alloc(32);
    coingeckoIdBytes.write(String(token.coingeckoId).slice(0, 32), 'utf8');
    const priceBytes = Buffer.alloc(8);
    priceBytes.writeBigUInt64LE(BigInt(startPriceMicroUsd));
    // CreateSeriesMarket, instruction 10, same accounts as the
    // legacy create. The program charges the creator fee only
    // on the first leg, seeds every leg with the config seed,
    // and takes each leg duration from the config list by
    // index, so nothing about amounts or durations is decided
    // by this endpoint or the browser.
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
      json(res, 502, { ok: false, error: 'Could not get the series ready. Try again in a moment.' });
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
      })),
      seriesId,
      token,
      startPriceUsd: token.priceUsd,
      creatorFeeSol: chainConfig.creatorFeeSol,
      seedUsdcPerMarket: chainConfig.seedUsdcPerMarket,
      seriesSeedUsdc: chainConfig.seedUsdcPerMarket * legs.length,
    });
  } catch {
    json(res, 502, { ok: false, error: 'Could not get the series ready. Try again in a moment.' });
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
  startPriceMicroUsd: number;
  livePriceMicroUsd: number;
  secsLeft: number;
  sigmaBps: number;
  sellFeeBps: number;
}): { payoutBase: number; winProbability: number } | null {
  const { stakeBase, side, sideTotalBase, poolBase } = args;
  if (!(stakeBase > 0) || !(sideTotalBase > 0) || !(poolBase > 0)) return null;
  if (stakeBase > sideTotalBase) return null;
  if (!(args.startPriceMicroUsd > 0) || !(args.livePriceMicroUsd > 0)) return null;
  if (!(args.sigmaBps > 0) || args.sellFeeBps >= 10_000) return null;
  const tau = Math.max(30, args.secsLeft);
  const sigma = (args.sigmaBps / 10_000) * Math.sqrt(tau / 3600);
  const z = Math.log(args.livePriceMicroUsd / args.startPriceMicroUsd) / sigma;
  const pYes = Math.min(0.99, Math.max(0.01, normCdf(z)));
  const pSide = side === 1 ? pYes : 1 - pYes;
  const winPayout = (stakeBase / sideTotalBase) * poolBase * 0.98;
  const value = winPayout * pSide * (1 - args.sellFeeBps / 10_000);
  const payoutBase = Math.floor(value);
  if (!(payoutBase >= 1) || payoutBase >= poolBase) return null;
  return { payoutBase, winProbability: pSide };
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
    const [configInfo, positionInfo] = await connection.getMultipleAccountsInfo([
      config,
      position,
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
    const quote = sellQuoteBase({
      stakeBase,
      side,
      sideTotalBase,
      poolBase,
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
        winProbability: quote.winProbability,
        sellFeeBps,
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
  if (action === 'markets') {
    await handleMarkets(req, res);
    return;
  }
  if (action === 'refresh') {
    await handleRefresh(req, res);
    return;
  }
  json(res, 400, { ok: false, error: 'Unknown action' });
}
