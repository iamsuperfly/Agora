// Lock rollover tests, 12 Dec 2026. Run: node keeper/lock-rollover-test.mjs
// Proves the midnight Top 20 change cannot repeat the AVAX/CC
// wrong-price settle, and the cash out preview maths matches
// the program integer maths exactly. No chain, no network.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { droppedMembers, settleSeriesForStored, closePriceInsane, slotMarketMatchesAsset, precreateCrossesLockDay, lagosDateOfTs } from './lock-rollover.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

// Yesterday AVAX at index 19, today CC takes the slot.
const member = (symbol) => ({ id: symbol.toLowerCase(), symbol });
const today = { crypto: [member('BTC'), member('CC')], stocks: [member('MSFT')] };
const yesterday = { crypto: [member('BTC'), member('AVAX')], stocks: [member('MSFT'), member('OLDSTOCK')] };
const twoDaysAgo = { crypto: [member('AVAX'), member('GONE')], stocks: [] };

const dropped = droppedMembers(today, [yesterday, twoDaysAgo]);
assert.deepEqual(dropped.map((m) => m.symbol), ['AVAX', 'OLDSTOCK', 'GONE'],
  'dropped members from two prior days ride along, deduped, today members excluded');
assert.equal(dropped[0].assetClass, 'crypto');
assert.equal(dropped[1].assetClass, 'stocks');
assert.deepEqual(droppedMembers(today, [null, undefined]), [], 'missing prior lock is empty, not a crash');

// Stored AVAX settles from its own prior-lock series, never
// the CC slot series. Unknown stored asset skips.
const ccSeries = { asset: 'CC', coingeckoId: 'canton-network' };
const avaxSeries = { asset: 'AVAX', coingeckoId: 'avalanche-2' };
const seriesByAsset = new Map([['CC', ccSeries], ['AVAX', avaxSeries]]);
assert.equal(settleSeriesForStored('AVAX', 'CC', ccSeries, seriesByAsset), avaxSeries,
  'dropped AVAX prices from AVAX series, not the CC slot');
assert.equal(settleSeriesForStored('CC', 'CC', ccSeries, seriesByAsset), ccSeries);
assert.equal(settleSeriesForStored('UNKNOWN', 'CC', ccSeries, seriesByAsset), null,
  'unknown stored asset refuses the slot price');
assert.equal(settleSeriesForStored('SOL', 'SOL', { asset: 'SOL' }, new Map()).asset, 'SOL',
  'house asset falls back to its own slot series');

// Sanity guard: the incident numbers, boundaries, normal move.
assert.equal(closePriceInsane(0.069158, [{ thresholdUsd: 5.67 }]), true, 'CC price on AVAX market refused');
assert.equal(closePriceInsane(5.665, [{ thresholdUsd: 5.67 }]), false, 'true AVAX close settles');
assert.equal(closePriceInsane(113.4, [{ thresholdUsd: 5.67 }]), false, 'exactly 20x allowed');
assert.equal(closePriceInsane(113.41, [{ thresholdUsd: 5.67 }]), true, 'past 20x refused');
assert.equal(closePriceInsane(0.2835, [{ thresholdUsd: 5.67 }]), false, 'exactly twentieth allowed');
assert.equal(closePriceInsane(0.28, [{ thresholdUsd: 5.67 }]), true, 'below twentieth refused');
assert.equal(closePriceInsane(100, [{ thresholdUsd: 0 }]), false, 'no threshold, no guard');

// Creation identity: SPCX and CRCL swapped stock slots on
// 12 Dec 2026. The 1h slot market stored CRCL at $44.56
// while the SPCX row read it as SPCX at $143.7.
assert.equal(slotMarketMatchesAsset('CRCL', 'SPCX'), false, 'stored CRCL is not the SPCX market');
assert.equal(slotMarketMatchesAsset('SPCX', 'CRCL'), false, 'stored SPCX is not the CRCL market');
assert.equal(slotMarketMatchesAsset('SPCX', 'SPCX'), true);
assert.equal(slotMarketMatchesAsset('', 'SPCX'), true, 'legacy market, no stored source');
assert.equal(slotMarketMatchesAsset(' spcx ', 'SPCX'), true, 'stored source normalised');

// Pre-create across Lagos midnight bakes the old lock asset
// into the new day slot. 22:55 UTC is 23:55 Lagos 11 Dec,
// next 30m epoch starts 23:00 UTC, 00:00 Lagos 12 Dec.
const dec11_2255utc = Math.floor(Date.UTC(2026, 11, 11, 22, 55) / 1000);
assert.equal(lagosDateOfTs(dec11_2255utc), '2026-12-11');
assert.equal(precreateCrossesLockDay(dec11_2255utc, dec11_2255utc + 300), true,
  'pre-create into the new Lagos day refused');
assert.equal(precreateCrossesLockDay(dec11_2255utc, dec11_2255utc - 1500), false,
  'same Lagos day pre-create allowed');

// Cash out preview exactness: transpile the frontend module
// and check the integer helpers against hand-worked program
// vectors from oracle.rs multi_cashout_payout and
// cashout_payout.
const ts = (await import(path.join(here, '../frontend/node_modules/typescript/lib/typescript.js'))).default;
const src = fs.readFileSync(path.join(here, '../frontend/src/lib/houseOdds.ts'), 'utf8');
const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const tmp = path.join(os.tmpdir(), 'agora-houseOdds-test.mjs');
fs.writeFileSync(tmp, js);
const odds = await import(tmp);

// Superfly slip shape: stake 50, locked 4.370x across 7 legs.
// Locked milli product must equal the stored combined.
const lockedMilli = [1221, 1210, 1161, 1236, 1269, 1347, 1206];
assert.equal(odds.combinedOddsRawMilli(lockedMilli), 4370n, 'locked combined milli exact');
// Current combined 14.42x in milli legs: value truncates
// like the program, capped at 0.95 x stake with no leg won.
const currentMilli = [1500, 1500, 1500, 1500, 1500, 1500, 1277];
const capped = odds.multiCappedPayoutBase(50_000_000n, lockedMilli, 218_523_553n);
const payout = odds.multiCashOutPayoutBase(50_000_000n, lockedMilli, currentMilli, capped, []);
const expected = (50_000_000n * 4370n * 9500n) / odds.combinedOddsRawMilli(currentMilli) / 10000n;
assert.equal(payout, expected < 47_500_000n ? expected : 47_500_000n, 'multi payout integer exact');
// Won leg lifts the cap by its locked odds.
const payoutWon = odds.multiCashOutPayoutBase(50_000_000n, lockedMilli, currentMilli, capped, [2000]);
assert.ok(payoutWon >= payout, 'won leg never lowers cash out');
// Single: stake 20 at 1.90 locked, current 1.50, cap 0.95x stake.
assert.equal(odds.singleCashOutPayoutBase(20_000_000n, 1900, 1500, 1_000_000_000n), 19_000_000n);
// Single losing: current 3.80, value halves under the cap.
assert.equal(
  odds.singleCashOutPayoutBase(20_000_000n, 1900, 3800, 1_000_000_000n),
  ((20_000_000n * 1900n) / 3800n * 9500n) / 10000n,
);
assert.equal(odds.oddsMilli(1.2345), 1235, 'leg odds milli rounding matches program round');

console.log('lock rollover tests passed');
