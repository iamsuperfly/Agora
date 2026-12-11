// Lock rollover guards, 12 Dec 2026. Pure helpers, no I/O,
// so keeper/lock-rollover-test.mjs can prove the midnight
// Top 20 change without touching the chain.
//
// The incident: AVAX dropped out of the 12 Dec lock, CC took
// its slot index. An AVAX market created under the 11 Dec
// lock settled at CC's price because the keeper priced the
// stored asset from the slot series. Three guards stop a
// repeat: dropped members ride along price-only, a stored
// asset is priced only from its own series, and a close
// price more than 20x from the threshold never settles.

/** Members of prior locks missing from today's lock.
 * today and each prior lock are { crypto, stocks } member
 * lists, each member { id, symbol }. Prior locks newest
 * first. A symbol dropped two days ago can still have a
 * 1d market inside the 6 hour late settle window after the
 * second midnight, so callers pass two prior days. */
export function droppedMembers(today, priorLocks) {
  const todaySymbols = new Set(
    [...(today?.crypto ?? []), ...(today?.stocks ?? [])].map((m) => m.symbol),
  );
  const seen = new Set();
  const out = [];
  for (const lock of priorLocks) {
    if (!lock) continue;
    const members = [
      ...(lock.crypto ?? []).map((m) => ({ ...m, assetClass: 'crypto' })),
      ...(lock.stocks ?? []).map((m) => ({ ...m, assetClass: 'stocks' })),
    ];
    for (const m of members) {
      if (!m.symbol || todaySymbols.has(m.symbol) || seen.has(m.symbol)) continue;
      seen.add(m.symbol);
      out.push(m);
    }
  }
  return out;
}

/** The series a stored asset settles from: its own series
 * from today or a prior lock, never the slot series when
 * the slot now belongs to another asset. Null means skip,
 * a late settle beats a wrong settle. */
export function settleSeriesForStored(stored, slotAsset, slotSeries, seriesByAsset) {
  return (seriesByAsset && seriesByAsset.get(stored)) || (stored === slotAsset ? slotSeries : null);
}

/** True when a close price is more than 20x away from any
 * market threshold in the partition: a wrong-asset price,
 * not a market move. AVAX threshold $5.67, CC price
 * $0.069158, 82x away. Exactly 20x is allowed, past it is
 * refused, same rule in api/keeper.ts. */
export function closePriceInsane(priceUsd, list) {
  return list.some(
    (c) => c.thresholdUsd > 0 && (priceUsd > c.thresholdUsd * 20 || priceUsd < c.thresholdUsd / 20),
  );
}
