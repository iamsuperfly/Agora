import { PublicKey } from '@solana/web3.js';

export const KEEPER_CREATOR = new PublicKey(
  'H9WXQz3gKVg2SPWRvyHYtwogVSRRh3tVvFkvLDey78J9',
);

// Agora has one creator only, the Agora keeper wallet above. The
// Gerda key rotation history does not apply here: no Agora market
// was ever created under another creator, so there is no old
// creator to scan for.
export const KEEPER_CREATORS = [KEEPER_CREATOR];

export interface Series {
  label: string;
  seconds: number;
  baseId: number;
  // Asset symbol, 'SOL', 'ETH', 'BTC' on the old series, any
  // Top 20 symbol on a Tier 1d series, for example 'XRP'.
  asset: string;
}

export const SERIES: Series[] = [
  // House odds series. The keeper creates these markets, base ids
  // 5000000 to 8000000 for SOL, 15000000 to 18000000 for ETH and
  // 25000000 to 28000000 for BTC. The bases are the asset identity
  // too: the program picks the CoinGecko source id from the market
  // id, same ranges, source_id_for_market_id in state.rs.
  { label: '30m', seconds: 1800, baseId: 5000000, asset: 'SOL' },
  { label: '1h', seconds: 3600, baseId: 6000000, asset: 'SOL' },
  { label: '4h', seconds: 14400, baseId: 7000000, asset: 'SOL' },
  { label: '1d', seconds: 86400, baseId: 8000000, asset: 'SOL' },
  { label: '30m', seconds: 1800, baseId: 15000000, asset: 'ETH' },
  { label: '1h', seconds: 3600, baseId: 16000000, asset: 'ETH' },
  { label: '4h', seconds: 14400, baseId: 17000000, asset: 'ETH' },
  { label: '1d', seconds: 86400, baseId: 18000000, asset: 'ETH' },
  { label: '30m', seconds: 1800, baseId: 25000000, asset: 'BTC' },
  { label: '1h', seconds: 3600, baseId: 26000000, asset: 'BTC' },
  { label: '4h', seconds: 14400, baseId: 27000000, asset: 'BTC' },
  { label: '1d', seconds: 86400, baseId: 28000000, asset: 'BTC' },
];

/** Series for one asset, in the same order as SERIES. A Tier
 * asset, any symbol outside the old three, has one series only,
 * the 1d series for its lock index, passed in as tierIndex.
 * The index is the asset's position in the day's combined
 * lock, crypto 0 to 19 then stocks 20 to 39, read from
 * /api/top20 at run time, never a fixed list. Without an index
 * a Tier asset has no series, so no market id is ever guessed
 * from a stale list. */
export function seriesForAsset(asset: string, tierIndex?: number): Series[] {
  const old = SERIES.filter((s) => s.asset === asset);
  if (old.length > 0) return old;
  if (typeof tierIndex === 'number') return [tierSeriesForIndex(tierIndex, asset)];
  return [];
}

/** Base id for a Tier 1d market: 100000000 plus the lock index
 * times 1000000. The index is the day's lock position, stable
 * for the day, and the epoch differs daily, so no two days
 * collide and no Tier base ever overlaps the old series. */
export function tierBaseIdForIndex(index: number): number {
  return 100_000_000 + index * 1_000_000;
}

/** The 1d series for one Tier asset, from its lock index. */
export function tierSeriesForIndex(index: number, symbol: string): Series {
  return { label: '1d', seconds: 86400, baseId: tierBaseIdForIndex(index), asset: symbol };
}

/** Asset for a market id, same rule as the program. Tier ids
 * carry no asset in the id: read the source id stored on the
 * market instead. */
export function assetForMarketId(marketId: number): 'SOL' | 'ETH' | 'BTC' {
  if (marketId >= 21_000_000 && marketId <= 28_999_999) return 'BTC';
  return marketId >= 11_000_000 && marketId <= 18_999_999 ? 'ETH' : 'SOL';
}

export function epochFor(series: Series, nowSecs: number): number {
  return Math.floor(nowSecs / series.seconds);
}

export function marketIdFor(series: Series, nowSecs: number): bigint {
  return BigInt(series.baseId + epochFor(series, nowSecs));
}

export function closeTsFor(series: Series, nowSecs: number): number {
  return (epochFor(series, nowSecs) + 1) * series.seconds;
}

export function questionFor(series: Series, thresholdUsd: number): string {
  const thr = series.asset === 'BTC' ? thresholdUsd.toFixed(0) : thresholdUsd.toFixed(2);
  return `Will ${series.asset} close above $${thr} in ${series.label}?`;
}

// Threshold from the live price: 2 decimals for SOL and ETH,
// whole dollars for BTC, so a BTC market asks about $43747,
// not $43746.95.
export function roundThresholdUsd(priceUsd: number, asset: string = 'SOL'): number {
  if (asset === 'BTC') return Math.max(1, Math.round(priceUsd));
  return Math.max(0.01, Math.round(priceUsd * 100) / 100);
}

// Threshold as text: whole dollars for BTC, 2 decimals otherwise.
export function formatThresholdUsd(asset: string, thresholdUsd: number): string {
  return asset === 'BTC' ? `$${thresholdUsd.toFixed(0)}` : `$${thresholdUsd.toFixed(2)}`;
}
