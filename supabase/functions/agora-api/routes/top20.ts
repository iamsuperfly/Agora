// GET /api/top20?asset_class=crypto|stocks
// Shared Top 20 lock, one row per Africa/Lagos calendar day per
// asset class, in Supabase table top20_locks. The browser never
// talks to Supabase directly. It calls /api/top20 on the same
// site, and this function talks to Supabase with the service
// role key, server side only, using the Supabase Edge Function secrets
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (no VITE_ prefix,
// so they never land in the browser bundle). The keys are never
// returned, never logged, and never appear in any response.
//
// Flow: read today's row for the requested asset class. If it
// exists with exactly 20 members, return it. If no row exists
// for today, build it from CoinGecko through the server side
// key (COINGECKO_API_KEY, pro API when set, public API
// otherwise), insert it with upsert on conflict (lock_date,
// asset_class) do nothing, only when the list has exactly 20
// members, then return it. A truncated build is never stored:
// a rate limited CoinGecko reply must not lock a wrong
// membership for the whole day.
//
// When the table does not exist yet, or Supabase is not
// configured, or CoinGecko cannot build a full list of 20,
// this answers 503 with a plain error and no row. The
// frontend then falls back to its per browser localStorage
// lock, so the page still works, it just is not shared that
// day. The lock date is the calendar day in Africa/Lagos,
// same as the frontend lock, never UTC.
//
// No new dependencies. Global fetch only.
const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY =
  process.env.AGORA_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
const COINGECKO_KEY = process.env.COINGECKO_API_KEY;

const COINGECKO_PRO_BASE = 'https://pro-api.coingecko.com/api/v3';
const COINGECKO_PUBLIC_BASE = 'https://api.coingecko.com/api/v3';

function json(res: any, status: number, body: unknown): void {
  res.setHeader('content-type', 'application/json');
  res.status(status).json(body);
}

// Calendar day in Africa/Lagos, with the UTC date as fallback
// when Intl or the time zone is unavailable.
function lagosToday(): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Lagos',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
    const date = `${get('year')}-${get('month')}-${get('day')}`;
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) return date;
  } catch {
    // Fall through to the UTC date below.
  }
  return new Date().toISOString().slice(0, 10);
}

interface TierMember {
  id: string;
  symbol: string;
  name: string;
}

interface TierPrice {
  priceUsd: number | null;
  change24h: number | null;
  marketCapUsd: number | null;
}

interface TierRow {
  id: string;
  symbol: string;
  name: string;
  priceUsd: number | null;
  change24h: number | null;
  marketCapUsd: number | null;
}

// Stablecoins, wrapped and staked versions, gold backed
// tokens, and tokenized real world assets, filtered out of
// the top 20 crypto list. This is the same filter the
// frontend uses in frontend/src/lib/coingecko.ts, kept in
// step here on purpose: the server builds the shared lock,
// so a token the frontend would drop must never be locked
// in by the server in the first place.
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
  'ondo-us-dollar-token', 'onre-tokenized-reinsurance', 'tradable-apac-diversified-finance-provider-sstn',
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

function isTokenizedRwaName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.includes('tokenized') || lower.includes('bstocks')
    || lower.includes('xstock') || lower.includes('heloc')
    || lower.includes('tokenized stock') || lower.includes('tokenized etf');
}

const STABLECOIN_NAMES = new Set([
  'tether', 'usdc', 'usds', 'ripple usd', 'global dollar',
  'paypal usd', 'world liberty financial usd', 'euro coin',
  'dai', 'usde', 'frax', 'usdd', 'usdt0', 'usd1',
]);

function isStablecoinName(name: string): boolean {
  return STABLECOIN_NAMES.has(name.toLowerCase().trim());
}

function isExcludedCrypto(id: string, symbol: string, name: string): boolean {
  return TIER1_EXCLUDE_IDS.has(id) || TIER1_EXCLUDE_SYMBOLS.has(symbol)
    || isTokenizedRwaName(name) || isStablecoinName(name);
}

async function sb(path: string, method: string, body?: unknown, prefer?: string): Promise<any> {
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
  if (!text) return null;
  return JSON.parse(text);
}

async function readLock(date: string, assetClass: string): Promise<{ lock_date: string; asset_class: string; members: TierMember[]; prices: Record<string, TierPrice> } | null> {
  const rows = await sb(
    `top20_locks?lock_date=eq.${date}&asset_class=eq.${assetClass}&select=lock_date,asset_class,members,prices`,
    'GET',
  );
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const row = rows[0] as Record<string, unknown>;
  if (!Array.isArray(row.members) || row.members.length !== 20) return null;
  return {
    lock_date: typeof row.lock_date === 'string' ? row.lock_date : date,
    asset_class: typeof row.asset_class === 'string' ? row.asset_class : assetClass,
    members: row.members as TierMember[],
    prices: (row.prices ?? {}) as Record<string, TierPrice>,
  };
}

async function fetchCoinGecko(path: string): Promise<unknown> {
  const base = COINGECKO_KEY ? COINGECKO_PRO_BASE : COINGECKO_PUBLIC_BASE;
  const headers: Record<string, string> = { accept: 'application/json' };
  if (COINGECKO_KEY) headers['x-cg-pro-api-key'] = COINGECKO_KEY;
  const res = await fetch(`${base}${path}`, { headers });
  if (!res.ok) return null;
  try {
    return await res.json();
  } catch {
    return null;
  }
}

async function buildCryptoRows(): Promise<TierRow[]> {
  const data = await fetchCoinGecko(
    '/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=30&page=1&price_change_percentage=24h',
  );
  if (!Array.isArray(data)) return [];
  const rows: TierRow[] = [];
  for (const item of data as Array<Record<string, unknown>>) {
    const id = typeof item.id === 'string' ? item.id : '';
    const symbol = typeof item.symbol === 'string' ? item.symbol.toUpperCase() : '';
    if (!id || !symbol) continue;
    const name = typeof item.name === 'string' ? item.name : symbol;
    if (isExcludedCrypto(id, symbol, name)) continue;
    rows.push({
      id,
      symbol,
      name,
      priceUsd: typeof item.current_price === 'number' ? item.current_price : null,
      change24h: typeof item.price_change_percentage_24h === 'number' ? item.price_change_percentage_24h : null,
      marketCapUsd: typeof item.market_cap === 'number' ? item.market_cap : null,
    });
    if (rows.length >= 20) break;
  }
  return rows;
}

function parseStockItem(item: Record<string, unknown>): TierRow | null {
  if (typeof item.asset_type === 'string' && item.asset_type !== 'stock') return null;
  const symbol = typeof item.symbol === 'string' ? item.symbol.toUpperCase()
    : typeof item.ticker === 'string' ? String(item.ticker).toUpperCase() : '';
  if (!symbol) return null;
  // CoinGecko /rwas/markets puts price, market cap and 24h
  // change under tokenized_market_data, not at the top level.
  const tmd = (item.tokenized_market_data ?? {}) as Record<string, unknown>;
  const price = typeof tmd.current_price === 'number' ? tmd.current_price
    : typeof item.current_price === 'number' ? item.current_price
    : typeof item.price === 'number' ? item.price : null;
  const change = typeof tmd.price_change_percentage_24h === 'number' ? tmd.price_change_percentage_24h
    : typeof item.price_change_percentage_24h === 'number' ? item.price_change_percentage_24h
    : typeof tmd.price_change_24h === 'number' ? tmd.price_change_24h
    : typeof item.price_change_24h === 'number' ? item.price_change_24h : null;
  const marketCap = typeof tmd.market_cap === 'number' ? tmd.market_cap
    : typeof item.market_cap === 'number' ? item.market_cap : null;
  return {
    id: typeof item.id === 'string' ? item.id : symbol,
    symbol,
    name: typeof item.name === 'string' ? item.name : symbol,
    priceUsd: price,
    change24h: change,
    marketCapUsd: marketCap,
  };
}

async function buildStockRows(): Promise<TierRow[]> {
  // per_page=100, not 20: CoinGecko's default order puts some
  // locked stocks past the first 20 (SECZ was 21st, so per_page=20
  // silently dropped it from every price poll), and the Top 20 is
  // computed by market cap from the rows fetched, so the fetch
  // must cover more than 20 rows to be a true top 20.
  const data = await fetchCoinGecko('/rwas/markets?asset_type=stock&per_page=100');
  if (!Array.isArray(data)) return [];
  const rows: TierRow[] = [];
  for (const item of data as Array<Record<string, unknown>>) {
    const row = parseStockItem(item);
    if (row) rows.push(row);
  }
  // Top 20 stocks by tokenized market cap, descending.
  rows.sort((a, b) => (b.marketCapUsd ?? 0) - (a.marketCapUsd ?? 0));
  return rows.slice(0, 20);
}

export default async function handler(req: any, res: any): Promise<void> {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    json(res, 405, { error: 'GET only' });
    return;
  }
  const rawUrl = typeof req.url === 'string' ? req.url : '';
  const qIndex = rawUrl.indexOf('?');
  const params = new URLSearchParams(qIndex >= 0 ? rawUrl.slice(qIndex + 1) : '');
  const assetClass = params.get('asset_class');
  if (assetClass !== 'crypto' && assetClass !== 'stocks') {
    json(res, 400, { error: 'asset_class must be crypto or stocks' });
    return;
  }
  if (!SUPABASE_URL || !SERVICE_KEY) {
    json(res, 503, { error: 'Top 20 lock is not configured' });
    return;
  }
  // A past date reads that day's stored lock only, never
  // builds one: the keeper prices yesterday's dropped assets
  // from yesterday's lock, so a market still open after
  // midnight keeps its own asset's price (AVAX dropped out
  // 12 Dec 2026 and its cash out vanished).
  const askedDate = params.get('date');
  if (askedDate && /^\d{4}-\d{2}-\d{2}$/.test(askedDate) && askedDate !== lagosToday()) {
    try {
      const storedPast = await readLock(askedDate, assetClass);
      if (storedPast) {
        json(res, 200, storedPast);
        return;
      }
    } catch {
      // Fall through to the 404 below.
    }
    json(res, 404, { error: 'No stored Top 20 lock for that date' });
    return;
  }
  const date = lagosToday();
  try {
    const stored = await readLock(date, assetClass);
    if (stored) {
      json(res, 200, stored);
      return;
    }
  } catch {
    // The table may not exist yet (migration not applied), or
    // Supabase may be down. Either way the frontend falls back
    // to its local lock, so answer 503, never a stack trace.
    json(res, 503, { error: 'Top 20 lock is unavailable right now' });
    return;
  }
  const rows = assetClass === 'crypto' ? await buildCryptoRows() : await buildStockRows();
  if (rows.length !== 20) {
    json(res, 503, { error: 'Top 20 list is unavailable right now' });
    return;
  }
  const members: TierMember[] = rows.map((r) => ({ id: r.id, symbol: r.symbol, name: r.name }));
  const prices: Record<string, TierPrice> = {};
  for (const r of rows) {
    prices[r.id] = { priceUsd: r.priceUsd, change24h: r.change24h, marketCapUsd: r.marketCapUsd };
  }
  const lock = { lock_date: date, asset_class: assetClass, members, prices };
  try {
    // Upsert on conflict (lock_date, asset_class) do nothing:
    // ignore-duplicates means a row another instance just
    // wrote wins, this call does not overwrite it.
    await sb('top20_locks?on_conflict=lock_date,asset_class', 'POST', lock, 'resolution=ignore-duplicates');
  } catch {
    // The insert lost a race, or the table is missing. Read
    // once more: if a row is there now, return it, otherwise
    // the frontend falls back to its local lock.
    try {
      const stored = await readLock(date, assetClass);
      if (stored) {
        json(res, 200, stored);
        return;
      }
    } catch {
      // Fall through to the 503 below.
    }
    json(res, 503, { error: 'Top 20 lock is unavailable right now' });
    return;
  }
  json(res, 200, lock);
}
