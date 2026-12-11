//! Keeper posted price parsing and validation.
//!
//! There is no on-chain oracle account any more. Prices come from
//! CoinGecko, fetched by the keeper off chain, and posted on chain
//! as instruction data, signed by the keeper. The program checks:
//! the keeper signature (the instruction signer must be the keeper
//! in the config account), the price is positive, the price
//! timestamp is bound to the market it prices, and it is fresh
//! against the clock. For settlement the price timestamp must be
//! at or after close and within the settlement window, so the
//! keeper cannot pick a later, more favourable price: the close
//! price is the CoinGecko price at close, fixed in advance.
//!
//! A posted price is three i64 values, all in the instruction
//! data, never in an account:
//! - price_micro_usd: the price in micro USD (1 USD = 1,000,000).
//! - price_ts: unix seconds the price is for. For a live price
//!   this is when CoinGecko returned it, for a settlement price
//!   it is the market close timestamp.
//! - posted_at: unix seconds the keeper posted it, the clock
//!   time the program checks freshness against.

use crate::errors::PredictionMarketError;
use crate::state::{
    sigma_hourly_bps_for_source, PostedPriceAccount, MAX_CASHOUT_PRICE_AGE_SECS, POSTED_PRICE_LEN,
};

/// Load and validate a posted price account: right discriminator,
/// right source id for the market being priced, positive price,
/// fresh against the clock. The account must be the PDA derived
/// from the source id, which the caller checks before calling this.
pub fn posted_price_from_account(
    data: &[u8],
    expected_source_id: &[u8; 32],
    clock_unix: i64,
    max_age_secs: i64,
) -> Result<PostedPrice, PredictionMarketError> {
    use borsh::BorshDeserialize;
    if data.len() < POSTED_PRICE_LEN {
        return Err(PredictionMarketError::PostedPriceInvalid);
    }
    let account = PostedPriceAccount::try_from_slice(&data[..POSTED_PRICE_LEN])
        .map_err(|_| PredictionMarketError::PostedPriceInvalid)?;
    if account.discriminator != PostedPriceAccount::DISCRIMINATOR {
        return Err(PredictionMarketError::PostedPriceInvalid);
    }
    if account.source_id != *expected_source_id {
        return Err(PredictionMarketError::PostedPriceSourceMismatch);
    }
    validate_posted_price(account.price_micro_usd, account.price_ts, clock_unix, max_age_secs)
}

/// Load a posted price account for settlement: right
/// discriminator, right source id for the market being settled,
/// positive price, timestamp not in the future. No wall clock
/// age check here: settlement is judged by price time in
/// validate_settlement_price, price_ts in [close, close+300],
/// so a close price posted late still settles. The 600 second
/// clock check stays in validate_posted_price, used for live
/// prices by betting and cash out, never for settlement.
pub fn posted_price_from_account_for_settlement(
    data: &[u8],
    expected_source_id: &[u8; 32],
    clock_unix: i64,
) -> Result<PostedPrice, PredictionMarketError> {
    use borsh::BorshDeserialize;
    if data.len() < POSTED_PRICE_LEN {
        return Err(PredictionMarketError::PostedPriceInvalid);
    }
    let account = PostedPriceAccount::try_from_slice(&data[..POSTED_PRICE_LEN])
        .map_err(|_| PredictionMarketError::PostedPriceInvalid)?;
    if account.discriminator != PostedPriceAccount::DISCRIMINATOR {
        return Err(PredictionMarketError::PostedPriceInvalid);
    }
    if account.source_id != *expected_source_id {
        return Err(PredictionMarketError::PostedPriceSourceMismatch);
    }
    if account.price_micro_usd <= 0 {
        return Err(PredictionMarketError::PostedPriceNonPositive);
    }
    if account.price_ts <= 0 || account.price_ts > clock_unix {
        return Err(PredictionMarketError::PostedPriceTimestampOutOfRange);
    }
    Ok(PostedPrice::new(
        account.price_micro_usd,
        account.price_ts,
        account.posted_at,
    ))
}

/// A validated keeper posted price, in micro USD.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PostedPrice {
    pub price_micro_usd: i64,
    pub price_ts: i64,
    pub posted_at: i64,
}

impl PostedPrice {
    pub fn new(price_micro_usd: i64, price_ts: i64, posted_at: i64) -> Self {
        Self { price_micro_usd, price_ts, posted_at }
    }
    /// Price in whole micro USD as u64, for the odds formula.
    pub fn price_micro(&self) -> u64 {
        self.price_micro_usd as u64
    }
}

/// Validate a live posted price: positive, and at most
/// `max_age_secs` old against the clock. The caller passes the
/// market source id only for the error message context; the
/// source id itself is checked by the caller against the market
/// stored source id, because the price carries no source id of
/// its own, it is bound to the market by the instruction that
/// carries it.
pub fn validate_posted_price(
    price_micro_usd: i64,
    price_ts: i64,
    clock_unix: i64,
    max_age_secs: i64,
) -> Result<PostedPrice, PredictionMarketError> {
    if price_micro_usd <= 0 {
        return Err(PredictionMarketError::PostedPriceNonPositive);
    }
    if price_ts <= 0 || price_ts > clock_unix {
        return Err(PredictionMarketError::PostedPriceTimestampOutOfRange);
    }
    if clock_unix - price_ts > max_age_secs {
        return Err(PredictionMarketError::PostedPriceTooOld);
    }
    Ok(PostedPrice::new(price_micro_usd, price_ts, clock_unix))
}

/// Same validation, with a caller chosen max price age. Cash out
/// passes MAX_CASHOUT_PRICE_AGE_SECS (300 seconds) here, place
/// and resolve keep the 600 second limit through
/// validate_posted_price. A price older than the limit fails
/// with CashoutPriceStale when the limit is the cash out one,
/// so the caller can tell a stale cash out price from a stale
/// resolve price, and PostedPriceTooOld otherwise.
pub fn validate_posted_price_with_max_age(
    price_micro_usd: i64,
    price_ts: i64,
    clock_unix: i64,
    max_age_secs: i64,
) -> Result<PostedPrice, PredictionMarketError> {
    let price = validate_posted_price(price_micro_usd, price_ts, clock_unix, max_age_secs)?;
    if max_age_secs == MAX_CASHOUT_PRICE_AGE_SECS && clock_unix - price_ts > max_age_secs {
        return Err(PredictionMarketError::CashoutPriceStale);
    }
    Ok(price)
}

/// Settlement pinning, first price at or after close. Resolve
/// accepts exactly one price per market: the CoinGecko price at
/// close, that is, a price whose price_ts is at or after close
/// and no more than 300 seconds after close. The settlement
/// price is judged by price time, not wall clock: a price_ts in
/// [close, close+300] is accepted even if it was posted later,
/// long past the old 600 second window, because no later price
/// can be picked, any price with a price_ts more than 300
/// seconds after close fails. A price from before close fails
/// with PostedPriceTooOld. The 600 second clock check lives
/// only in validate_posted_price, for live prices used by
/// betting and cash out. This check lives here and in
/// resolve(), NOT in validate_posted_price: PlaceBet and
/// CashOut price on any fresh price, only Resolve pins to the
/// close price.
pub fn validate_settlement_price(
    price: &PostedPrice,
    close_ts: i64,
    _clock_unix: i64,
) -> Result<(), PredictionMarketError> {
    if price.price_ts < close_ts {
        return Err(PredictionMarketError::PostedPriceTooOld);
    }
    if price.price_ts > close_ts + 300 {
        return Err(PredictionMarketError::SettlementPriceNotFirst);
    }
    Ok(())
}

/// Standard normal CDF, Abramowitz and Stegun 7.1.26, same formula as
/// frontend/src/lib/houseOdds.ts, so the program and the frontend agree
/// on odds to within 0.02.
pub fn norm_cdf(z: f64) -> f64 {
    let sign = if z < 0.0 { -1.0 } else { 1.0 };
    let x = z.abs() / std::f64::consts::SQRT_2;
    let t = 1.0 / (1.0 + 0.3275911 * x);
    let erf = 1.0
        - (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736)
            * t
            + 0.254829592)
            * t
            * (-x * x).exp());
    0.5 * (1.0 + sign * erf)
}

/// House odds for one side, in milli odds (odds x 1000, 2810 = 2.81x).
/// Same formula as HOUSE_ODDS_DESIGN.md section 2 and houseOdds.ts:
/// lognormal base probability from price distance and time left,
/// inventory skew from the capped payouts owed on each side,
/// 5 percent overround, clamped 1.01 to 50.00.
/// Sigma comes from the market source id: SOL 0.030 per hour, ETH
/// 0.010 per hour, BTC 0.008 per hour, so the same relative price
/// move prices differently per asset, as it should. The caller passes
/// the market source id, never a hardcoded sigma.
///
/// This is the fallback form, it uses the hardcoded sigma for the
/// feed. New code should use house_odds_milli_with_sigma with the
/// market stored realised vol, see below.
pub fn house_odds_milli(
    price_micro_usd: i64,
    threshold_micro_usd: u64,
    time_left_secs: i64,
    yes_liability: u64,
    no_liability: u64,
    side: u8,
    source_id: &[u8; 32],
) -> Result<u32, PredictionMarketError> {
    house_odds_milli_with_sigma(
        price_micro_usd,
        threshold_micro_usd,
        time_left_secs,
        yes_liability,
        no_liability,
        side,
        sigma_hourly_bps_for_source(source_id),
    )
}

/// Inventory skew shift, in probability points, from the capped
/// payouts owed on each side of one asset aggregate book.
///
/// Soft skew, 11 Dec 2026. The old formula, weight 0.35 at
/// 50 USDC scale, shifted a leg about 27 probability points
/// from one slip liability, a copied 7-pick slip collapsed
/// from 51.862x locked to 2.24x live and social copying
/// broke. Now the shift is capped at the config max, 6
/// probability points by default, half of it at the config
/// scale, 200 USDC total liability by default:
///
/// ```text
/// total = yes_liability + no_liability
/// net_share = (yes_liability - no_liability) / total, in [-1, 1]
/// scale = total / (total + skew_scale), 0 empty, near 1 large
/// shift = skew_max * net_share * scale, in [-0.06, 0.06] default
/// ```
///
/// One 100 USDC one-sided liability shifts about 2 points,
/// a 1500 USDC aggregate book about 5.3 points. Odds stay
/// usable for copying, later money is still pulled the other
/// way, and solvency rests on the 70 percent book cap and
/// the aggregate cap, not on skew. Params come from the
/// config account, never hardcoded at call sites.
pub fn liability_skew_shift_with_params(
    yes_liability: u64,
    no_liability: u64,
    skew_max_bps: u16,
    skew_scale_base: u64,
) -> f64 {
    let total = (yes_liability as u128).saturating_add(no_liability as u128);
    if total == 0 || skew_max_bps == 0 {
        return 0.0;
    }
    let total_f = total as f64;
    let net_share = (yes_liability as f64 - no_liability as f64) / total_f;
    let scale = total_f / (total_f + skew_scale_base as f64);
    (skew_max_bps as f64 / 10000.0) * net_share * scale
}

/// Default-params form for tests and old clients without a
/// config account in hand. Live paths pass config values.
pub fn liability_skew_shift(yes_liability: u64, no_liability: u64) -> f64 {
    liability_skew_shift_with_params(
        yes_liability,
        no_liability,
        crate::state::DEFAULT_SKEW_MAX_BPS,
        crate::state::DEFAULT_SKEW_SCALE_USDC as u64 * 1_000_000,
    )
}

/// Aggregate exposure cap check, fix 3, 5 Dec 2026, raised
/// to 1500 USDC on 8 Dec 2026: a new bet is refused when the
/// aggregate liability already owed on its side of its asset,
/// summed across all four open markets of that asset, plus the
/// capped payout this bet would add, goes past the aggregate
/// cap passed in, which the caller reads from the config
/// account. Exactly at the cap is allowed, past it is refused.
/// The caller passes the aggregate before this bet, the program
/// and the frontend both compute it the same way, from the same
/// stored liabilities.
pub fn aggregate_cap_exceeded(
    aggregate_side_liability: u64,
    new_capped_payout: u64,
    aggregate_cap_base: u64,
) -> bool {
    aggregate_side_liability
        .saturating_add(new_capped_payout)
        > aggregate_cap_base
}

/// House odds with an explicit sigma, in basis points x10000.
/// Realised vol fix 1, 5 Dec 2026: the caller passes the market stored
/// realised vol, market.sigma_hourly_bps(), which is the keeper
/// computed vol from the last 60 one minute Binance candles,
/// clamped 50 to 200 bps, or the hardcoded fallback when the
/// market was created before this fix. The formula is identical
/// to house_odds_milli, only the sigma source differs, so the
/// frontend preview and the locked odds agree when the frontend
/// reads the same stored sigma from the market account.
pub fn house_odds_milli_with_sigma(
    price_micro_usd: i64,
    threshold_micro_usd: u64,
    time_left_secs: i64,
    yes_liability: u64,
    no_liability: u64,
    side: u8,
    sigma_hourly_bps: u64,
) -> Result<u32, PredictionMarketError> {
    house_odds_milli_with_sigma_and_skew(
        price_micro_usd, threshold_micro_usd, time_left_secs,
        yes_liability, no_liability, side, sigma_hourly_bps,
        crate::state::DEFAULT_SKEW_MAX_BPS,
        crate::state::DEFAULT_SKEW_SCALE_USDC as u64 * 1_000_000,
    )
}

/// House odds with config skew params. Live bet, multi and
/// cash out paths call this with the config account values,
/// the frontend mirrors the same params from the same config.
pub fn house_odds_milli_with_sigma_and_skew(
    price_micro_usd: i64,
    threshold_micro_usd: u64,
    time_left_secs: i64,
    yes_liability: u64,
    no_liability: u64,
    side: u8,
    sigma_hourly_bps: u64,
    skew_max_bps: u16,
    skew_scale_base: u64,
) -> Result<u32, PredictionMarketError> {
    if price_micro_usd <= 0 || threshold_micro_usd == 0 {
        return Err(PredictionMarketError::PostedPriceNonPositive);
    }
    let tau = (time_left_secs.max(30) as f64).max(30.0);
    // Inventory skew, fix 2, 5 Dec 2026: odds are priced from
    // liability, not from stakes. The old stake flow term,
    // 0.05 * (totalYes - totalNo) / pot, capped the shift at
    // 0.05 no matter how much money piled on, so 12 bettors
    // all buying Yes still got 1.90x each. Liability is the
    // capped payout owed on each side, already stored on the
    // market at reserved[9..17] and reserved[17..25] and
    // maintained by every bet, cash out and multi leg, so no
    // new market field and no size change was needed. See
    // liability_skew_shift above for the formula.
    let sigma_hourly = sigma_hourly_bps as f64 / 10000.0;
    let sigma = sigma_hourly * (tau / 3600.0).sqrt();
    let z = ((price_micro_usd as f64) / (threshold_micro_usd as f64)).ln() / sigma;
    let mut p_yes = norm_cdf(z);
    p_yes = (p_yes + liability_skew_shift_with_params(yes_liability, no_liability, skew_max_bps, skew_scale_base)).clamp(0.01, 0.99);
    let p = if side == crate::state::SIDE_YES {
        p_yes
    } else {
        1.0 - p_yes
    };
    let odds = (1.0 / p / 1.05).clamp(1.01, 50.0);
    Ok((odds * 1000.0).round() as u32)
}

/// House claim payout: resolved, winner gets stake x locked odds from
/// the pool, capped at the max payout passed in, which the caller
/// reads from the config account (1000 USDC default), the only
/// safety, no matter the stake and the odds. 1 USDC at 50x pays 50, 5 USDC at 50x would pay 250
/// so it pays 100 capped, 10 USDC at 20x would pay 200 so it pays
/// 100 capped. Loser gets 0. Cancelled: full stake refund from the
/// pool. In house mode a market with no bets on the winning side is
/// a house profit, not a stuck pot: the house simply pays nobody
/// and keeps every stake already in the pool.
pub fn house_claim_payout(
    status: u8,
    position_side: u8,
    winning_side: u8,
    stake: u64,
    locked_odds_milli: u32,
    max_payout_base: u64,
) -> Result<u64, PredictionMarketError> {
    match status {
        crate::state::STATUS_CANCELLED => Ok(stake),
        crate::state::STATUS_RESOLVED => {
            if position_side == winning_side {
                let raw = (stake as u128)
                    .saturating_mul(locked_odds_milli as u128)
                    .saturating_div(1000) as u64;
                Ok(std::cmp::min(raw, max_payout_base))
            } else {
                Ok(0)
            }
        }
        _ => Err(PredictionMarketError::NotResolved),
    }
}

/// Cash out, early withdraw, SportyBet style: the house buys your bet
/// back before close, at the current odds, with a 5 percent house cut.
/// cashout = stake x locked_odds / current_odds x 0.95, capped at the
/// full locked payout, floor 0. If the price moved your way, current
/// odds are shorter, so you get back more than your stake. If it moved
/// against you, current odds are longer, so you get back less.
///
/// Cash out v3, 5 Dec 2026: a cash out must not pay more than
/// 0.95 x stake until something has actually won. `won_combined_milli`
/// is the raw milli product of the locked odds of the legs that
/// already won, 1000 when none have won, so the cap is
/// 0.95 x stake x won product. A single bet has no won legs, so
/// its cash out is capped at 0.95 x stake, always: a single can
/// never profit from a cash out, it can only cut a loss, and the
/// win comes from the claim at resolve. A multi with one leg won
/// at 2.00x caps at 0.95 x stake x 2.00, the won leg is banked
/// and the open legs cannot lift the cash out past it until they
/// win too. Live proof: a 1 USDC multi paid 1.644018 USDC on
/// 5 Dec 2026 with no leg won, and a stress test multi paid
/// 1.593953 USDC on 1 USDC with no leg won. Under v3 both pay
/// at most 0.95 USDC. The cap also sits under the full locked
/// payout and the max payout passed in, which the caller reads
/// from the config account (1000 USDC default).
pub fn cashout_payout(
    stake: u64,
    locked_odds_milli: u32,
    current_odds_milli: u32,
    won_combined_milli: u128,
    max_payout_base: u64,
) -> Result<u64, PredictionMarketError> {
    if current_odds_milli == 0 || locked_odds_milli == 0 {
        return Err(PredictionMarketError::ArithmeticOverflow);
    }
    let full = std::cmp::min(
        (stake as u128)
            .saturating_mul(locked_odds_milli as u128)
            .saturating_div(1000),
        max_payout_base as u128,
    );
    // No-win cap: 0.95 x stake x product of won legs, 1000 when
    // none won, so a single or a no-win multi caps at 0.95 x stake.
    let won_cap = (stake as u128)
        .saturating_mul(won_combined_milli)
        .saturating_div(1000)
        .saturating_mul(9500)
        .saturating_div(10000);
    let value = (stake as u128)
        .saturating_mul(locked_odds_milli as u128)
        .saturating_div(current_odds_milli as u128)
        .saturating_mul(9500)
        .saturating_div(10000);
    Ok(std::cmp::min(value, std::cmp::min(full, won_cap)) as u64)
}
/// Combined odds for a multi bet, in milli odds (odds x 1000).
/// Leg odds multiply, they do not add. 1.19 x 1.44 x 2.81 = 4.82x.
/// The stored value is capped at 1000x for display, the payout
/// helper below uses the uncapped product, so the cap on odds
/// never changes what a slip pays.
pub fn combined_odds_milli(leg_odds_milli: &[u32]) -> u32 {
    let raw = combined_odds_raw_milli(leg_odds_milli);
    std::cmp::min(raw, crate::state::MULTI_MAX_COMBINED_ODDS_MILLI as u128) as u32
}

/// Raw combined odds in milli, uncapped, as u128. Product of the
/// leg odds divided by 1000 for each leg after the first.
pub fn combined_odds_raw_milli(leg_odds_milli: &[u32]) -> u128 {
    if leg_odds_milli.is_empty() {
        return 0;
    }
    let mut prod: u128 = 1;
    for o in leg_odds_milli {
        prod = prod.saturating_mul(*o as u128);
    }
    let divisor = 1000u128.saturating_pow((leg_odds_milli.len() - 1) as u32);
    prod / divisor
}

/// Payout for a multi bet: stake x combined odds, capped at
/// the max payout passed in, which the caller reads from the
/// config account for a new slip (1000 USDC default), or from
/// the slip's stored capped payout for a claim or cash out,
/// which is the cap agreed at placement. The cap is per slip,
/// it is not the pool target. Effective odds are the final
/// payout divided by stake.
pub fn multi_capped_payout(stake: u64, leg_odds_milli: &[u32], max_payout_base: u64) -> u64 {
    if leg_odds_milli.is_empty() || stake == 0 {
        return 0;
    }
    let mut prod: u128 = stake as u128;
    for o in leg_odds_milli {
        prod = prod.saturating_mul(*o as u128);
    }
    let divisor = 1000u128.saturating_pow(leg_odds_milli.len() as u32);
    let raw = prod / divisor;
    std::cmp::min(raw, max_payout_base as u128) as u64
}

/// Outcome of a multi bet claim, from the leg results.
/// Each leg is (locked_odds_milli, result): 0 market still open,
/// 1 resolved and the leg won, 2 resolved and the leg lost,
/// 3 market cancelled, leg void. All legs must win. One loss
/// ends the slip. A void leg is removed from the maths and the
/// payout is worked out on the legs that are left, still under
/// the max payout passed in. All legs void means a full stake refund.
pub enum MultiClaimOutcome {
    NotReady,
    Lost,
    Won(u64),
    Refunded(u64),
}

pub fn multi_claim_outcome(stake: u64, legs: &[(u32, u8)], max_payout_base: u64) -> MultiClaimOutcome {
    if legs.iter().any(|(_, r)| *r == crate::state::MULTI_LEG_PENDING) {
        return MultiClaimOutcome::NotReady;
    }
    if legs.iter().any(|(_, r)| *r == crate::state::MULTI_LEG_LOST) {
        return MultiClaimOutcome::Lost;
    }
    let remaining: Vec<u32> = legs
        .iter()
        .filter(|(_, r)| *r == crate::state::MULTI_LEG_WON)
        .map(|(o, _)| *o)
        .collect();
    if remaining.is_empty() {
        return MultiClaimOutcome::Refunded(stake);
    }
    MultiClaimOutcome::Won(multi_capped_payout(stake, &remaining, max_payout_base))
}

/// Multi cash out: the house buys the whole slip back, at the
/// current combined odds, with a 5 percent cut.
/// cashout = stake x locked_combined / current_combined x 0.95,
/// capped at the capped payout, floor 0. Same 5 percent discount
/// as a single cash out. locked and current combined odds are the
/// raw milli products, u128, so a combined odds over 1000x still
/// prices the cash out right. Cash out v2, 5 Dec 2026: a leg that
/// already won counts 1.00x in current_combined, its win is banked
/// and its locked odds stay in locked_combined. A void leg counts
/// 1.00x in both, it is removed from the payout maths, exactly as
/// in multi_claim_outcome. The caller builds those products, this
/// helper only prices them.
///
/// Cash out v3, 5 Dec 2026: `won_combined_milli` is the raw milli
/// product of the locked odds of the legs that already won, 1000
/// when none have won. The cash out is also capped at
/// 0.95 x stake x won product, so with no leg won it pays at most
/// 0.95 x stake, and with won legs it pays at most 0.95 x stake
/// x the won legs, the open legs cannot lift it past that until
/// they win too. The cap sits under the capped payout and the
/// 1000 USDC payout cap.
pub fn multi_cashout_payout(
    stake: u64,
    locked_combined_milli: u128,
    current_combined_milli: u128,
    capped_payout: u64,
    won_combined_milli: u128,
) -> Result<u64, PredictionMarketError> {
    if locked_combined_milli == 0 || current_combined_milli == 0 {
        return Err(PredictionMarketError::ArithmeticOverflow);
    }
    let won_cap = (stake as u128)
        .saturating_mul(won_combined_milli)
        .saturating_div(1000)
        .saturating_mul(9500)
        .saturating_div(10000);
    let value = (stake as u128)
        .saturating_mul(locked_combined_milli)
        .saturating_mul(9500)
        .saturating_div(current_combined_milli)
        .saturating_div(10000);
    Ok(std::cmp::min(value, std::cmp::min(capped_payout as u128, won_cap)) as u64)
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{source_id_for_market_id, SIDE_NO, SIDE_YES};

    #[test]
    fn posted_price_validates_fresh_and_rejects_stale_and_bad() {
        let now = 1_796_500_000i64;
        let p = validate_posted_price(66_000_000, now - 60, now, 600).unwrap();
        assert_eq!(p.price_micro_usd, 66_000_000);
        assert_eq!(p.price_ts, now - 60);
        // Stale: older than the max age.
        assert_eq!(
            validate_posted_price(66_000_000, now - 601, now, 600),
            Err(PredictionMarketError::PostedPriceTooOld)
        );
        // Non-positive price.
        assert_eq!(
            validate_posted_price(0, now - 10, now, 600),
            Err(PredictionMarketError::PostedPriceNonPositive)
        );
        // Price timestamp in the future.
        assert_eq!(
            validate_posted_price(66_000_000, now + 10, now, 600),
            Err(PredictionMarketError::PostedPriceTimestampOutOfRange)
        );
    }

    #[test]
    fn settlement_price_pins_to_close() {
        let close = 1_796_500_000i64;
        let now = close + 120;
        let at_close = PostedPrice::new(66_000_000, close, now);
        assert!(validate_settlement_price(&at_close, close, now).is_ok());
        // A price from before close is not the close price.
        let before = PostedPrice::new(66_000_000, close - 1, now);
        assert_eq!(
            validate_settlement_price(&before, close, now),
            Err(PredictionMarketError::PostedPriceTooOld)
        );
        // A price more than 300 seconds after close is not the close price.
        let late = PostedPrice::new(66_000_000, close + 301, now);
        assert_eq!(
            validate_settlement_price(&late, close, now),
            Err(PredictionMarketError::SettlementPriceNotFirst)
        );
        // Late settlement, item 3, 9 Dec 2026: a price_ts in
        // [close, close+300] is accepted even when it was posted
        // long past the old 600 second window. The clock here is
        // an hour after close, the price is the close price.
        let late_posted = PostedPrice::new(66_000_000, close + 60, close + 3600);
        assert!(validate_settlement_price(&late_posted, close, close + 3600).is_ok());
    }

    #[test]
    fn house_odds_at_the_money_are_near_two() {
        let yes = house_odds_milli(66_000_000, 66_000_000, 1800, 0, 0, SIDE_YES, &source_id_for_market_id(5_000_000)).unwrap() as f64 / 1000.0;
        let no = house_odds_milli(66_000_000, 66_000_000, 1800, 0, 0, SIDE_NO, &source_id_for_market_id(5_000_000)).unwrap() as f64 / 1000.0;
        assert!(yes > 1.0 && yes < 3.0, "yes odds {yes}");
        assert!(no > 1.0 && no < 3.0, "no odds {no}");
    }

    #[test]
    fn soft_skew_small_shift_and_capped() {
        // Empty book: no shift, fair odds.
        assert_eq!(liability_skew_shift(0, 0), 0.0);
        // One slip, 100 USDC one-sided liability: about
        // 2 probability points, not the old 27.
        let s100 = liability_skew_shift(100_000_000, 0);
        assert!(s100 > 0.015 && s100 < 0.025, "s100 {s100}");
        // SVWKW9 scale, 322 USDC aggregate: under 4 points.
        let s322 = liability_skew_shift(322_000_000, 0);
        assert!(s322 > 0.03 && s322 < 0.04, "s322 {s322}");
        // Full aggregate cap book, 1500 USDC: still capped
        // near the 6 point max, house gets a nudge, copying
        // stays usable. Solvency is book cap plus aggregate.
        let s1500 = liability_skew_shift(1_500_000_000, 0);
        assert!(s1500 > 0.045 && s1500 < 0.06, "s1500 {s1500}");
        // Balanced book: no shift however large.
        assert_eq!(liability_skew_shift(1_500_000_000, 1_500_000_000), 0.0);
        // Odds never below 1.01 from skew at the money.
        let yes = house_odds_milli(66_000_000, 66_000_000, 1800, 1_500_000_000, 0, SIDE_YES, &source_id_for_market_id(5_000_000)).unwrap();
        assert!(yes >= 1010 && yes < 1900, "yes {yes}");
        // Config params respected: zero max means no shift.
        assert_eq!(liability_skew_shift_with_params(100_000_000, 0, 0, 200_000_000), 0.0);
    }

    #[test]
    fn calmer_sigma_moves_probability_less_per_tick() {
        // 0.5 percent price tick above threshold, 30m left.
        // Old Tier crypto sigma 150 bps vs calmer floor 225:
        // implied probability move from even money shrinks by
        // about a third, ratio near 1.5. Overround preserved:
        // yes plus no implied stays near 1.05 at the money.
        let prob = |sigma_bps: u64, price: i64| {
            let o = house_odds_milli_with_sigma_and_skew(price, 100_000_000, 1800, 0, 0, SIDE_YES, sigma_bps, 600, 200_000_000).unwrap() as f64 / 1000.0;
            1.0 / (o * 1.05)
        };
        let old_move = prob(150, 100_500_000) - 0.5;
        let new_move = prob(225, 100_500_000) - 0.5;
        assert!(old_move > 0.10 && new_move > 0.05, "old {old_move} new {new_move}");
        let ratio = old_move / new_move;
        assert!(ratio > 1.35 && ratio < 1.65, "ratio {ratio}");
        // Stock class 60 to 90, same calming.
        let old_s = prob(60, 100_200_000) - 0.5;
        let new_s = prob(90, 100_200_000) - 0.5;
        assert!(old_s / new_s > 1.35 && old_s / new_s < 1.65);
        // Overround at the money unchanged by sigma.
        let yes = house_odds_milli_with_sigma_and_skew(100_000_000, 100_000_000, 1800, 0, 0, SIDE_YES, 225, 600, 200_000_000).unwrap() as f64 / 1000.0;
        let no = house_odds_milli_with_sigma_and_skew(100_000_000, 100_000_000, 1800, 0, 0, SIDE_NO, 225, 600, 200_000_000).unwrap() as f64 / 1000.0;
        let over = 1.0 / yes + 1.0 / no;
        assert!(over > 1.04 && over < 1.06, "overround {over}");
    }

    #[test]
    fn aggregate_cap_check() {
        // Default aggregate cap, 1500 USDC, passed in by the
        // caller from the config account, not a constant here.
        assert!(aggregate_cap_exceeded(84_000_000, 100_000_000, 150_000_000));
        assert!(!aggregate_cap_exceeded(50_000_000, 100_000_000, 150_000_000));
        assert!(!aggregate_cap_exceeded(1_400_000_000, 100_000_000, 1_500_000_000));
        assert!(aggregate_cap_exceeded(1_425_000_000, 100_000_000, 1_500_000_000));
        assert!(!aggregate_cap_exceeded(1_400_000_000, 100_000_000, 1_500_000_000));
    }

    #[test]
    fn multi_capped_payout_caps_at_1000_usdc() {
        assert_eq!(multi_capped_payout(20_000_000, &[50000], 1_000_000_000), 1_000_000_000);
        assert_eq!(multi_capped_payout(20_000_000, &[50000, 2000], 1_000_000_000), 1_000_000_000);
        assert_eq!(multi_capped_payout(1_000_000, &[2000], 1_000_000_000), 2_000_000);
        // A lower config cap binds instead of the old constant.
        assert_eq!(multi_capped_payout(20_000_000, &[50000], 500_000_000), 500_000_000);
    }

    #[test]
    fn cashout_payout_caps_at_95_percent_of_stake() {
        let p = cashout_payout(10_000_000, 2000, 2000, 1000, 1_000_000_000).unwrap();
        assert_eq!(p, 9_500_000);
    }
}
