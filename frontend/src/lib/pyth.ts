// Live SOL, ETH and BTC prices. Binance is the first source: its public
// ticker endpoint is free, needs no key, and works in a browser.
// Binance.com is geo blocked from here, Binance.us works, so try
// .us first, then .com, then Bitget, then Bybit, then CoinGecko,
// then Pyth on chain last. CoinGecko was NOT removed, it is still
// the fallback before Pyth, it just lags, so it sits after the
// exchanges. Bybit is geo blocked from this sandbox (CloudFront
// country block, checked 5 Dec 2026), so it is coded as a fallback
// and will simply be skipped here, it may work from other places.
// Pyth is the price that settles markets, but for display any of
// these is fine, and the public APIs do not depend on the devnet RPC,
// which is the thing that rate limits and fails in browsers.
// Yes, Binance is okay for the SOL price. It does NOT fix the MARKET
// panel: that panel loads the market account from the Solana chain,
// not a price, so it needs the RPC fallback in solana.ts instead.
import { Connection, PublicKey } from '@solana/web3.js';
import {
  BTC_USD_FEED_ID_HEX,
  BTC_USD_PUSH_FEED_ACCOUNT,
  ETH_USD_FEED_ID_HEX,
  ETH_USD_PUSH_FEED_ACCOUNT,
  SOL_USD_FEED_ID_HEX,
  SOL_USD_PUSH_FEED_ACCOUNT,
} from './solana';

export interface LivePrice {
  priceUsd: number;
  confUsd: number;
  publishTime: Date;
  ageSeconds: number;
  source: 'Pyth' | 'CoinGecko' | 'Binance' | 'Bitget' | 'Bybit';
}

const DISCRIMINATOR_HEX = '22f123639d7ef4cd';

export function parsePriceUpdateV2(data: Buffer, feedIdHex: string = SOL_USD_FEED_ID_HEX): LivePrice | null {
  if (data.length < 134) return null;
  if (data.subarray(0, 8).toString('hex') !== DISCRIMINATOR_HEX) return null;
  if (data[40] !== 1) return null; // not Fully verified
  const off = 41;
  const feedId = data.subarray(off, off + 32).toString('hex');
  if (feedId !== feedIdHex) return null;
  const price = data.readBigInt64LE(off + 32);
  const conf = data.readBigUInt64LE(off + 40);
  const exponent = data.readInt32LE(off + 48);
  const publishTime = Number(data.readBigInt64LE(off + 52));
  const scale = 10 ** exponent;
  return {
    priceUsd: Number(price) * scale,
    confUsd: Number(conf) * scale,
    publishTime: new Date(publishTime * 1000),
    ageSeconds: Math.max(0, Math.floor(Date.now() / 1000) - publishTime),
    source: 'Pyth',
  };
}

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

async function fetchCoinGecko(asset: 'SOL' | 'ETH' | 'BTC' = 'SOL'): Promise<LivePrice | null> {
  const id = asset === 'ETH' ? 'ethereum' : asset === 'BTC' ? 'bitcoin' : 'solana';
  const data = await fetchJson(
    `https://api.coingecko.com/api/v3/simple/price?ids=${id}&vs_currencies=usd`,
  ) as { solana?: { usd?: number }; ethereum?: { usd?: number }; bitcoin?: { usd?: number } } | null;
  const price = asset === 'ETH' ? data?.ethereum?.usd : asset === 'BTC' ? (data as any)?.bitcoin?.usd : data?.solana?.usd;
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

async function fetchPyth(
  connection: Connection,
  account: PublicKey,
  feedIdHex: string,
): Promise<LivePrice | null> {
  try {
    const info = await connection.getAccountInfo(account);
    if (info?.data) {
      const parsed = parsePriceUpdateV2(Buffer.from(info.data), feedIdHex);
      if (parsed && parsed.ageSeconds < 120) return parsed;
    }
  } catch {
    // Fall through, Pyth needs the devnet RPC and it can fail.
  }
  return null;
}

// Cash out v3, 5 Dec 2026: the raw Pyth push feed price for an
// asset, with its real publish age, no age cutoff. The fallback
// display prices are Binance, Bitget, Bybit and CoinGecko, their
// age is always 0, so they cannot tell a fresh Pyth price from a
// stale one. Only this read can drive the cash out freshness gate:
// a cash out must not be priced on a Pyth price older than 120 seconds.
// Returns null when the account cannot be read or parsed.
export async function fetchPythFeedPrice(
  asset: 'SOL' | 'ETH' | 'BTC',
  connection: Connection,
): Promise<LivePrice | null> {
  const account = asset === 'BTC' ? BTC_USD_PUSH_FEED_ACCOUNT : asset === 'ETH' ? ETH_USD_PUSH_FEED_ACCOUNT : SOL_USD_PUSH_FEED_ACCOUNT;
  const feedIdHex = asset === 'BTC' ? BTC_USD_FEED_ID_HEX : asset === 'ETH' ? ETH_USD_FEED_ID_HEX : SOL_USD_FEED_ID_HEX;
  // Retry a failed read, 7 Dec 2026: a single network blip used
  // to return null and mark a whole multi bet slip stale, so a
  // transient failure no longer kills the reprice on first try.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const info = await connection.getAccountInfo(account);
      if (!info?.data) return null;
      return parsePriceUpdateV2(Buffer.from(info.data), feedIdHex);
    } catch {
      if (attempt < 2) await new Promise((r) => setTimeout(r, 500));
    }
  }
  return null;
}

// Cash out v3, 5 Dec 2026: the age in seconds of the Pyth push
// feed price for an asset, or null when it cannot be read. Null
// is treated as stale by the caller, cash out pauses, it never
// prices on an unknown age.
export async function fetchPythFeedAge(
  asset: 'SOL' | 'ETH' | 'BTC',
  connection: Connection,
): Promise<number | null> {
  const price = await fetchPythFeedPrice(asset, connection);
  return price ? price.ageSeconds : null;
}

// Live SOL/USD price, 6 Dec 2026: the Pyth push feed on chain
// first, so the preview prices from the same feed the program
// locks odds from, then Binance .us, Binance .com, Bitget, Bybit,
// CoinGecko as fallbacks when the Pyth price is stale or unreadable.
export async function fetchLiveSolPrice(
  connection: Connection,
  account: PublicKey = SOL_USD_PUSH_FEED_ACCOUNT,
): Promise<LivePrice | null> {
  void account;
  return (
    (await fetchPyth(connection, SOL_USD_PUSH_FEED_ACCOUNT, SOL_USD_FEED_ID_HEX)) ??
    (await fetchBinance('https://api.binance.us/api/v3/ticker/price?symbol=SOLUSDT')) ??
    (await fetchBinance('https://api.binance.com/api/v3/ticker/price?symbol=SOLUSDT')) ??
    (await fetchBitget('SOLUSDT')) ??
    (await fetchBybit('SOLUSDT')) ??
    (await fetchCoinGecko('SOL'))
  );
}

// Live ETH/USD price, same sources and same order as SOL: the
// Pyth push feed on chain first, then Binance .us, Binance .com,
// Bitget, Bybit, CoinGecko. Pyth is first so the preview prices
// from the same feed the program locks odds from. The ETH feed
// account is 4Ruku1Seg5iaUQT9pQmbfR9RB1r4iYWmiZhrh9A2idwo,
// shard 1, verified live on devnet 5 Dec 2026. Shard 0 stalled
// the same day, last publish 17:20:32 WAT, about 4h45m stale.
export async function fetchLiveEthPrice(
  connection: Connection,
  account: PublicKey = ETH_USD_PUSH_FEED_ACCOUNT,
): Promise<LivePrice | null> {
  void account;
  return (
    (await fetchPyth(connection, ETH_USD_PUSH_FEED_ACCOUNT, ETH_USD_FEED_ID_HEX)) ??
    (await fetchBinance('https://api.binance.us/api/v3/ticker/price?symbol=ETHUSDT')) ??
    (await fetchBinance('https://api.binance.com/api/v3/ticker/price?symbol=ETHUSDT')) ??
    (await fetchBitget('ETHUSDT')) ??
    (await fetchBybit('ETHUSDT')) ??
    (await fetchCoinGecko('ETH'))
  );
}

// Live BTC/USD price, same sources and same order as SOL and ETH:
// the Pyth push feed on chain first, then Binance .us, Binance
// .com, Bitget, Bybit, CoinGecko. The BTC feed account is
// 4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo, verified live on
// devnet 5 Dec 2026, Step 0: BTC $43746.95, 47 seconds old.
export async function fetchLiveBtcPrice(
  connection: Connection,
  account: PublicKey = BTC_USD_PUSH_FEED_ACCOUNT,
): Promise<LivePrice | null> {
  void account;
  return (
    (await fetchPyth(connection, BTC_USD_PUSH_FEED_ACCOUNT, BTC_USD_FEED_ID_HEX)) ??
    (await fetchBinance('https://api.binance.us/api/v3/ticker/price?symbol=BTCUSDT')) ??
    (await fetchBinance('https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT')) ??
    (await fetchBitget('BTCUSDT')) ??
    (await fetchBybit('BTCUSDT')) ??
    (await fetchCoinGecko('BTC'))
  );
}

/** Live price for an asset, 'SOL', 'ETH' or 'BTC'. */
export async function fetchLivePrice(
  asset: string,
  connection: Connection,
): Promise<LivePrice | null> {
  if (asset === 'BTC') return fetchLiveBtcPrice(connection);
  return asset === 'ETH' ? fetchLiveEthPrice(connection) : fetchLiveSolPrice(connection);
}
