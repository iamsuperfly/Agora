// Shared USD price formatting. Thresholds are stored on chain
// in micro USD, so display shows the exact micro value: enough
// decimals for the exact number, never rounded up to two.
// Paired prices use the same decimals, the larger exact need.
function minDecimals(size: number): number {
  if (size >= 100) return 2;
  if (size >= 10) return 3;
  if (size >= 0.5) return 4;
  if (size >= 0.1) return 5;
  if (size >= 0.01) return 6;
  if (size >= 0.001) return 7;
  if (size >= 0.0001) return 8;
  return 10;
}
function exactMicroDecimals(priceUsd: number): number {
  let micro = Math.abs(Math.round(priceUsd * 1_000_000));
  if (micro === 0) return 0;
  let decimals = 6;
  while (decimals > 0 && micro % 10 === 0) { micro = Math.floor(micro / 10); decimals -= 1; }
  return decimals;
}
export function priceDecimals(priceUsd: number, referenceUsd?: number): number {
  const size = Math.max(Math.abs(priceUsd), Math.abs(referenceUsd ?? 0));
  const exact = Math.max(exactMicroDecimals(priceUsd), referenceUsd !== undefined ? exactMicroDecimals(referenceUsd) : 0);
  // Exact micro value wins over the size minimum, capped at 6
  // unless the price itself is sub-micro and needs more.
  return Math.max(minDecimals(size), Math.min(exact, 6));
}
export function formatPriceUsd(priceUsd: number, referenceUsd?: number): string {
  if (!Number.isFinite(priceUsd)) return 'Price unavailable';
  const decimals = priceDecimals(priceUsd, referenceUsd);
  const exact = Math.round(priceUsd * 1_000_000) / 1_000_000;
  const shown = decimals <= 6 ? exact : priceUsd;
  return `$${shown.toLocaleString(undefined, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}
