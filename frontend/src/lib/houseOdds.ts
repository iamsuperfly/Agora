// Agora house odds, v2. Same formula as HOUSE_ODDS_DESIGN.md section 2,
// same constants. In house mode markets this formula drives the live
// odds display and the cash out value; the program locks the odds on
// chain at bet time. Do not use this file to settle anything.

// Cash out v2, 5 Dec 2026: sigma 0.030, up from 0.015. The old
// sigma made odds jump on a 0.5 percent price move, so cash out
// swung by half a stake on noise. Doubling sigma halves that
// sensitivity. Odds still move, just slower and smoother.
/** Volatility per hour, SOL. ETH is 0.010, BTC is 0.008,
 * see HOUSE_SIGMA_ETH_HOURLY and HOUSE_SIGMA_BTC_HOURLY. */
export const HOUSE_SIGMA_HOURLY = 0.030;

/** Volatility per hour, ETH. ETH usually moves less per hour
 * than SOL, so it gets a narrower range and fairer, shorter
 * odds near the middle. The program uses the same value, picked
 * from the market feed id, sigma_hourly_bps_for_feed. */
export const HOUSE_SIGMA_ETH_HOURLY = 0.010;

/** Volatility per hour, BTC. BTC usually moves less per hour
 * than ETH, so it gets the narrowest range of the three. The
 * program uses the same value, picked from the market feed id,
 * sigma_hourly_bps_for_feed. */
export const HOUSE_SIGMA_BTC_HOURLY = 0.008;

/** Volatility per hour for a Tier crypto asset, 150 bps, the
 * sigma the keeper stores at creation for a new crypto market. */
export const HOUSE_SIGMA_TIER_CRYPTO_HOURLY = 0.015;

/** Volatility per hour for a Tier stock, 60 bps, the sigma the
 * keeper stores at creation for a new stock market. Stocks move
 * less per hour than crypto, so they get the narrower range. */
export const HOUSE_SIGMA_TIER_STOCK_HOURLY = 0.006;

/** Volatility per hour for an asset, any symbol. The old three
 * keep their values. Any other crypto gets the Tier crypto
 * sigma, any stock the Tier stock sigma, the same values the
 * keeper stores at creation, so the preview and the locked
 * odds agree. */
export function sigmaForAsset(asset: string, isStock = false): number {
  if (asset === 'BTC') return HOUSE_SIGMA_BTC_HOURLY;
  if (asset === 'ETH') return HOUSE_SIGMA_ETH_HOURLY;
  if (asset === 'SOL') return HOUSE_SIGMA_HOURLY;
  return isStock ? HOUSE_SIGMA_TIER_STOCK_HOURLY : HOUSE_SIGMA_TIER_CRYPTO_HOURLY;
}

/** Realised vol clamp, Realised vol fix 1, 5 Dec 2026: the keeper
 * computes sigma as a 25/75 blend of the last 60 one minute
 * candles and the last 168 one hour candles at market creation,
 * clamps it to 0.5 to 2.0 percent per hour,
 * and stores it on the market in basis points x10000. 0 means
 * unset, a market created before this fix. */
export const REALISED_VOL_MIN_HOURLY = 0.005;
export const REALISED_VOL_MAX_HOURLY = 0.02; // horizon fix 5 Dec 2026: was 0.08, 749 percent annualised, never bound

/** Sigma for a market, in per hour units. The stored realised
 * vol wins when it is in range, otherwise the hardcoded sigma
 * for the asset, the same fallback the program uses, so the
 * preview and the locked odds agree. sigmaBps is the stored
 * value from the market account, reserved[25..29], 0 when unset. */
/** Calmer odds sigma floors per asset class, bps x10000 per
 * hour, 12 Dec 2026. Defaults only, live values come from the
 * config account reserved[15..25], same values the program
 * reads in Config::sigma_floor_bps_for_source. Each floor is
 * 1.5x the sigma that class priced at before, so a price tick
 * moves probability about a third less. Overround untouched. */
export interface SigmaFloorsBps { btc: number; eth: number; sol: number; crypto: number; stock: number }
export const DEFAULT_SIGMA_FLOORS_BPS: SigmaFloorsBps = { btc: 120, eth: 150, sol: 450, crypto: 225, stock: 90 };
export const DEFAULT_MASSIVE_SHIFT_BPS = 2500;

export function sigmaFloorBpsFor(asset: string, isStock: boolean, floors: SigmaFloorsBps = DEFAULT_SIGMA_FLOORS_BPS, sourceId = ''): number {
  if (asset === 'BTC') return floors.btc;
  if (asset === 'ETH') return floors.eth;
  if (asset === 'SOL') return floors.sol;
  if (isStock || sourceId.includes('tokenized') || sourceId.includes('bstocks')) return floors.stock;
  return floors.crypto;
}

/** Effective sigma mirrors program Config::effective_sigma_bps:
 * stored sigma or class fallback, raised to the config floor. */
export function sigmaUsdForMarket(sigmaBps: number | undefined | null, asset: string, isStock = false, floors: SigmaFloorsBps = DEFAULT_SIGMA_FLOORS_BPS, sourceId = ''): number {
  const base = (typeof sigmaBps === 'number' && sigmaBps >= 50 && sigmaBps <= 200)
    ? sigmaBps / 10000
    : sigmaForAsset(asset, isStock || sourceId.includes('tokenized') || sourceId.includes('bstocks'));
  return Math.max(base, sigmaFloorBpsFor(asset, isStock, floors, sourceId) / 10000);
}

/** Massive shift guard: true only when live combined odds
 * moved more than the config threshold from the odds shown
 * at confirm. Small moves place at live odds. */
export function massiveOddsShift(shownOdds: number, liveOdds: number, thresholdBps: number = DEFAULT_MASSIVE_SHIFT_BPS): boolean {
  if (!(shownOdds > 0) || !(liveOdds > 0)) return false;
  return Math.abs(liveOdds / shownOdds - 1) * 10000 > thresholdBps;
}
export const HOUSE_OVERROUND = 1.05;
// Soft skew, 11 Dec 2026: the old weight 0.35 at 50 USDC
// scale collapsed a copied 7-pick slip from 51.862x locked
// to 2.24x live, one slip shifted every leg about 27
// probability points. Max shift is now 6 points by default,
// half at 200 USDC liability. Defaults only: live values
// come from the config account, passed in by the caller,
// same params the program reads. Solvency rests on the
// 70 percent book cap and the aggregate cap, skew is a
// gentle nudge. Same formula as liability_skew_shift in
// program/src/oracle.rs.
export const HOUSE_SKEW_WEIGHT = 0.06;
export const HOUSE_SKEW_SCALE_USDC = 200;
// Aggregate exposure cap, fix 3, 5 Dec 2026, raised to 1500
// USDC on 8 Dec 2026: total capped payout owed on one side
// of one asset, summed across all four open markets of that
// asset, at most 1500 USDC, read from the config account.
// 1500 is about 25 percent of the payout pool, 6006 USDC at
// 8 Dec 2026, so the worst case, all three assets paying the
// cap on the winning side at once, is 4500 USDC. The old 150
// USDC cap was about 11 percent of the 1357.84 USDC Gerda pool
// at 22:05 WAT 5 Dec 2026. Same number as
// DEFAULT_AGGREGATE_MAX_LIABILITY_BASE in program/src/state.rs,
// so the preview and the locked odds agree on when it binds.
// AGGREGATE_MAX_LIABILITY_USDC is the default, used until the
// config account is read: the live cap is the config value.
export const AGGREGATE_MAX_LIABILITY_USDC = 1500;

/** True when a side is 95 percent full or more of the
 * aggregate cap, so it goes stale and unpickable in the UI.
 * The cap is passed in, from the config account when it has
 * been read, otherwise the default above. 95 percent of 1500
 * is 1425, computed here, never hardcoded as a number. A side
 * at 95 percent is not blocked on chain yet, the program hard
 * cap is still 100 percent, this only stops a bettor picking
 * a side that is nearly full. */
export function aggregateSideStale(
  aggregateSideLiabilityUsdc: number,
  aggregateCapUsdc: number = AGGREGATE_MAX_LIABILITY_USDC,
): boolean {
  if (!aggregateCapUsdc || aggregateCapUsdc <= 0) return false;
  return aggregateSideLiabilityUsdc >= (aggregateCapUsdc * 95) / 100;
}

/** Aggregate liability for one asset, in USDC: the capped
 * payouts owed on each side, summed across the open markets
 * of that asset. Only markets still open and before close
 * count, a resolved market pays from its own recorded
 * outcome and a stuck past close market refunds on cancel,
 * neither is new exposure. Same rule as the program,
 * sibling_liabilities in program/src/instructions.rs. */
export function aggregateLiabilities(
  markets: { yesLiabilityUsdc: number; noLiabilityUsdc: number; status: number; closeTs: number }[],
  nowSecs: number,
): { yes: number; no: number } {
  let yes = 0;
  let no = 0;
  for (const m of markets) {
    if (m.status !== 0 || m.closeTs <= nowSecs) continue;
    yes += m.yesLiabilityUsdc;
    no += m.noLiabilityUsdc;
  }
  return { yes, no };
}

/** True when a new capped payout on this side would push the
 * aggregate past the cap passed in, from the config account
 * when it has been read, otherwise the default above.
 * Exactly at the cap is allowed, past it is refused, same
 * rule as aggregate_cap_exceeded in program/src/oracle.rs. */
export function aggregateCapBlocks(
  aggregateSideLiabilityUsdc: number,
  newCappedPayoutUsdc: number,
  aggregateCapUsdc: number = AGGREGATE_MAX_LIABILITY_USDC,
): boolean {
  return aggregateSideLiabilityUsdc + newCappedPayoutUsdc > aggregateCapUsdc;
}
// Sentiment shift weight, section 2.6 of HOUSE_ODDS_DESIGN.md.
// Fear and Greed now minus Fear and Greed at market open, in
// points, -100 to +100. A 0.10 weight means a 10 point sentiment
// move shifts p_yes by 0.01. Tuning knob, start small: sentiment
// is market wide, not SOL specific, so it must never dominate the
// price based probability. Note, 6 Dec 2026: no caller passes a
// sentiment delta any more, the preview stopped shifting with it,
// because the program takes no sentiment input.
export const HOUSE_SENTIMENT_WEIGHT = 0.10;
export const HOUSE_MIN_ODDS = 1.01;
export const HOUSE_MAX_ODDS = 50.0;
export const HOUSE_TAU_FLOOR_SECS = 30;
// Cash out: the house buys the bet back at a 5 percent discount.
export const HOUSE_CASHOUT_MULTIPLIER = 0.95;

export interface HouseOddsInput {
  livePriceUsd: number;
  thresholdUsd: number;
  timeLeftSecs: number;
  // Capped payout owed if Yes wins, in USDC, from the market
  // account (yesLiability, offset 317). Capped payout owed if
  // No wins (noLiability, offset 325). These price the odds, not
  // the stakes: a 20 USDC bet at 50x owes 1000 USDC, a 20 USDC bet
  // at 1.01x owes 5.05. Omit both only for a market with no
  // liability recorded, which prices as an empty book.
  yesLiabilityUsdc?: number;
  noLiabilityUsdc?: number;
  // Aggregate liabilities for the asset, fix 3, 5 Dec 2026:
  // the capped payouts owed on each side, summed across all
  // four open markets of that asset. When given, the inventory
  // skew reads the aggregate book, not just this market's two
  // numbers, so a pile on across durations shortens the odds
  // on every duration of that asset. Same formula and config skew params, only inputs aggregate.
  // Omit both only when the market has no series siblings,
  // in which case the aggregate is this market's own book.
  aggYesLiabilityUsdc?: number;
  aggNoLiabilityUsdc?: number;
  // Soft skew params from the config account. Omit only
  // before the config read lands, defaults match program.
  skewMaxBps?: number;
  skewScaleUsdc?: number;
  // Optional sentiment shift, Fear and Greed now minus Fear and
  // Greed at market open, in points, -100 to +100. Default 0, no
  // shift, so existing callers and vectors are unchanged.
  sentimentDelta?: number;
  // Volatility per hour for this asset, SOL 0.030, ETH 0.010,
  // BTC 0.008. Defaults to SOL. The program picks sigma from
  // the market
  // feed id, so this must match it, or the preview and the
  // locked odds will disagree.
  sigmaUsd?: number;
}

export interface HouseOdds {
  yesProb: number;
  noProb: number;
  yesOdds: number;
  noOdds: number;
  overround: number;
}

// Standard normal CDF, Abramowitz and Stegun 7.1.26, error under 1.5e-7.
// No dependency, and the Rust version in v2 must match these vectors.
export function normCdf(z: number): number {
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t -
      0.284496736) *
      t +
      0.254829592) *
      t *
      Math.exp(-x * x));
  return 0.5 * (1 + sign * erf);
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

/** Inventory skew shift, in probability points, from the capped
 * payouts owed on each side of one market. Same formula as
 * liability_skew_shift in program/src/oracle.rs. */
export function liabilitySkewShift(
  yesLiabilityUsdc: number,
  noLiabilityUsdc: number,
  skewMaxBps: number = HOUSE_SKEW_WEIGHT * 10000,
  skewScaleUsdc: number = HOUSE_SKEW_SCALE_USDC,
): number {
  const total = yesLiabilityUsdc + noLiabilityUsdc;
  if (total <= 0 || skewMaxBps <= 0) return 0;
  const netShare = (yesLiabilityUsdc - noLiabilityUsdc) / total;
  const scale = total / (total + skewScaleUsdc);
  return (skewMaxBps / 10000) * netShare * scale;
}

export function houseOdds(input: HouseOddsInput): HouseOdds {
  const tau = Math.max(input.timeLeftSecs, HOUSE_TAU_FLOOR_SECS);
  const sigmaUsd = input.sigmaUsd ?? HOUSE_SIGMA_HOURLY;
  const sigma = sigmaUsd * Math.sqrt(tau / 3600);
  const z = Math.log(input.livePriceUsd / input.thresholdUsd) / sigma;
  let yesProb = normCdf(z);
  // Inventory skew, fix 2, 5 Dec 2026, read from the aggregate
  // book, fix 3: the side the house owes most on across all
  // four open markets of the asset shortens, the other side
  // lengthens, so later money is pulled the other way. Replaces
  // the old 0.05 stake flow term, which is gone, stakes no
  // longer price odds at all. When aggregate liabilities are
  // given they are the skew inputs, otherwise this market's
  // own liabilities are, which is the same thing when the
  // market has no series siblings.
  yesProb = clamp(
    yesProb +
      liabilitySkewShift(
        input.aggYesLiabilityUsdc ?? input.yesLiabilityUsdc ?? 0,
        input.aggNoLiabilityUsdc ?? input.noLiabilityUsdc ?? 0,
        input.skewMaxBps,
        input.skewScaleUsdc,
      ),
    0.01,
    0.99,
  );
  // Sentiment shift, section 2.6. Rising sentiment (greed rising,
  // delta positive) lifts p_yes, so Yes odds shorten and No odds
  // lengthen. Falling sentiment (fear deepening, delta negative)
  // does the opposite: Yes odds lengthen, No odds shorten. Applied
  // after money flow, before the overround, clamped the same way.
  const sentimentDelta = input.sentimentDelta ?? 0;
  if (sentimentDelta !== 0) {
    yesProb = clamp(
      yesProb + HOUSE_SENTIMENT_WEIGHT * (sentimentDelta / 100),
      0.01,
      0.99,
    );
  }
  const noProb = 1 - yesProb;
  const yesOdds = clamp(
    1 / yesProb / HOUSE_OVERROUND,
    HOUSE_MIN_ODDS,
    HOUSE_MAX_ODDS,
  );
  const noOdds = clamp(
    1 / noProb / HOUSE_OVERROUND,
    HOUSE_MIN_ODDS,
    HOUSE_MAX_ODDS,
  );
  return {
    yesProb,
    noProb,
    yesOdds,
    noOdds,
    overround: 1 / yesOdds + 1 / noOdds,
  };
}

export function formatOdds(odds: number): string {
  return `${odds.toFixed(2)}x`;
}

/** Implied probability of an odds figure, as a whole percent
 * string, for example 65% next to 1.46x. The odds already carry
 * the 5 percent overround, so the probability is 1 / (odds x 1.05),
 * clamped to the same 1 to 99 percent range the odds use. For the
 * live preview the exact houseOdds yesProb and noProb are shown
 * instead, this inverse is only for a locked odds figure, where
 * the probability that produced it is no longer on screen. */
export function impliedProbForOdds(odds: number): number {
  if (!odds || odds <= 0) return 0;
  return Math.min(0.99, Math.max(0.01, 1 / (odds * HOUSE_OVERROUND)));
}

export function formatImpliedPct(prob: number): string {
  return `${Math.round(prob * 100)}%`;
}

// Final payout for a single house bet: stake x odds, capped at
// 1000 USDC, the only safety, no matter the stake and the odds.
// 1 USDC at 50x pays 50, 5 USDC at 50x would pay 250 so it pays
// 1000 capped. Same cap as a multi bet slip, see lib/multi.ts.
export const HOUSE_MAX_PAYOUT_USDC = 1000;

export function cappedPayoutFor(stakeUsdc: number, odds: number): number {
  if (stakeUsdc <= 0 || odds <= 0) return 0;
  return Math.min(stakeUsdc * odds, HOUSE_MAX_PAYOUT_USDC);
}

export function isPayoutCapped(stakeUsdc: number, odds: number): boolean {
  return stakeUsdc * odds > HOUSE_MAX_PAYOUT_USDC;
}

// Cash out value, SportyBet style: the house buys the bet back at
// the current odds, with a 5 percent discount. Capped at the full
// locked payout (stake x locked odds), and at the 1000 USDC payout
// cap, floored at 0. currentOdds is the live odds for the
// position's side right now, from houseOdds() with the bettor's
// own capped payout excluded from its side liability, see App.tsx.
// Cash out v2, 5 Dec 2026: with the own liability excluded, locked
// equals current when nothing moved, so immediate cash out is
// 0.95 x stake, never more than the stake.
// Cash out v3, 5 Dec 2026: a single bet has no won legs, so its
// cash out is capped at 0.95 x stake, always. A single can never
// profit from a cash out, the win comes from the claim at
// resolve. Live proof: a 1 USDC multi paid 1.644018 USDC with
// no leg won, a stress test multi paid 1.593953 USDC on 1 USDC
// with no leg won. Under v3 both pay at most 0.95 USDC.
export function cashOutFor(
  stakeUsdc: number,
  lockedOdds: number,
  currentOdds: number,
): number {
  if (stakeUsdc <= 0 || lockedOdds <= 0 || currentOdds <= 0) return 0;
  const gross = Math.min(stakeUsdc * lockedOdds, HOUSE_MAX_PAYOUT_USDC);
  const value =
    ((stakeUsdc * lockedOdds) / currentOdds) * HOUSE_CASHOUT_MULTIPLIER;
  return Math.max(0, Math.min(gross, value, stakeUsdc * HOUSE_CASHOUT_MULTIPLIER));
}

/** Exact cash out preview, 12 Dec 2026. The preview priced
 * from the live CoinGecko price in float odds while the
 * program prices from the keeper posted on-chain price in
 * milli odds with integer truncation, so Superfly's slip
 * previewed about 14.40 USDC and simulated 10.67 USDC.
 * These helpers mirror program/src/oracle.rs exactly:
 * leg odds rounded to milli, combined raw milli product
 * with integer division, payout in base units truncated
 * the same way. Callers must feed the posted price, the
 * same price account the program reads, never a live
 * display price. */
export function oddsMilli(odds: number): number {
  return Math.round(odds * 1000);
}

export function combinedOddsRawMilli(legOddsMilli: number[]): bigint {
  if (legOddsMilli.length === 0) return 0n;
  let prod = 1n;
  for (const o of legOddsMilli) prod *= BigInt(o);
  return prod / 1000n ** BigInt(legOddsMilli.length - 1);
}

/** Mirror of multi_capped_payout in oracle.rs. */
export function multiCappedPayoutBase(stakeBase: bigint, legOddsMilli: number[], maxPayoutBase: bigint): bigint {
  if (legOddsMilli.length === 0 || stakeBase === 0n) return 0n;
  let prod = stakeBase;
  for (const o of legOddsMilli) prod *= BigInt(o);
  const raw = prod / 1000n ** BigInt(legOddsMilli.length);
  return raw < maxPayoutBase ? raw : maxPayoutBase;
}

/** Mirror of multi_cashout_payout in oracle.rs, base units. */
export function multiCashOutPayoutBase(
  stakeBase: bigint,
  lockedLegOddsMilli: number[],
  currentLegOddsMilli: number[],
  cappedPayoutBase: bigint,
  wonLegOddsMilli: number[],
): bigint {
  const lockedCombined = combinedOddsRawMilli(lockedLegOddsMilli);
  const currentCombined = combinedOddsRawMilli(currentLegOddsMilli);
  if (lockedCombined === 0n || currentCombined === 0n) return 0n;
  const wonCombined = wonLegOddsMilli.length === 0 ? 1000n : combinedOddsRawMilli(wonLegOddsMilli);
  const wonCap = ((stakeBase * wonCombined) / 1000n * 9500n) / 10000n;
  const value = (stakeBase * lockedCombined * 9500n) / currentCombined / 10000n;
  const cap = cappedPayoutBase < wonCap ? cappedPayoutBase : wonCap;
  return value < cap ? value : cap;
}

/** Mirror of cashout_payout in oracle.rs for a single bet,
 * base units. Note the truncation order differs from the
 * multi helper, exactly as on chain. */
export function singleCashOutPayoutBase(
  stakeBase: bigint,
  lockedOddsMilli: number,
  currentOddsMilli: number,
  maxPayoutBase: bigint,
): bigint {
  if (lockedOddsMilli === 0 || currentOddsMilli === 0) return 0n;
  const rawFull = (stakeBase * BigInt(lockedOddsMilli)) / 1000n;
  const full = rawFull < maxPayoutBase ? rawFull : maxPayoutBase;
  const wonCap = ((stakeBase * 1000n) / 1000n * 9500n) / 10000n;
  const value = (((stakeBase * BigInt(lockedOddsMilli)) / BigInt(currentOddsMilli)) * 9500n) / 10000n;
  const cap = full < wonCap ? full : wonCap;
  return value < cap ? value : cap;
}
