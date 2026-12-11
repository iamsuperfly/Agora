// POST /api/tier2-check { mint, creator? }: can this token
// have a Tier 2 market?
//
// Tier 2 is user-created pool markets on memecoins. The rules,
// agreed 11 Dec 2026, are checked here server side because the
// program cannot read CoinGecko: token listed on CoinGecko, DEX
// liquidity at least 50,000 USD, 24h DEX volume at least 10,000
// USD, GT score at least 60, mint and freeze authority revoked,
// one live market per token, max 3 live created markets per
// wallet.
//
// Sources: CoinGecko onchain token and token info endpoints
// (liquidity, volume, price, GT score, CoinGecko id), Solana
// mainnet mint account (mint and freeze authority, read from
// the mint layout, Token and Token-2022 share the first 82
// bytes), Supabase user_markets (live market, creator count).
// The CoinGecko key comes from COINGECKO_API_KEY, server only,
// never returned, never logged. Supabase is read with the
// service role key, same as api/bets.ts.
//
// The answer is always JSON with ok and plain English reasons,
// one per failed check. Upstream failure is ok false with a
// retry reason, never a 500 stack. This endpoint only checks,
// it creates nothing. Creation is the creator signing the
// program transaction, then POST /api/tier2-markets records it.
const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const COINGECKO_API_KEY = process.env.COINGECKO_API_KEY;
const COINGECKO_PRO_BASE = 'https://pro-api.coingecko.com/api/v3';
const COINGECKO_PUBLIC_BASE = 'https://api.coingecko.com/api/v3';
const MAINNET_RPC = 'https://api.mainnet-beta.solana.com';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

const MIN_LIQUIDITY_USD = 50_000;
const MIN_VOLUME_24H_USD = 10_000;
const MIN_GT_SCORE = 60;
const MAX_LIVE_PER_CREATOR = 3;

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

// Supabase PostgREST read, service role, same pattern as
// api/bets.ts. Throws on failure, caller turns it into a plain
// retry reason.
async function sb(path: string): Promise<any> {
  if (!SUPABASE_URL || !SERVICE_KEY) throw new Error('Supabase not configured');
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      'content-type': 'application/json',
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Supabase request failed (${res.status})`);
  return text ? JSON.parse(text) : null;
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

export default async function handler(req: any, res: any): Promise<void> {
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
  if (!isPubkey(mint)) {
    json(res, 200, {
      ok: false,
      reasons: ['That is not a valid Solana contract address. Paste the token mint address and try again.'],
      token: null,
      liveMarket: null,
      creatorLiveCount: null,
    });
    return;
  }
  if (creator && !isPubkey(creator)) {
    json(res, 200, {
      ok: false,
      reasons: ['That creator wallet address is not valid.'],
      token: null,
      liveMarket: null,
      creatorLiveCount: null,
    });
    return;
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
        `&select=market_id,market_address,close_ts&order=close_ts.asc&limit=1`,
    ).catch(() => null),
    creator
      ? sb(
          `user_markets?creator_wallet=eq.${encodeURIComponent(creator)}&status=eq.open&close_ts=gt.${now}` +
            `&select=id&limit=10`,
        ).catch(() => null)
      : Promise.resolve(null),
  ]);

  // CoinGecko token: listing, liquidity, volume, price.
  const attrs = cgToken.data?.data?.attributes;
  if (cgToken.status === 404) {
    reasons.push('This token is not listed on CoinGecko, so it cannot have a market yet.');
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
      reasons.push('This token is not listed on CoinGecko, so it cannot have a market yet.');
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
    reasons.push('This address is not a token mint. Paste the token contract address.');
  } else if (auth.kind === 'error') {
    reasons.push('Could not check this token on chain right now. Try again in a moment.');
  } else {
    if (!auth.mintRevoked) {
      reasons.push('Mint authority is still active, so more of this token can be created. It cannot have a market.');
    }
    if (!auth.freezeRevoked) {
      reasons.push('Freeze authority is still active, so wallets can be frozen. It cannot have a market.');
    }
  }

  // One live market per token, max 3 live per creator.
  if (liveRows === null) {
    reasons.push('Could not check for an existing market right now. Try again in a moment.');
  } else if (Array.isArray(liveRows) && liveRows.length > 0) {
    const row = liveRows[0];
    liveMarket = {
      marketId: row.market_id === null || row.market_id === undefined ? null : Number(row.market_id),
      address: row.market_address || null,
      closeTs: Number(row.close_ts),
    };
    reasons.push('This token already has a live market. Bet on that one instead.');
  }
  if (creator) {
    if (creatorRows === null) {
      reasons.push('Could not check your live markets right now. Try again in a moment.');
    } else if (Array.isArray(creatorRows)) {
      creatorLiveCount = creatorRows.length;
      if (creatorLiveCount >= MAX_LIVE_PER_CREATOR) {
        reasons.push(
          `You already have ${creatorLiveCount} live markets. The limit is ${MAX_LIVE_PER_CREATOR} at a time, wait for one to close.`,
        );
      }
    }
  }

  json(res, 200, {
    ok: reasons.length === 0,
    reasons,
    token,
    liveMarket,
    creatorLiveCount,
  });
}
