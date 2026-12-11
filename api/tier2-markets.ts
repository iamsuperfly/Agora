// /api/tier2-markets: Tier 2 user-created markets, backed by
// Supabase user_markets.
//
// GET returns live markets (open, close in the future) and
// recently closed ones (closed in the last 7 days), newest
// close first, with the fields the site needs. Pool totals and
// live price are read from chain and CoinGecko by the site, this
// list is the index of which markets exist.
//
// POST records a market after the creator signed the create
// transaction. The record is never taken on trust: the market
// account is read from devnet and must belong to the Tier 2
// program, and creator, token mint, start price, close time and
// market id must match what is on chain. One live market per
// token and max 3 live created markets per wallet are checked
// again here, not only in /api/tier2-check, and a duplicate
// market address is rejected. The keeper settles from this
// table, so a market that is not recorded here does not settle.
//
// Supabase is read and written with the service role key, server
// side only, same as api/bets.ts. Keys are never returned,
// never logged.
const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const HELIUS_API_KEY = process.env.HELIUS_API_KEY || '';
const DEVNET_RPC = HELIUS_API_KEY
  ? `https://devnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`
  : 'https://api.devnet.solana.com';
const TIER2_PROGRAM_ID = 'AupCJcRQi26yVHebP2HnMxWxoyRMrvhuhUedRW4md3nL';
const MAX_LIVE_PER_CREATOR = 3;
const RECENT_CLOSED_SECS = 7 * 24 * 3600;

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
  'creator_wallet,threshold_usd,close_ts,status,winner_side,close_price_usd,create_tx,created_at';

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
  };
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
      startPriceMicroUsd: Number(buf.readBigUInt64LE(104)),
      closeTs: Number(buf.readBigInt64LE(128)),
      marketId: Number(buf.readBigUInt64LE(176)),
      status: buf[184],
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
        `&order=close_ts.asc&limit=100`,
    ),
    sb(
      `user_markets?close_ts=lte.${now}&close_ts=gt.${now - RECENT_CLOSED_SECS}&select=${SELECT}` +
        `&order=close_ts.desc&limit=50`,
    ),
  ]);
  json(res, 200, {
    ok: true,
    live: (Array.isArray(live) ? live : []).map(shapeMarket),
    recentlyClosed: (Array.isArray(recent) ? recent : []).map(shapeMarket),
  });
}

async function handlePost(req: any, res: any): Promise<void> {
  let body: any = {};
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
  } catch {
    body = {};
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
    json(res, 502, { ok: false, error: 'Could not read the market on chain. Try again in a moment.' });
    return;
  }
  if (!onChain) {
    json(res, 400, { ok: false, error: 'That market was not found on chain' });
    return;
  }
  if (
    onChain.marketId !== marketId ||
    onChain.creator !== creator ||
    onChain.tokenMint !== mint ||
    onChain.closeTs !== closeTs ||
    Math.abs(onChain.startPriceMicroUsd - Math.round(startPriceUsd * 1_000_000)) > 1
  ) {
    json(res, 400, { ok: false, error: 'Market details do not match the chain' });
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
        `&select=id&limit=10`,
    ),
  ]);
  if (Array.isArray(dup) && dup.length > 0) {
    json(res, 409, { ok: false, error: 'This market is already recorded' });
    return;
  }
  if (Array.isArray(liveForToken) && liveForToken.length > 0) {
    json(res, 409, { ok: false, error: 'This token already has a live market' });
    return;
  }
  if (Array.isArray(creatorLive) && creatorLive.length >= MAX_LIVE_PER_CREATOR) {
    json(res, 409, { ok: false, error: `Creator already has ${MAX_LIVE_PER_CREATOR} live markets` });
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
  };
  const saved = await sb('user_markets', 'POST', row, 'return=representation');
  const savedRow = Array.isArray(saved) ? saved[0] : saved;
  json(res, 200, { ok: true, market: savedRow ? shapeMarket({ ...row, ...savedRow }) : shapeMarket(row) });
}

export default async function handler(req: any, res: any): Promise<void> {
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
      error: 'Tier 2 markets are unavailable right now. Try again in a moment.',
    });
    void e;
  }
}
