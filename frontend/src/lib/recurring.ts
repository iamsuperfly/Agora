import { PublicKey } from '@solana/web3.js';
import { formatPriceUsd, priceDecimals } from './priceFormat';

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
 * asset, any symbol outside the old three, has four series,
 * 30m, 1h, 4h and 1d, from its lock index, passed in as
 * tierIndex. The index is the asset's position in the day's
 * combined lock, crypto 0 to 19 then stocks 20 to 39, read
 * from /api/top20 at run time, never a fixed list. Without an
 * index a Tier asset has no series, so no market id is ever
 * guessed from a stale list. The daily list decides WHICH 40
 * assets are tradable that day, the four durations decide HOW
 * LONG each market runs: the 24h list refresh is not a market
 * duration. */
export function seriesForAsset(asset: string, tierIndex?: number): Series[] {
  const old = SERIES.filter((s) => s.asset === asset);
  if (old.length > 0) return old;
  if (typeof tierIndex === 'number') return tierSeriesForIndex(tierIndex, asset);
  return [];
}

/** Base id for a Tier 1d market: 100000000 plus the lock index
 * times 1000000. The index is the day's lock position, stable
 * for the day, and the epoch differs daily, so no two days
 * collide and no Tier base ever overlaps the old series. The
 * 1d base is unchanged since 8 Dec 2026, so the 1d markets
 * already live keep the same market id, no migration, no
 * orphaned bets. */
export function tierBaseIdForIndex(index: number): number {
  return 100_000_000 + index * 1_000_000;
}

/** Short durations for a Tier asset live in a fresh region,
 * 200000000 and up, three million blocks per lock index, one
 * million block per duration: slot 0 is 30m, slot 1 is 1h,
 * slot 2 is 4h. A fresh region, not the 100000000 region,
 * because the 1d bases already occupy 100000000 to 139000000:
 * reusing that region for four slots per index would give the
 * new 1d slot the same base as another index's live 1d market
 * and the same market id. The fresh region never overlaps the
 * 1d region, the house series, or another index's slots, and
 * the one million spacing per slot is safe for about 57 years
 * on 30m epochs, longer on the slower durations. */
export const TIER_SHORT_BASE = 200_000_000;
export const TIER_SHORT_DURATIONS: { label: string; seconds: number; slot: number }[] = [
  { label: '30m', seconds: 1800, slot: 0 },
  { label: '1h', seconds: 3600, slot: 1 },
  { label: '4h', seconds: 14400, slot: 2 },
];

/** Base id for one short Tier duration: 200000000 plus the
 * lock index times 3000000 plus the duration slot times
 * 1000000. */
export function tierShortBaseIdForIndex(index: number, slot: number): number {
  return TIER_SHORT_BASE + index * 3_000_000 + slot * 1_000_000;
}

/** The four series for one Tier asset, in duration order
 * 30m, 1h, 4h, 1d, from its lock index. */
export function tierSeriesForIndex(index: number, symbol: string): Series[] {
  return [
    ...TIER_SHORT_DURATIONS.map((d) => ({
      label: d.label,
      seconds: d.seconds,
      baseId: tierShortBaseIdForIndex(index, d.slot),
      asset: symbol,
    })),
    { label: '1d', seconds: 86400, baseId: tierBaseIdForIndex(index), asset: symbol },
  ];
}

/** Lock index for a Tier market id, or undefined when the id
 * is not a Tier market. The 1d base gives the index directly,
 * a short base gives it by its three million block. */
export function tierIndexForMarketId(marketId: number): number | undefined {
  const base = Math.floor(marketId / 1_000_000) * 1_000_000;
  if (base >= 100_000_000 && base < 140_000_000) return (base - 100_000_000) / 1_000_000;
  if (base >= TIER_SHORT_BASE && base < TIER_SHORT_BASE + 40 * 3_000_000) {
    return Math.floor((base - TIER_SHORT_BASE) / 3_000_000);
  }
  return undefined;
}

/** The market ids of the other three durations of the same
 * Tier asset, in duration order 30m, 1h, 4h, 1d, for the epoch
 * the clock is in. UI only: the program has no Tier siblings,
 * see sibling_market_ids in program/src/state.rs, so these ids
 * are never passed to the program, they only feed the frontend
 * aggregate book across the four durations of one asset. */
export function tierSiblingIds(marketId: number, nowSecs: number): number[] {
  const index = tierIndexForMarketId(marketId);
  if (index === undefined) return [];
  const base = Math.floor(marketId / 1_000_000) * 1_000_000;
  return tierSeriesForIndex(index, '')
    .filter((s) => s.baseId !== base)
    .map((s) => s.baseId + Math.floor(nowSecs / s.seconds));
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

export function questionFor(series: Series, thresholdUsd: number, referenceUsd?: number): string {
  return `Will ${series.asset} close above ${formatPriceUsd(thresholdUsd, referenceUsd)} in ${series.label}?`;
}

// Threshold from the live price, rounded to the decimals its
// size is shown with, so the preview question matches the
// price line next to it.
export function roundThresholdUsd(priceUsd: number, _asset: string = 'SOL'): number {
  const factor = 10 ** priceDecimals(priceUsd);
  return Math.max(1 / factor, Math.round(priceUsd * factor) / factor);
}

// Threshold as text, decimals by size. Pass the live or close
// price as reference so both sides of the question line up.
export function formatThresholdUsd(_asset: string, thresholdUsd: number, referenceUsd?: number): string {
  return formatPriceUsd(thresholdUsd, referenceUsd);
}
