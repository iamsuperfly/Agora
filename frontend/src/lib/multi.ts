// Agora multi bets (accumulators), step 5.
// Pure functions, no dependencies, same maths as the program
// (program/src/oracle.rs): leg odds multiply, payout is capped
// at 1000 USDC per slip, all legs must win, cash out is the
// combined odds with the same 5 percent discount as a single
// cash out. Do not use this file to settle anything: the program
// locks the odds on chain at placement and pays from the pool.

export const MULTI_MIN_LEGS = 2;
export const MULTI_MAX_LEGS = 12;
export const MULTI_MIN_STAKE_USDC = 1;
export const MULTI_MAX_STAKE_USDC = 50;
export const MULTI_MAX_PAYOUT_USDC = 1000;
export const MULTI_CASHOUT_MULTIPLIER = 0.95;

// Multi bet status, same numbering as the program.
export const MULTI_STATUS_OPEN = 0;
export const MULTI_STATUS_LOST = 1;
export const MULTI_STATUS_CLAIMED = 2;
export const MULTI_STATUS_CASHED_OUT = 3;
export const MULTI_STATUS_REFUNDED = 4;

// Leg result, same numbering as the program.
export const MULTI_LEG_PENDING = 0;
export const MULTI_LEG_WON = 1;
export const MULTI_LEG_LOST = 2;
export const MULTI_LEG_VOID = 3;

export interface SlipLeg {
  marketAddress: string;
  marketId: number;
  series: string;
  side: number;
  // Asset of this pick, 'SOL', 'ETH' or 'BTC'. The price account and
  // the odds sigma follow it, so a slip can mix SOL, ETH and BTC
  // legs. Defaults to SOL when not given, the old behaviour.
  asset?: string;
  // Odds shown when the pick was added, from the live house odds
  // preview. The program locks the real odds on chain at placement.
  odds: number;
  thresholdUsd: number;
  closeTs: number;
  question: string;
}

// Combined odds: leg odds multiply, they do not add.
// 1.19 x 1.44 x 2.81 = 4.82x.
export function combinedOdds(legOdds: number[]): number {
  if (legOdds.length === 0) return 0;
  return legOdds.reduce((acc, o) => acc * o, 1);
}

// Final payout for a slip: stake x combined odds, capped at
// 1000 USDC. The cap is per slip, it is not the pool target.
export function cappedPayoutUsdc(stakeUsdc: number, legOdds: number[]): number {
  if (stakeUsdc <= 0 || legOdds.length === 0) return 0;
  return Math.min(stakeUsdc * combinedOdds(legOdds), MULTI_MAX_PAYOUT_USDC);
}

// Effective odds are the final payout divided by the stake.
// When the cap binds, the effective odds fall below the
// combined odds, and the slip must say so.
export function effectiveOdds(stakeUsdc: number, legOdds: number[]): number {
  if (stakeUsdc <= 0) return 0;
  return cappedPayoutUsdc(stakeUsdc, legOdds) / stakeUsdc;
}

export function isCapped(stakeUsdc: number, legOdds: number[]): boolean {
  return stakeUsdc * combinedOdds(legOdds) > MULTI_MAX_PAYOUT_USDC;
}

// The stake at which the cap starts to bind, so the slip can
// suggest a sensible maximum stake for the current picks.
export function maxStakeForCap(legOdds: number[]): number {
  const combined = combinedOdds(legOdds);
  if (combined <= 0) return MULTI_MAX_STAKE_USDC;
  return Math.min(MULTI_MAX_PAYOUT_USDC / combined, MULTI_MAX_STAKE_USDC);
}

// Multi cash out: the house buys the whole slip back, at the
// current combined odds, with a 5 percent cut.
// cashout = stake x locked_combined / current_combined x 0.95,
// capped at the capped payout, floor 0.
// Cash out v2, 5 Dec 2026: a slip can be cashed out after some
// legs have won. A won leg counts 1.00x in current_combined, its
// locked odds stay in locked_combined. A void leg counts 1.00x
// in both, it is removed from the payout maths, exactly as on
// claim. The caller builds those products, see App.tsx, and the
// program prices them the same way in cash_out_multi.
// Cash out v3, 5 Dec 2026: wonCombined is the product of the
// locked odds of the legs that already won, 1 when none have
// won. The cash out is also capped at 0.95 x stake x the won
// legs, so with no leg won it pays at most 0.95 x stake, and
// the open legs cannot lift it past the won legs until they
// win too.
export function multiCashOutFor(
  stakeUsdc: number,
  lockedCombined: number,
  currentCombined: number,
  cappedPayout: number,
  wonCombined: number = 1,
): number {
  if (stakeUsdc <= 0 || lockedCombined <= 0 || currentCombined <= 0) return 0;
  const value = ((stakeUsdc * lockedCombined) / currentCombined) * MULTI_CASHOUT_MULTIPLIER;
  return Math.max(0, Math.min(cappedPayout, value, stakeUsdc * MULTI_CASHOUT_MULTIPLIER * wonCombined));
}

export type LegResult = 'pending' | 'won' | 'lost' | 'void';

// Leg result from its market: market status 0 open, 1 resolved,
// 2 cancelled. A cancelled market voids the leg.
export function legResult(
  marketStatus: number,
  winningSide: number | null,
  side: number,
): LegResult {
  if (marketStatus === 2) return 'void';
  if (marketStatus !== 1 || winningSide === null) return 'pending';
  return winningSide === side ? 'won' : 'lost';
}

export interface MultiProgress {
  won: number;
  lost: number;
  pending: number;
  voided: number;
  total: number;
  anyLost: boolean;
  allWon: boolean;
  allSettled: boolean;
}

// Progress of a slip from its leg results. All legs must win:
// one loss ends the slip, even if other legs are still running.
export function multiProgress(results: LegResult[]): MultiProgress {
  const won = results.filter((r) => r === 'won').length;
  const lost = results.filter((r) => r === 'lost').length;
  const pending = results.filter((r) => r === 'pending').length;
  const voided = results.filter((r) => r === 'void').length;
  return {
    won,
    lost,
    pending,
    voided,
    total: results.length,
    anyLost: lost > 0,
    allWon: pending === 0 && lost === 0 && won > 0,
    allSettled: pending === 0,
  };
}

// Plain progress line for My bets, for example
// "2 of 3 picks in, 1 still running."
export function progressText(progress: MultiProgress): string {
  if (progress.anyLost) return 'This pick lost, so this slip has ended.';
  if (progress.allWon) return 'All picks won.';
  const settled = progress.won + progress.voided;
  if (progress.pending === 0) return `${settled} of ${progress.total} picks in.`;
  return `${settled} of ${progress.total} picks in, ${progress.pending} still running.`;
}
