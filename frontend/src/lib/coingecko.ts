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
