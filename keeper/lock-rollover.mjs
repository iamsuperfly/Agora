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

/** Creation identity, 12 Dec 2026: market ids are slot based,
 * so when the daily lock reorders (SPCX and CRCL swapped
 * stock slots 1 and 2 on 12 Dec), a market created before
 * Lagos midnight for an epoch closing after it sits in the
 * slot the new lock gives another asset. Its stored source
 * is the truth. A slot market whose stored source is not
 * the series asset is not this asset's market: creation
 * must not claim it exists for this asset, and no screen
 * may show its threshold under this asset's name. Empty
 * stored source is a legacy market, treated as matching. */
export function slotMarketMatchesAsset(storedSourceId, asset) {
  if (!storedSourceId) return true;
  return storedSourceId.trim().toUpperCase() === String(asset).trim().toUpperCase();
}

/** Lagos calendar date of a unix second, YYYY-MM-DD. The
 * daily lock flips at Lagos midnight, 23:00 UTC. */
export function lagosDateOfTs(tsSecs) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(tsSecs * 1000));
}

/** True when pre-creating the next epoch now would bake
 * today's lock asset into a slot epoch that starts on a
 * later Lagos day, when the lock may give that slot to
 * another asset (SPCX/CRCL swap, 12 Dec 2026). Skip the
 * pre-create; the first create pass of the new Lagos day
 * creates it under the new lock. */
export function precreateCrossesLockDay(nowSecs, nextEpochStartSecs) {
  return lagosDateOfTs(nextEpochStartSecs) > lagosDateOfTs(nowSecs);
}
