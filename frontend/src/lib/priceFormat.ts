// Shared USD price formatting, Brody decimals fix, 11 Dec 2026.
// Decimals follow the size of the price, never a fixed asset
// list, so a sub-dollar market question stays readable: XRP
// near $0.76 shows four decimals, DOGE near $0.15 shows five,
// BTC shows two. When two prices are shown together, opening
// and close or threshold and live, pass each as the reference
// for the other so both use the same number of decimals.
export function priceDecimals(priceUsd: number, referenceUsd?: number): number {
  const size = Math.max(Math.abs(priceUsd), Math.abs(referenceUsd ?? 0));
  if (size >= 100) return 2;
  if (size >= 10) return 3;
  if (size >= 0.5) return 4;
  if (size >= 0.1) return 5;
  if (size >= 0.01) return 6;
  if (size >= 0.001) return 7;
  if (size >= 0.0001) return 8;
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
