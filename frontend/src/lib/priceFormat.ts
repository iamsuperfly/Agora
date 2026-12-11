// Shared USD price formatting, 4 significant figures.
// DOGE $0.04684, XRP $0.7676, ANSEM $0.01815, LEO $9.320,
// SOL $56.06, BTC $46,964. Thresholds stay exact micro USD
// on chain, display never rounds a small price to 2 decimals.
// Paired prices use the same decimals.
export function priceDecimals(priceUsd: number, referenceUsd?: number): number {
  const size = Math.max(Math.abs(priceUsd), Math.abs(referenceUsd ?? 0));
  if (size >= 1000) return 0;
  if (size >= 100) return 1;
  if (size >= 10) return 2;
  if (size >= 1) return 3;
  if (size >= 0.1) return 4;
  if (size >= 0.01) return 5;
  if (size >= 0.001) return 6;
  if (size >= 0.0001) return 7;
  if (size >= 0.00001) return 8;
  return 10;
}
export function formatPriceUsd(priceUsd: number, referenceUsd?: number): string {
  if (!Number.isFinite(priceUsd)) return 'Price unavailable';
  const decimals = priceDecimals(priceUsd, referenceUsd);
  return `$${priceUsd.toLocaleString(undefined, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}
