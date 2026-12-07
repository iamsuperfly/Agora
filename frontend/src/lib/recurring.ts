import { PublicKey } from '@solana/web3.js';

export const KEEPER_CREATOR = new PublicKey(
  'H9WXQz3gKVg2SPWRvyHYtwogVSRRh3tVvFkvLDey78J9',
);

// The deploy wallet before the key rotation on 5 Dec 2026, about
// 00:20 WAT. Its private key was public on GitHub, so the upgrade
// authority moved to KEEPER_CREATOR above and the old wallet was
// revoked. Markets created before the rotation live under this old
// creator PDA, market seeds are [market, creator, id], so a scan
// that only checks the new creator can never find them. Never
// remove this address: the old markets, and any bet in them, are
// still on chain under it.
export const OLD_KEEPER_CREATOR = new PublicKey(
);

// Both creators, new first. The backfill scan checks both, so a
// bet placed before the rotation is repaired just like a new one.
export const KEEPER_CREATORS = [KEEPER_CREATOR, OLD_KEEPER_CREATOR];

export interface Series {
  label: string;
  seconds: number;
  baseId: number;
  asset: 'SOL' | 'ETH' | 'BTC';
}

export const SERIES: Series[] = [
  // House odds series. The keeper creates these markets, base ids
  // 5000000 to 8000000 for SOL, 15000000 to 18000000 for ETH and
  // 25000000 to 28000000 for BTC. The bases are the asset identity
  // too: the program picks the Pyth feed id from the market id,
  // same ranges, feed_id_for_market_id in state.rs.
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

/** Series for one asset, in the same order as SERIES. */
export function seriesForAsset(asset: string): Series[] {
  return SERIES.filter((s) => s.asset === asset);
}

/** Asset for a market id, same rule as the program. */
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
