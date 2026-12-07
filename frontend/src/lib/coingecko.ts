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
import { Connection } from '@solana/web3.js';
import { postedPricePda } from './solana';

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

async function fetchJson(url: string, timeoutMs = 8000): Promise<unknown> {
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
  const data = await fetchJson(`/api/coingecko?ids=${id}&vs_currencies=usd`) as { [k: string]: { usd?: number } } | null;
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
  asset: 'SOL' | 'ETH' | 'BTC',
  connection: Connection,
): Promise<LivePrice | null> {
  try {
    const [address] = postedPricePda(asset);
    const info = await connection.getAccountInfo(address);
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
  asset: 'SOL' | 'ETH' | 'BTC',
  connection: Connection,
): Promise<number | null> {
  const price = await fetchPostedPrice(asset, connection);
  return price ? price.ageSeconds : null;
}

// Tier 1 list, from CoinGecko through /api/coingecko on the same
// site, so the key stays server side. The browser falls back to
// the keyless public CoinGecko API on localhost. A row is only
// ever shown with the price CoinGecko actually returned for it,
// never a made up price. The list is the top 20 after filtering,
// it locks at market creation, it does not move during the day.
export interface TierRow {
  id: string;
  symbol: string;
  name: string;
  priceUsd: number | null;
  change24h: number | null;
  marketCapUsd: number | null;
}

// Stablecoins, wrapped and staked versions, and gold backed
// tokens, filtered out of the top 20 crypto list client side.
// CoinGecko has no exclude parameter, so this list is the filter.
const TIER1_EXCLUDE_IDS = new Set([
  'tether', 'usd-coin', 'dai', 'binance-usd', 'true-usd',
  'first-digital-usd', 'paypal-usd', 'usdd', 'frax', 'ethena-usde',
  'wrapped-bitcoin', 'staked-ether', 'wrapped-steth',
  'lido-staked-ether', 'wrapped-eeth', 'pax-gold', 'tether-gold',
  'coinbase-wrapped-btc', 'rocket-pool-eth', 'mantle-staked-ether',
]);
const TIER1_EXCLUDE_SYMBOLS = new Set([
  'USDT', 'USDC', 'DAI', 'BUSD', 'TUSD', 'FDUSD', 'PYUSD', 'USDD',
  'FRAX', 'USDE', 'WBTC', 'STETH', 'WSTETH', 'WEETH', 'RETH',
  'PAXG', 'XAUT', 'CBETH',
]);

async function fetchTierJson(path: string): Promise<unknown> {
  const viaProxy = await fetchJson(`/api/coingecko${path}`);
  if (viaProxy !== null) return viaProxy;
  return fetchJson(`https://api.coingecko.com/api/v3${path}`);
}

export async function fetchTopCrypto(): Promise<TierRow[]> {
  const data = await fetchTierJson(
    '/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=30&page=1&price_change_percentage=24h',
  );
  if (!Array.isArray(data)) return [];
  const rows: TierRow[] = [];
  for (const item of data as Array<Record<string, unknown>>) {
    const id = typeof item.id === 'string' ? item.id : '';
    const symbol = typeof item.symbol === 'string' ? item.symbol.toUpperCase() : '';
    if (!id || !symbol) continue;
    if (TIER1_EXCLUDE_IDS.has(id) || TIER1_EXCLUDE_SYMBOLS.has(symbol)) continue;
    rows.push({
      id,
      symbol,
      name: typeof item.name === 'string' ? item.name : symbol,
      priceUsd: typeof item.current_price === 'number' ? item.current_price : null,
      change24h: typeof item.price_change_percentage_24h === 'number' ? item.price_change_percentage_24h : null,
      marketCapUsd: typeof item.market_cap === 'number' ? item.market_cap : null,
    });
    if (rows.length >= 20) break;
  }
  return rows;
}

export async function fetchTopStocks(): Promise<TierRow[]> {
  const data = await fetchTierJson('/rwas/markets?asset_type=stock&per_page=20');
  if (!Array.isArray(data)) return [];
  const rows: TierRow[] = [];
  for (const item of data as Array<Record<string, unknown>>) {
    if (typeof item.asset_type === 'string' && item.asset_type !== 'stock') continue;
    const symbol = typeof item.symbol === 'string' ? item.symbol.toUpperCase()
      : typeof item.ticker === 'string' ? String(item.ticker).toUpperCase() : '';
    if (!symbol) continue;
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
    rows.push({
      id: typeof item.id === 'string' ? item.id : symbol,
      symbol,
      name: typeof item.name === 'string' ? item.name : symbol,
      priceUsd: price,
      change24h: change,
      marketCapUsd: marketCap,
    });
  }
  // Top 20 stocks by tokenized market cap, descending.
  rows.sort((a, b) => (b.marketCapUsd ?? 0) - (a.marketCapUsd ?? 0));
  return rows.slice(0, 20);
}
