// Live SOL, ETH and BTC prices from CoinGecko, the same source
// the keeper posts on chain. The browser calls /api/coingecko
// on the same site first, which adds the CoinGecko key server
// side, so the key never lands in the browser bundle. On
// localhost there is no Vercel function, so the browser falls
// back to the keyless public CoinGecko API, then Binance, then
// Bitget, then Bybit. The on-chain posted price account is the
// last resort for display and the first source for the cash out
// age check, because the program prices from that account, not
// from any display price.
import { apiUrl } from './api';
import { Connection } from '@solana/web3.js';
import { fetchAccountsBatched, postedPricePda } from './solana';

export interface LivePrice {
  priceUsd: number;
  confUsd: number;
  publishTime: Date;
  ageSeconds: number;
  source: 'CoinGecko' | 'Binance' | 'Bitget' | 'Bybit';
}

const COINGECKO_IDS: Record<string, string> = {
  SOL: 'solana',
  ETH: 'ethereum',
  BTC: 'bitcoin',
};

async function fetchJson(url: string, timeoutMs = 6000): Promise<unknown> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

async function fetchViaProxy(asset: 'SOL' | 'ETH' | 'BTC'): Promise<LivePrice | null> {
  const id = COINGECKO_IDS[asset];
  const data = await fetchJson(apiUrl(`/api/coingecko?ids=${id}&vs_currencies=usd`)) as { [k: string]: { usd?: number } } | null;
  const price = data?.[id]?.usd;
  if (typeof price !== 'number' || price <= 0) return null;
  return {
    priceUsd: price,
    confUsd: 0,
    publishTime: new Date(),
    ageSeconds: 0,
    source: 'CoinGecko',
  };
}

async function fetchCoinGeckoPublic(asset: 'SOL' | 'ETH' | 'BTC'): Promise<LivePrice | null> {
  const id = COINGECKO_IDS[asset];
  const data = await fetchJson(
    `https://api.coingecko.com/api/v3/simple/price?ids=${id}&vs_currencies=usd`,
  ) as { [k: string]: { usd?: number } } | null;
  const price = data?.[id]?.usd;
  if (typeof price !== 'number' || price <= 0) return null;
  return {
    priceUsd: price,
    confUsd: 0,
    publishTime: new Date(),
    ageSeconds: 0,
    source: 'CoinGecko',
  };
}

async function fetchBitget(symbol: string): Promise<LivePrice | null> {
  const data = await fetchJson(
    `https://api.bitget.com/api/v2/spot/market/tickers?symbol=${symbol}`,
  ) as { code?: string; data?: Array<{ lastPr?: string }> } | null;
  if (data?.code !== '00000') return null;
  const price = data?.data?.[0]?.lastPr ? Number(data.data[0].lastPr) : NaN;
  if (!Number.isFinite(price) || price <= 0) return null;
  return {
    priceUsd: price,
    confUsd: 0,
    publishTime: new Date(),
    ageSeconds: 0,
    source: 'Bitget',
  };
}

async function fetchBybit(symbol: string): Promise<LivePrice | null> {
  const data = await fetchJson(
    `https://api.bybit.com/v5/market/tickers?category=spot&symbol=${symbol}`,
  ) as { retCode?: number; result?: { list?: Array<{ lastPrice?: string }> } } | null;
  if (data?.retCode !== 0) return null;
  const price = data?.result?.list?.[0]?.lastPrice ? Number(data.result.list[0].lastPrice) : NaN;
  if (!Number.isFinite(price) || price <= 0) return null;
  return {
    priceUsd: price,
    confUsd: 0,
    publishTime: new Date(),
    ageSeconds: 0,
    source: 'Bybit',
  };
}

async function fetchBinance(url: string): Promise<LivePrice | null> {
  const data = await fetchJson(url) as { price?: string } | null;
  const price = data?.price ? Number(data.price) : NaN;
  if (!Number.isFinite(price) || price <= 0) return null;
  return {
    priceUsd: price,
    confUsd: 0,
    publishTime: new Date(),
    ageSeconds: 0,
    source: 'Binance',
  };
}

// Live price for one asset, in the order the old code used:
// CoinGecko proxy first, public CoinGecko second, Binance,
// Bitget, Bybit. Returns null when every source fails.
export async function fetchLivePrice(
  asset: 'SOL' | 'ETH' | 'BTC' = 'SOL',
  _connection?: Connection,
): Promise<LivePrice | null> {
  void _connection;
  const symbol = `${asset}USDT`;
  const sources: Array<() => Promise<LivePrice | null>> = [
    () => fetchViaProxy(asset),
    () => fetchCoinGeckoPublic(asset),
    () => fetchBinance(`https://api.binance.us/api/v3/ticker/price?symbol=${symbol}`),
    () => fetchBinance(`https://api.binance.com/api/v3/ticker/price?symbol=${symbol}`),
    () => fetchBitget(symbol),
    () => fetchBybit(symbol),
  ];
  for (const src of sources) {
    const price = await src();
    if (price) return price;
  }
  return null;
}

export async function fetchLiveSolPrice(connection?: Connection): Promise<LivePrice | null> {
  return fetchLivePrice('SOL', connection);
}

export async function fetchLiveEthPrice(connection?: Connection): Promise<LivePrice | null> {
  return fetchLivePrice('ETH', connection);
}

export async function fetchLiveBtcPrice(connection?: Connection): Promise<LivePrice | null> {
  return fetchLivePrice('BTC', connection);
}

// The keeper posted price for one asset, read from the chain.
// This is the price the program uses, so the cash out and
// reprice gates read it, not the display price. Layout: disc 8,
// source id 32, price micro USD i64 at 40, price ts i64 at 48,
// posted at i64 at 56.
export async function fetchPostedPrice(
  asset: string,
  connection: Connection,
): Promise<LivePrice | null> {
  try {
    void connection;
    // Batched reader, 12 Dec 2026: the raw getAccountInfo here
    // had no timeout, no retry and no fallback endpoint, so one
    // stalled read in a wallet in-app browser returned null and
    // the slip reprice called a fresh price stale. The batched
    // reader retries the proxy, falls back to public devnet and
    // is time bounded, same as every other account read now.
    const [address] = postedPricePda(asset);
    const [info] = await fetchAccountsBatched([address]);
    if (!info || info.data.length < 64) return null;
    const d = new DataView(info.data.buffer, info.data.byteOffset, info.data.byteLength);
    const priceMicro = d.getBigInt64(40, true);
    const postedAt = Number(d.getBigInt64(56, true));
    if (priceMicro <= 0n || postedAt <= 0) return null;
    const now = Math.floor(Date.now() / 1000);
    return {
      priceUsd: Number(priceMicro) / 1_000_000,
      confUsd: 0,
      publishTime: new Date(postedAt * 1000),
      ageSeconds: Math.max(0, now - postedAt),
      source: 'CoinGecko',
    };
  } catch {
    return null;
  }
}

// Age in seconds of the keeper posted price for one asset, read
// from the chain. Null means unknown, treated as stale.
export async function fetchPostedPriceAge(
  asset: string,
  connection: Connection,
): Promise<number | null> {
  const price = await fetchPostedPrice(asset, connection);
  return price ? price.ageSeconds : null;
}

// Posted prices for many assets in one batched account read, for
// the trust UI price ages, 11 Dec 2026. One
// getMultipleAccountsInfo call for every asset, so showing the
// age on all 40 market rows costs one RPC read per poll, not 40.
// Null per asset means unknown, treated as stale. postedAt is
// unix seconds; the age is worked out at render against the
// ticking clock, so it counts up every second between polls.
export async function fetchPostedPrices(
  assets: string[],
  connection: Connection,
): Promise<Record<string, { priceUsd: number; postedAt: number } | null>> {
  const out: Record<string, { priceUsd: number; postedAt: number } | null> = {};
  if (assets.length === 0) return out;
  try {
    void connection;
    const addresses = assets.map((a) => postedPricePda(a)[0]);
    const infos = await fetchAccountsBatched(addresses);
    assets.forEach((asset, i) => {
      const info = infos[i];
      if (!info || info.data.length < 64) {
        out[asset] = null;
        return;
      }
      const d = new DataView(info.data.buffer, info.data.byteOffset, info.data.byteLength);
      const priceMicro = d.getBigInt64(40, true);
      const postedAt = Number(d.getBigInt64(56, true));
      out[asset] = priceMicro > 0n && postedAt > 0
        ? { priceUsd: Number(priceMicro) / 1_000_000, postedAt }
        : null;
    });
  } catch {
    for (const asset of assets) out[asset] = null;
  }
  return out;
}

// Tier 1 list, from CoinGecko through /api/coingecko on the same
// site, so the key stays server side. The browser falls back to
// the keyless public CoinGecko API on localhost. A row is only
// ever shown with the price CoinGecko actually returned for it,
// never a made up price.
//
// Daily lock, 8 Dec 2026, at Superfly's request: the Top 20
// MEMBERSHIP, which 20 ids, in which order, is locked once per
// calendar day and stored in localStorage. A refresh the
// same day reuses the locked members. Prices and 24h change for
// those locked members are still fetched fresh on every load,
// by id, so prices stay live.
//
// Lock date, fixed 8 Dec 2026: the lock date is the calendar
// day in Africa/Lagos (WAT), not UTC. At 00:42 WAT on 8 Dec
// the UTC date is still 7 Dec, so a UTC lock showed
// "Top 20 locked for 7 Dec 2026" a day behind for Superfly.
// Intl with timeZone Africa/Lagos gives the Lagos date, and
// the fallback is the browser local date, so the date shown
// is the date where the user is. A lock is only written when
// the fresh list has a full 20 rows, so a truncated first
// fetch, for example a rate limited CoinGecko reply, can
// never lock a wrong membership for the whole day.
// If localStorage is unavailable, the list is fetched fresh
// each load, no crash.
export interface TierRow {
  id: string;
  symbol: string;
  name: string;
  priceUsd: number | null;
  change24h: number | null;
  marketCapUsd: number | null;
  priceStale?: boolean;
}

export interface TierMember {
  id: string;
  symbol: string;
  name: string;
}

type TierKind = 'crypto' | 'stocks';

interface TierLock {
  date: string;
  members: TierMember[];
  prices: Record<string, { priceUsd: number | null; change24h: number | null; marketCapUsd: number | null }>;
}

const TIER_LOCK_KEY: Record<TierKind, string> = {
  crypto: 'agora-top20-crypto',
  stocks: 'agora-top20-stocks',
};

export function utcToday(): string {
  return lockToday();
}

// Calendar day in Africa/Lagos, with the browser local date
// as fallback when Intl or the time zone is unavailable.
export function lockToday(): string {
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
    // Fall through to the browser local date below.
  }
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function formatLockDate(date: string): string {
  const parts = date.split('-');
  if (parts.length !== 3) return date;
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return date;
  if (month < 1 || month > 12) return date;
  return `${day} ${MONTHS[month - 1]} ${year}`;
}

export function getTop20LockDate(kind: TierKind): string | null {
  const lock = readTierLock(kind);
  return lock ? lock.date : null;
}

function readTierLock(kind: TierKind): TierLock | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(TIER_LOCK_KEY[kind]);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<TierLock>;
    if (parsed.date !== lockToday()) return null;
    if (!Array.isArray(parsed.members) || parsed.members.length === 0) return null;
    const members: TierMember[] = [];
    for (const m of parsed.members as unknown as Array<Record<string, unknown>>) {
      if (typeof m.id !== 'string' || !m.id) continue;
      if (typeof m.symbol !== 'string' || !m.symbol) continue;
      members.push({
        id: m.id,
        symbol: m.symbol,
        name: typeof m.name === 'string' && m.name ? m.name : m.symbol,
      });
    }
    if (members.length === 0) return null;
    const prices: TierLock['prices'] = {};
    const stored = (parsed.prices ?? {}) as Record<string, Record<string, unknown>>;
    for (const m of members) {
      const p = stored[m.id] ?? {};
      prices[m.id] = {
        priceUsd: typeof p.priceUsd === 'number' ? p.priceUsd : null,
        change24h: typeof p.change24h === 'number' ? p.change24h : null,
        marketCapUsd: typeof p.marketCapUsd === 'number' ? p.marketCapUsd : null,
      };
    }
    return { date: parsed.date as string, members, prices };
  } catch {
    return null;
  }
}

function writeTierLock(kind: TierKind, rows: TierRow[]): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const members: TierMember[] = rows.map((r) => ({ id: r.id, symbol: r.symbol, name: r.name }));
    const prices: TierLock['prices'] = {};
    for (const r of rows) {
      prices[r.id] = { priceUsd: r.priceUsd, change24h: r.change24h, marketCapUsd: r.marketCapUsd };
    }
    localStorage.setItem(TIER_LOCK_KEY[kind], JSON.stringify({ date: lockToday(), members, prices }));
  } catch {
    return;
  }
}

function rowsFromLock(lock: TierLock, fresh: Map<string, TierRow>): TierRow[] {
  return lock.members.map((m) => {
    const f = fresh.get(m.id);
    if (f) return { ...f, id: m.id, symbol: m.symbol, name: m.name, priceStale: false };
    const p = lock.prices[m.id] ?? { priceUsd: null, change24h: null, marketCapUsd: null };
    return { id: m.id, symbol: m.symbol, name: m.name, priceUsd: p.priceUsd, change24h: p.change24h, marketCapUsd: p.marketCapUsd, priceStale: true };
  });
}

// Stablecoins, wrapped and staked versions, gold backed
// tokens, and tokenized real world assets, filtered out of
// the top 20 crypto list client side. CoinGecko has no
// exclude parameter, so this list is the filter. RWA tokens
// are the big leak: Figure HELOC alone is about $28B market
// cap, rank 8, so it pushes a real crypto out of the top 20.
// Tokenized funds, tokenized stocks and tokenized ETFs are
// the same class, they belong on the stocks / RWA side, not
// in Top 20 Crypto. Chainlink and Stellar stay: they are
// RWA category infrastructure, not tokenized off chain assets.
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
  // Stablecoins that leaked into the top 20 after the first
  // filter, verified against live CoinGecko top 35 on 8 Dec 2026:
  // USDS id usds rank 14, RLUSD id ripple-usd rank 26,
  // Global Dollar id global-dollar rank 29. USD1, EURC and
  // USDT0 are not in the top 35 today but are the same class,
  // so they are excluded now instead of after they leak in.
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

// Name based RWA catch, so a tokenized asset CoinGecko adds
// tomorrow is dropped even if its id is not listed above.
function isTokenizedRwaName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.includes('tokenized') || lower.includes('bstocks')
    || lower.includes('xstock') || lower.includes('heloc')
    || lower.includes('tokenized stock') || lower.includes('tokenized etf');
}

// Name based stablecoin catch, so a stablecoin CoinGecko
// re-lists under a new id is still dropped. The id for
// Circle USYC already changed once, from circle-usyc to
// hashnote-usyc, while the name stayed Circle USYC.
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

async function fetchTierJson(path: string): Promise<unknown> {
  const [endpoint, qs] = path.split('?');
  const viaProxy = await fetchJson(apiUrl(`/api/coingecko?endpoint=${encodeURIComponent(endpoint)}${qs ? `&${qs}` : ''}`));
  if (viaProxy !== null) return viaProxy;
  return fetchJson(`https://api.coingecko.com/api/v3${path}`);
}

async function fetchCryptoPricesByIds(ids: string[]): Promise<Map<string, TierRow>> {
  const out = new Map<string, TierRow>();
  if (ids.length === 0) return out;
  const data = await fetchTierJson(
    `/coins/markets?vs_currency=usd&ids=${encodeURIComponent(ids.join(','))}&order=market_cap_desc&per_page=20&page=1&price_change_percentage=24h`,
  );
  if (!Array.isArray(data)) return out;
  for (const item of data as Array<Record<string, unknown>>) {
    const id = typeof item.id === 'string' ? item.id : '';
    if (!id) continue;
    out.set(id, {
      id,
      symbol: typeof item.symbol === 'string' ? item.symbol.toUpperCase() : '',
      name: typeof item.name === 'string' ? item.name : id,
      priceUsd: typeof item.current_price === 'number' ? item.current_price : null,
      change24h: typeof item.price_change_percentage_24h === 'number' ? item.price_change_percentage_24h : null,
      marketCapUsd: typeof item.market_cap === 'number' ? item.market_cap : null,
    });
  }
  return out;
}

async function fetchTopCryptoFresh(): Promise<TierRow[]> {
  const data = await fetchTierJson(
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

// Shared lock, 8 Dec 2026: the Top 20 membership is locked once
// per Lagos calendar day in Supabase (table top20_locks), one row
// per asset class, so every browser shares the same lock instead
// of each locking its own list in localStorage. /api/top20 reads
// today's row, or builds and stores it when no row exists yet.
// Prices for the locked members are still fetched fresh on every
// load, by id, so prices stay live. The shared lock is cached in
// memory for the day, one /api/top20 call per class per day per
// browser, then the localStorage lock is only the fallback: when
// the API call fails, or the table is not set up yet, the old
// localStorage path below runs unchanged.
const sharedLockCache: Partial<Record<TierKind, { date: string; lock: TierLock }>> = {};

async function fetchSharedLock(kind: TierKind): Promise<TierLock | null> {
  const cached = sharedLockCache[kind];
  if (cached && cached.date === lockToday()) return cached.lock;
  const data = await fetchJson(apiUrl(`/api/top20?asset_class=${kind}`)) as {
    lock_date?: unknown;
    members?: unknown;
    prices?: unknown;
  } | null;
  if (!data || typeof data !== 'object') return null;
  if (data.lock_date !== lockToday()) return null;
  if (!Array.isArray(data.members) || data.members.length !== 20) return null;
  const members: TierMember[] = [];
  for (const m of data.members as Array<Record<string, unknown>>) {
    if (typeof m.id !== 'string' || !m.id) return null;
    if (typeof m.symbol !== 'string' || !m.symbol) return null;
    members.push({
      id: m.id,
      symbol: m.symbol,
      name: typeof m.name === 'string' && m.name ? m.name : m.symbol,
    });
  }
  const prices: TierLock['prices'] = {};
  const stored = (data.prices ?? {}) as Record<string, Record<string, unknown>>;
  for (const m of members) {
    const p = stored[m.id] ?? {};
    prices[m.id] = {
      priceUsd: typeof p.priceUsd === 'number' ? p.priceUsd : null,
      change24h: typeof p.change24h === 'number' ? p.change24h : null,
      marketCapUsd: typeof p.marketCapUsd === 'number' ? p.marketCapUsd : null,
    };
  }
  const lock: TierLock = { date: data.lock_date as string, members, prices };
  sharedLockCache[kind] = { date: lock.date, lock };
  return lock;
}

export async function fetchTopCrypto(): Promise<TierRow[]> {
  const shared = await fetchSharedLock('crypto');
  if (shared) {
    // A lock built before the RWA filter can still hold a
    // tokenized asset for the rest of the day. Drop such a
    // lock and fall through to the local path, so the fix
    // takes effect today.
    const lockHasRwa = shared.members.some((m) => isExcludedCrypto(m.id, m.symbol, m.name));
    if (!lockHasRwa) {
      const fresh = await fetchCryptoPricesByIds(shared.members.map((m) => m.id));
      const rows = rowsFromLock(shared, fresh);
      if (fresh.size > 0) writeTierLock('crypto', rows);
      return rows;
    }
  }
  const lock = readTierLock('crypto');
  if (lock) {
    // A lock built before the RWA filter can still hold a
    // tokenized asset for the rest of the day. Drop such a
    // lock and rebuild fresh, so the fix takes effect today.
    const lockHasRwa = lock.members.some((m) => isExcludedCrypto(m.id, m.symbol, m.name));
    if (!lockHasRwa) {
      const fresh = await fetchCryptoPricesByIds(lock.members.map((m) => m.id));
      const rows = rowsFromLock(lock, fresh);
      if (fresh.size > 0) writeTierLock('crypto', rows);
      return rows;
    }
  }
  const rows = await fetchTopCryptoFresh();
  if (rows.length === 0) return [];
  // Only lock a full list. A truncated first fetch, for
  // example a rate limited reply with fewer than 20 rows,
  // must not lock a wrong membership for the whole day.
  if (rows.length === 20) writeTierLock('crypto', rows);
  return rows;
}

function parseStockItem(item: Record<string, unknown>): TierRow | null {
  if (typeof item.asset_type === 'string' && item.asset_type !== 'stock') return null;
  const symbol = typeof item.symbol === 'string' ? item.symbol.toUpperCase()
    : typeof item.ticker === 'string' ? String(item.ticker).toUpperCase() : '';
  if (!symbol) return null;
  // CoinGecko /rwas/markets puts price, market cap and 24h
  // change under tokenized_market_data, not at the top level.
  // That is why every stock row showed Price unavailable before.
  // Read the nested fields first, top level only as fallback.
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

async function fetchStocksByIds(ids: string[]): Promise<Map<string, TierRow>> {
  const out = new Map<string, TierRow>();
  if (ids.length === 0) return out;
  const data = await fetchTierJson(`/rwas/markets?asset_type=stock&ids=${encodeURIComponent(ids.join(','))}&per_page=20`);
  if (!Array.isArray(data)) return out;
  for (const item of data as Array<Record<string, unknown>>) {
    const row = parseStockItem(item);
    if (row) out.set(row.id, row);
  }
  return out;
}

async function fetchTopStocksFresh(): Promise<TierRow[]> {
  const data = await fetchTierJson('/rwas/markets?asset_type=stock&per_page=20');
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

export async function fetchTopStocks(): Promise<TierRow[]> {
  const shared = await fetchSharedLock('stocks');
  if (shared) {
    const fresh = await fetchStocksByIds(shared.members.map((m) => m.id));
    const rows = rowsFromLock(shared, fresh);
    if (fresh.size > 0) writeTierLock('stocks', rows);
    return rows;
  }
  const lock = readTierLock('stocks');
  if (lock) {
    const fresh = await fetchStocksByIds(lock.members.map((m) => m.id));
    const rows = rowsFromLock(lock, fresh);
    if (fresh.size > 0) writeTierLock('stocks', rows);
    return rows;
  }
  const rows = await fetchTopStocksFresh();
  if (rows.length === 0) return [];
  // Only lock a full list, same as crypto above.
  if (rows.length === 20) writeTierLock('stocks', rows);
  return rows;
}
