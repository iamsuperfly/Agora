//! Pyth PriceUpdateV2 parsing and validation.
//!
//! Layout verified against pyth-solana-receiver-sdk 2.0.0
//! (`src/price_update.rs`) and against a live devnet account
//! (7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE, read 4 Dec 2026):
//!
//! offset  size  field
//! 0       8     Anchor discriminator 22f123639d7ef4cd
//! 8       32    write_authority (pubkey, unused here)
//! 40      1     verification_level discriminant (0 = Partial, 1 = Full)
//! 41      0/1   num_signatures, Partial only
//! 41/42   32    feed_id
//! +32     8     price (i64)
//! +40     8     conf (u64)
//! +48     4     exponent (i32)
//! +52     8     publish_time (i64, unix seconds)
//! +60     8     prev_publish_time (i64, unix seconds, the
//!               previous Pythnet publish, about 1 second
//!               before publish_time; settlement pinning reads
//!               it, see validate_settlement_price)
//! +68     8     ema_price (unused)
//! +76     8     ema_conf (unused)
//! +84     8     posted_slot
//!
//! A Full update is 134 bytes, a Partial update 135 bytes.

use crate::errors::PredictionMarketError;
use crate::state::{sigma_hourly_bps_for_feed, MAX_CONF_BPS, MAX_ORACLE_AGE_SECS};
use solana_program::pubkey::Pubkey;

pub const PRICE_UPDATE_V2_DISCRIMINATOR: [u8; 8] = [0x22, 0xf1, 0x23, 0x63, 0x9d, 0x7e, 0xf4, 0xcd];
pub const PRICE_UPDATE_V2_LEN_FULL: usize = 134;

/// A validated Pyth SOL/USD reading.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OraclePrice {
    /// Price in micro USD (1 USD = 1_000_000). $70.00 = 70_000_000.
    pub price_micro_usd: i64,
    /// Unix seconds the price was published.
    pub publish_time: i64,
    /// Unix seconds the previous price on this feed was
    /// published. 0 on the first publish ever for the account.
    /// It is the previous Pythnet publish, about 1 second
    /// earlier, not the previous update of a Solana feed
    /// account. Settlement pinning reads it: the keeper posts
    /// the first update at or after close, fetched from Hermes,
    /// so the previous Pythnet publish is always before close
    /// for that update, and any later update has a previous
    /// publish at or after close. See
    /// validate_settlement_price.
    pub prev_publish_time: i64,
    /// Confidence interval in basis points of the price (100 = 1%).
    pub conf_bps: u64,
}

/// Parse a PriceUpdateV2 account's raw bytes. Does not check the owner;
/// callers must pass the account owner separately (see `validate_price_update`).
/// The feed id must match the expected feed id, which the caller reads
/// from the market being priced or settled, never a fixed SOL value.
/// Before ETH, this check was hardcoded to SOL, so an ETH price would
/// fail it even when the ETH price was correct and fresh.
pub fn parse_price_update(data: &[u8], expected_feed_id: &[u8; 32]) -> Result<OraclePrice, PredictionMarketError> {
    if data.len() < PRICE_UPDATE_V2_LEN_FULL {
        return Err(PredictionMarketError::OracleFeedMismatch);
    }
    if data[0..8] != PRICE_UPDATE_V2_DISCRIMINATOR {
        return Err(PredictionMarketError::OracleFeedMismatch);
    }
    // Verification level: 1 = Full. Partial (0) is rejected, it is not
    // safe to settle on.
    if data[40] != 1 {
        return Err(PredictionMarketError::OracleNotFullyVerified);
    }
    let off = 41usize;
    let mut feed_id = [0u8; 32];
    feed_id.copy_from_slice(&data[off..off + 32]);
    if feed_id != *expected_feed_id {
        return Err(PredictionMarketError::OracleFeedMismatch);
    }
    let price = i64::from_le_bytes(data[off + 32..off + 40].try_into().unwrap());
    let conf = u64::from_le_bytes(data[off + 40..off + 48].try_into().unwrap());
    let exponent = i32::from_le_bytes(data[off + 48..off + 52].try_into().unwrap());
    let publish_time = i64::from_le_bytes(data[off + 52..off + 60].try_into().unwrap());
    // prev_publish_time sits at offset 60 in the PriceUpdateV2
    // layout (off + 60 here), 8 bytes, i64, unix seconds. It is
    // the publish time of the price this update replaced on the
    // Pythnet side, about 1 second before publish_time on the
    // live feeds, not the previous update of a Solana feed
    // account. Settlement pinning reads it, see
    // validate_settlement_price.

    if price <= 0 {
        return Err(PredictionMarketError::OraclePriceNonPositive);
    }
    if !( -18..=0).contains(&exponent) {
        return Err(PredictionMarketError::OracleExponentOutOfRange);
    }
    // Confidence must be at most 1% of the price. conf and price share
    // the same exponent, so the ratio is exponent independent.
    let conf_bps = (conf as u128)
        .checked_mul(10_000)
        .and_then(|v| v.checked_div(price as u128))
        .ok_or(PredictionMarketError::ArithmeticOverflow)? as u64;
    if conf_bps > MAX_CONF_BPS {
        return Err(PredictionMarketError::OracleConfidenceTooHigh);
    }
    let price_micro_usd = to_micro_usd(price, exponent)?;
    let prev_publish_time = i64::from_le_bytes(data[off + 60..off + 68].try_into().unwrap());
    Ok(OraclePrice {
        price_micro_usd,
        publish_time,
        prev_publish_time,
        conf_bps,
    })
}

/// Convert a Pyth price (integer + exponent) to micro USD.
/// price_micro = price * 10^(6 + exponent). Exponent is in [-18, 0].
pub fn to_micro_usd(price: i64, exponent: i32) -> Result<i64, PredictionMarketError> {
    let shift = 6i32 + exponent;
    let v = price as i128;
    let out = if shift >= 0 {
        let factor = 10i128
            .checked_pow(shift as u32)
            .ok_or(PredictionMarketError::ArithmeticOverflow)?;
        v.checked_mul(factor)
            .ok_or(PredictionMarketError::ArithmeticOverflow)?
    } else {
        let divisor = 10i128
            .checked_pow((-shift) as u32)
            .ok_or(PredictionMarketError::ArithmeticOverflow)?;
        v.checked_div(divisor)
            .ok_or(PredictionMarketError::ArithmeticOverflow)?
    };
    i64::try_from(out).map_err(|_| PredictionMarketError::ArithmeticOverflow)
}

/// Full validation of a price update account: owner, contents, and
/// freshness against the clock. `owner` is the account's program owner.
pub fn validate_price_update(
    owner: &Pubkey,
    data: &[u8],
    clock_unix: i64,
    expected_feed_id: &[u8; 32],
) -> Result<OraclePrice, PredictionMarketError> {
    validate_price_update_with_max_age(owner, data, clock_unix, expected_feed_id, MAX_ORACLE_AGE_SECS)
}

/// Same validation, with a caller chosen max price age. Cash out
/// v3, 5 Dec 2026: cash out passes MAX_CASHOUT_PRICE_AGE_SECS
/// (120 seconds) here, resolve and place keep the 600 second
/// limit through validate_price_update. A price older than the
/// limit fails with CashoutPriceStale when the limit is the cash
/// out one, so the caller can tell a stale cash out price from
/// a stale resolve price, and OraclePriceTooOld otherwise.
pub fn validate_price_update_with_max_age(
    owner: &Pubkey,
    data: &[u8],
    clock_unix: i64,
    expected_feed_id: &[u8; 32],
    max_age_secs: i64,
) -> Result<OraclePrice, PredictionMarketError> {
    if *owner != crate::state::pyth_receiver_program_id() {
        return Err(PredictionMarketError::OracleOwnerMismatch);
    }
    let price = parse_price_update(data, expected_feed_id)?;
    if price.publish_time > clock_unix + 60 {
        return Err(PredictionMarketError::OraclePriceTooOld);
    }
    if clock_unix - price.publish_time > max_age_secs {
        if max_age_secs == crate::state::MAX_CASHOUT_PRICE_AGE_SECS {
            return Err(PredictionMarketError::CashoutPriceStale);
        }
        return Err(PredictionMarketError::OraclePriceTooOld);
    }
    Ok(price)
}

/// Settlement pinning, first-crossing rule, 6 Dec 2026.
/// Resolve accepts exactly one price per market: the first
/// Pyth update published at or after close, that is, the
/// update whose publish_time is at or after close and whose
/// prev_publish_time is before close:
///
/// `prev_publish_time < close_ts <= publish_time`
///
/// The keeper fetches that update from Hermes, the first
/// update at or after close, posts its signed VAA on chain,
/// and passes the posted account to Resolve. The program
/// enforces the rule here, so no keeper, and no one else,
/// can pick a later, more favourable price: any later update
/// has a prev_publish_time at or after close, because the
/// update before it is the first one after close, so it fails
/// with SettlementPriceNotFirst. A price published before
/// close fails with OraclePriceTooOld. There is no upper
/// bound on publish_time and no per-feed pin any more: the
/// first update after close is the close price even if it
/// lands late, and a later update can never pass the check,
/// so a wide pin cannot let a late price flip an outcome.
/// The 600 second max age in validate_price_update still
/// bounds how late a Resolve may land after the update
/// published.
///
/// Why this rule works now, when it stranded about 97
/// percent of markets in fix 3, 5 Dec 2026: the old rule ran
/// against the sponsored push accounts, which only receive a
/// new price message every 40 to 65 seconds (SOL) or 311
/// seconds (ETH), so the message sitting in the account at
/// Resolve time was almost never the first one after close,
/// and its prev_publish_time, a Pythnet field about 1 second
/// before its publish_time, was almost never below close.
/// The pull route posts the exact first update at or after
/// close, so its prev_publish_time is the previous Pythnet
/// publish, which is always before close for that update.
/// The time-bound pin, 90 seconds for SOL and BTC, 360 for
/// ETH, is gone: it let the settlement price land up to 6
/// minutes after close on ETH, which is what this change
/// fixes. See settle_pin_secs_for_feed removal in state.rs.
///
/// This check lives here and in resolve(), NOT in
/// validate_price_update: PlaceBet and CashOut price on any
/// fresh price, only Resolve pins to the first price after
/// close.
pub fn validate_settlement_price(
    price: &OraclePrice,
    close_ts: i64,
) -> Result<(), PredictionMarketError> {
    if price.publish_time < close_ts {
        return Err(PredictionMarketError::OraclePriceTooOld);
    }
    if price.prev_publish_time >= close_ts {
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
/// Sigma comes from the market feed id: SOL 0.030 per hour, ETH
/// 0.010 per hour, BTC 0.008 per hour, so the same relative price
/// move prices differently per asset, as it should. The caller passes
/// the market feed id, never a hardcoded sigma.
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
    feed_id: &[u8; 32],
) -> Result<u32, PredictionMarketError> {
    house_odds_milli_with_sigma(
        price_micro_usd,
        threshold_micro_usd,
        time_left_secs,
        yes_liability,
        no_liability,
        side,
        sigma_hourly_bps_for_feed(feed_id),
    )
}

/// Inventory skew shift, in probability points, from the capped
/// payouts owed on each side of one market.
///
/// ```text
/// total = yes_liability + no_liability
/// net_share = (yes_liability - no_liability) / total, in [-1, 1]
/// scale = total / (total + 50 USDC), 0 when total is 0, near 1 when total is large
/// shift = 0.35 * net_share * scale, in [-0.35, 0.35]
/// p_yes = clamp(p_yes + shift, 0.01, 0.99)
/// ```
///
/// Why liability, not stakes: a 5 USDC bet at 50x owes the house
/// 100 USDC capped if it wins, a 5 USDC bet at 1.01x owes 5.05.
/// Stakes count them equal, liability counts the real risk, so
/// the side the house owes most on shortens. Why the scale: a
/// 1 USDC liability must not swing the odds, so the shift grows
/// with the size of the book and only reaches the full 0.35
/// weight when the book is large. At 50 USDC total liability
/// the scale is 0.5. The weight 0.35 caps the shift well short
/// of the 1.01 floor on its own: at p_yes 0.5 a fully one sided
/// large book prices Yes 1.12x and No 6.35x, never 1.01x from
/// skew alone. Fix 3, 5 Dec 2026: callers pass the aggregate
/// liabilities for the asset, summed across all four open
/// markets of that asset, not just this market's two numbers.
/// A pile on across durations moves the odds on every duration
/// of that asset, because the four markets are one directional
/// bet. When a market has no series siblings the aggregate is
/// its own two numbers, so the old per market vectors are
/// unchanged. See HOUSE_ODDS_DESIGN.md section 2.3.
pub fn liability_skew_shift(yes_liability: u64, no_liability: u64) -> f64 {
    let total = (yes_liability as u128).saturating_add(no_liability as u128);
    if total == 0 {
        return 0.0;
    }
    let total_f = total as f64;
    let net_share = (yes_liability as f64 - no_liability as f64) / total_f;
    let scale = total_f
        / (total_f + crate::state::HOUSE_SKEW_SCALE_BASE as f64);
    (crate::state::HOUSE_SKEW_WEIGHT_BPS as f64 / 10000.0) * net_share * scale
}

/// Aggregate exposure cap check, fix 3, 5 Dec 2026: a new bet
/// is refused when the aggregate liability already owed on its
/// side of its asset, summed across all four open markets of
/// that asset, plus the capped payout this bet would add, goes
/// past AGGREGATE_MAX_LIABILITY_BASE, 150 USDC. Exactly at the
/// cap is allowed, past it is refused. The caller passes the
/// aggregate before this bet, the program and the frontend both
/// compute it the same way, from the same stored liabilities.
pub fn aggregate_cap_exceeded(aggregate_side_liability: u64, new_capped_payout: u64) -> bool {
    aggregate_side_liability
        .saturating_add(new_capped_payout)
        > crate::state::AGGREGATE_MAX_LIABILITY_BASE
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
    if price_micro_usd <= 0 || threshold_micro_usd == 0 {
        return Err(PredictionMarketError::OraclePriceNonPositive);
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
    p_yes = (p_yes + liability_skew_shift(yes_liability, no_liability)).clamp(0.01, 0.99);
    let p = if side == crate::state::SIDE_YES {
        p_yes
    } else {
        1.0 - p_yes
    };
    let odds = (1.0 / p / 1.05).clamp(1.01, 50.0);
    Ok((odds * 1000.0).round() as u32)
}

/// House claim payout: resolved, winner gets stake x locked odds from
/// the pool, capped at 100 USDC, the only safety, no matter the stake
/// and the odds. 1 USDC at 50x pays 50, 5 USDC at 50x would pay 250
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
) -> Result<u64, PredictionMarketError> {
    match status {
        crate::state::STATUS_CANCELLED => Ok(stake),
        crate::state::STATUS_RESOLVED => {
            if position_side == winning_side {
                let raw = (stake as u128)
                    .saturating_mul(locked_odds_milli as u128)
                    .saturating_div(1000) as u64;
                Ok(std::cmp::min(raw, crate::state::HOUSE_MAX_PAYOUT_BASE))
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
/// payout and the 100 USDC payout cap.
pub fn cashout_payout(
    stake: u64,
    locked_odds_milli: u32,
    current_odds_milli: u32,
    won_combined_milli: u128,
) -> Result<u64, PredictionMarketError> {
    if current_odds_milli == 0 || locked_odds_milli == 0 {
        return Err(PredictionMarketError::ArithmeticOverflow);
    }
    let full = std::cmp::min(
        (stake as u128)
            .saturating_mul(locked_odds_milli as u128)
            .saturating_div(1000),
        crate::state::HOUSE_MAX_PAYOUT_BASE as u128,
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
/// 100 USDC per slip. The cap is per slip, it is not the pool
/// target. Effective odds are the final payout divided by stake.
pub fn multi_capped_payout(stake: u64, leg_odds_milli: &[u32]) -> u64 {
    if leg_odds_milli.is_empty() || stake == 0 {
        return 0;
    }
    let mut prod: u128 = stake as u128;
    for o in leg_odds_milli {
        prod = prod.saturating_mul(*o as u128);
    }
    let divisor = 1000u128.saturating_pow(leg_odds_milli.len() as u32);
    let raw = prod / divisor;
    std::cmp::min(raw, crate::state::MULTI_MAX_PAYOUT_BASE as u128) as u64
}

/// Outcome of a multi bet claim, from the leg results.
/// Each leg is (locked_odds_milli, result): 0 market still open,
/// 1 resolved and the leg won, 2 resolved and the leg lost,
/// 3 market cancelled, leg void. All legs must win. One loss
/// ends the slip. A void leg is removed from the maths and the
/// payout is worked out on the legs that are left, still under
/// the 100 USDC cap. All legs void means a full stake refund.
pub enum MultiClaimOutcome {
    NotReady,
    Lost,
    Won(u64),
    Refunded(u64),
}

pub fn multi_claim_outcome(stake: u64, legs: &[(u32, u8)]) -> MultiClaimOutcome {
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
    MultiClaimOutcome::Won(multi_capped_payout(stake, &remaining))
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
/// 100 USDC payout cap.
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

    /// Build a synthetic Full PriceUpdateV2 account for SOL/USD.
    /// prev_publish_time defaults to 0, the first publish ever.
    fn make_update(price: i64, conf: u64, exponent: i32, publish_time: i64) -> Vec<u8> {
        make_update_with_prev(price, conf, exponent, publish_time, 0, &crate::state::sol_usd_feed_id())
    }

    fn make_update_with_prev(price: i64, conf: u64, exponent: i32, publish_time: i64, prev_publish_time: i64, feed_id: &[u8; 32]) -> Vec<u8> {
        let mut data = vec![0u8; PRICE_UPDATE_V2_LEN_FULL];
        data[0..8].copy_from_slice(&PRICE_UPDATE_V2_DISCRIMINATOR);
        data[40] = 1; // Full
        let off = 41;
        data[off..off + 32].copy_from_slice(feed_id);
        data[off + 32..off + 40].copy_from_slice(&price.to_le_bytes());
        data[off + 40..off + 48].copy_from_slice(&conf.to_le_bytes());
        data[off + 48..off + 52].copy_from_slice(&exponent.to_le_bytes());
        data[off + 52..off + 60].copy_from_slice(&publish_time.to_le_bytes());
        data[off + 60..off + 68].copy_from_slice(&prev_publish_time.to_le_bytes());
        data
    }

    fn make_update_for_feed(price: i64, conf: u64, exponent: i32, publish_time: i64, feed_id: &[u8; 32]) -> Vec<u8> {
        make_update_with_prev(price, conf, exponent, publish_time, 0, feed_id)
    }

    #[test]
    fn parses_live_layout_and_converts_to_micro_usd() {
        // Live devnet values, 4 Dec 2026 08:07:54 UTC: price 6675567025,
        // exponent -8, conf 3162249. That is $66.75567025.
        let data = make_update(6_675_567_025, 3_162_249, -8, 1_796_371_674);
        let p = parse_price_update(&data, &crate::state::sol_usd_feed_id()).unwrap();
        assert_eq!(p.price_micro_usd, 66_755_670);
        assert_eq!(p.publish_time, 1_796_371_674);
        assert!(p.conf_bps < 100, "live conf is 0.047%, under the 1% limit");
    }

    #[test]
    fn rejects_wrong_feed() {
        let mut data = make_update(6_675_567_025, 3_162_249, -8, 1_796_371_674);
        data[41] ^= 0xff;
        assert_eq!(
            parse_price_update(&data, &crate::state::sol_usd_feed_id()),
            Err(PredictionMarketError::OracleFeedMismatch)
        );
    }

    #[test]
    fn parses_eth_feed_when_expected_and_rejects_it_for_sol() {
        // ETH price $1407.16, exponent -8, same layout as SOL.
        let data = make_update_for_feed(140_716_000_000, 140_716_000, -8, 1_796_459_422, &crate::state::eth_usd_feed_id());
        let p = parse_price_update(&data, &crate::state::eth_usd_feed_id()).unwrap();
        assert_eq!(p.price_micro_usd, 1_407_160_000);
        // The same account fails when SOL is expected: the feed
        // check follows the market, it is not a fixed SOL value.
        assert_eq!(
            parse_price_update(&data, &crate::state::sol_usd_feed_id()),
            Err(PredictionMarketError::OracleFeedMismatch)
        );
    }

    #[test]
    fn rejects_partial_verification() {
        let mut data = make_update(6_675_567_025, 3_162_249, -8, 1_796_371_674);
        data[40] = 0;
        assert_eq!(
            parse_price_update(&data, &crate::state::sol_usd_feed_id()),
            Err(PredictionMarketError::OracleNotFullyVerified)
        );
    }

    #[test]
    fn rejects_confidence_over_one_percent() {
        // conf 2% of price.
        let data = make_update(6_675_567_025, 133_511_340, -8, 1_796_371_674);
        assert_eq!(
            parse_price_update(&data, &crate::state::sol_usd_feed_id()),
            Err(PredictionMarketError::OracleConfidenceTooHigh)
        );
    }

    #[test]
    fn rejects_non_positive_price_and_bad_exponent() {
        let data = make_update(0, 1, -8, 1_796_371_674);
        assert_eq!(
            parse_price_update(&data, &crate::state::sol_usd_feed_id()),
            Err(PredictionMarketError::OraclePriceNonPositive)
        );
        let data = make_update(100, 1, 2, 1_796_371_674);
        assert_eq!(
            parse_price_update(&data, &crate::state::sol_usd_feed_id()),
            Err(PredictionMarketError::OracleExponentOutOfRange)
        );
    }

    #[test]
    fn settlement_price_is_pinned_to_first_price_after_close() {
        // Settlement pinning, first-crossing rule, 6 Dec 2026.
        // Threshold $55.13, close Sat 5 Dec 2026 06:30:00 UTC
        // (unix 1796452200). Resolve accepts exactly the first
        // update at or after close: publish_time at or after
        // close and prev_publish_time before close. The keeper
        // fetches that update from Hermes and posts it, so the
        // program, not the keeper, decides which price counts.
        let close_ts = 1_796_452_200i64;
        let first = OraclePrice {
            price_micro_usd: 55_200_000,
            publish_time: close_ts + 20,
            prev_publish_time: close_ts - 25,
            conf_bps: 10,
        };
        assert!(validate_settlement_price(&first, close_ts).is_ok());
        assert!(first.price_micro_usd > 55_130_000, "first price $55.20 beats the $55.13 threshold, Yes wins");
        // A second price at 06:31:30, $54.90, would flip the
        // market to No, but its prev_publish_time is 06:30:20,
        // the first price after close, so it is not the first
        // update after close and it is rejected, even though
        // it is only 90 seconds after close. Under the old
        // pin rule this price was accepted.
        let second = OraclePrice {
            price_micro_usd: 54_900_000,
            publish_time: close_ts + 90,
            prev_publish_time: close_ts + 20,
            conf_bps: 10,
        };
        assert_eq!(
            validate_settlement_price(&second, close_ts),
            Err(PredictionMarketError::SettlementPriceNotFirst)
        );
        assert!(second.price_micro_usd < 55_130_000, "second price $54.90 is below the $55.13 threshold, No would win");
        // A first price that lands late still settles: it is
        // the first update after close, its prev is before
        // close, so there is no upper bound on publish_time
        // any more. This is the ETH case that used to need
        // the 360 second pin.
        let late_first = OraclePrice {
            price_micro_usd: 55_200_000,
            publish_time: close_ts + 300,
            prev_publish_time: close_ts - 11,
            conf_bps: 10,
        };
        assert!(validate_settlement_price(&late_first, close_ts).is_ok());
        // A price whose prev is exactly at close is not the
        // first update after close: the update at close is
        // before it.
        let prev_at_close = OraclePrice {
            price_micro_usd: 55_200_000,
            publish_time: close_ts + 20,
            prev_publish_time: close_ts,
            conf_bps: 10,
        };
        assert_eq!(
            validate_settlement_price(&prev_at_close, close_ts),
            Err(PredictionMarketError::SettlementPriceNotFirst)
        );
        // The old pin rule accepted this price, its prev is
        // 06:30:20, after close. The crossing rule rejects it:
        // it is a later update, not the first after close.
        let prev_after_close = OraclePrice {
            price_micro_usd: 55_200_000,
            publish_time: close_ts + 20,
            prev_publish_time: close_ts + 19,
            conf_bps: 10,
        };
        assert_eq!(
            validate_settlement_price(&prev_after_close, close_ts),
            Err(PredictionMarketError::SettlementPriceNotFirst)
        );
        let before_close = OraclePrice {
            price_micro_usd: 55_200_000,
            publish_time: close_ts - 10,
            prev_publish_time: close_ts - 40,
            conf_bps: 10,
        };
        assert_eq!(
            validate_settlement_price(&before_close, close_ts),
            Err(PredictionMarketError::OraclePriceTooOld)
        );
        // A price published exactly at close is the first
        // price and is accepted.
        let at_close = OraclePrice {
            price_micro_usd: 55_200_000,
            publish_time: close_ts,
            prev_publish_time: close_ts - 30,
            conf_bps: 10,
        };
        assert!(validate_settlement_price(&at_close, close_ts).is_ok());
        // A first ever publish, prev 0, is before every real
        // close, so it passes the crossing check.
        let first_ever = OraclePrice {
            price_micro_usd: 55_200_000,
            publish_time: close_ts + 5,
            prev_publish_time: 0,
            conf_bps: 10,
        };
        assert!(validate_settlement_price(&first_ever, close_ts).is_ok());
        // The parser still reads prev_publish_time from the
        // account bytes at offset 60: a synthetic update with
        // prev 06:29:55 parses to that value, and the old zero
        // default parses to 0.
        let data = make_update_with_prev(5_520_000_000, 3_162_249, -8, close_ts + 20, close_ts - 25, &crate::state::sol_usd_feed_id());
        let parsed = parse_price_update(&data, &crate::state::sol_usd_feed_id()).unwrap();
        assert_eq!(parsed.prev_publish_time, close_ts - 25);
        assert_eq!(parsed.publish_time, close_ts + 20);
        assert_eq!(parsed.price_micro_usd, 55_200_000);
        let plain = make_update(5_520_000_000, 3_162_249, -8, close_ts + 20);
        assert_eq!(parse_price_update(&plain, &crate::state::sol_usd_feed_id()).unwrap().prev_publish_time, 0);
    }

    #[test]
    fn settlement_rule_is_the_same_for_every_feed() {
        // First-crossing rule, 6 Dec 2026: there is no
        // per-feed pin any more. An ETH price 300 seconds
        // after close settles when it is the first update
        // after close, and the same shape settles on SOL.
        // The old test asserted ETH 360 and SOL 90 pins,
        // settle_pin_secs_for_feed is gone.
        let close_ts = 1_796_452_200i64;
        let late_first = OraclePrice {
            price_micro_usd: 1_340_000_000,
            publish_time: close_ts + 300,
            prev_publish_time: close_ts - 11,
            conf_bps: 10,
        };
        assert!(validate_settlement_price(&late_first, close_ts).is_ok());
        let late_first_sol = OraclePrice {
            price_micro_usd: 55_200_000,
            publish_time: close_ts + 300,
            prev_publish_time: close_ts - 11,
            conf_bps: 10,
        };
        assert!(validate_settlement_price(&late_first_sol, close_ts).is_ok());
        // And a later update is rejected on every feed, its
        // prev is at or after close.
        let later = OraclePrice {
            price_micro_usd: 1_340_000_000,
            publish_time: close_ts + 360,
            prev_publish_time: close_ts + 49,
            conf_bps: 10,
        };
        assert_eq!(
            validate_settlement_price(&later, close_ts),
            Err(PredictionMarketError::SettlementPriceNotFirst)
        );
    }

    #[test]
    fn house_odds_match_design_vectors() {
        // Design doc section 7 vectors, cash out v2, 5 Dec 2026:
        // sigma_hour 0.030, inventory skew fix 2, odds within 0.02.
        // Smoothing halves the old sensitivity: the 64.68 case
        // was 50.00x Yes at sigma 0.015, now 13.60x.
        // Liability args are base units: the 80/20 case carries
        // Yes liability 160 USDC and No liability 40 USDC, about
        // 80 USDC of Yes stakes and 20 USDC of No stakes at 2x.
        // Net share 0.6, total 200, scale 200/250 = 0.8, shift
        // 0.35 x 0.6 x 0.8 = 0.168, so p_yes 0.418 becomes 0.586,
        // Yes 1.63x, No 2.30x, where the old 0.05 stake flow
        // gave 2.13x and 1.73x.
        let yes = |p: i64, t: u64, tau: i64, y: u64, n: u64| {
            house_odds_milli(p, t, tau, y, n, crate::state::SIDE_YES, &crate::state::sol_usd_feed_id()).unwrap() as f64 / 1000.0
        };
        let no = |p: i64, t: u64, tau: i64, y: u64, n: u64| {
            house_odds_milli(p, t, tau, y, n, crate::state::SIDE_NO, &crate::state::sol_usd_feed_id()).unwrap() as f64 / 1000.0
        };
        assert!((yes(65_710_000, 66_000_000, 1800, 0, 0) - 2.28).abs() < 0.02);
        assert!((no(65_710_000, 66_000_000, 1800, 0, 0) - 1.64).abs() < 0.02);
        assert!((yes(64_680_000, 66_000_000, 750, 0, 0) - 13.60).abs() < 0.02);
        assert!((no(64_680_000, 66_000_000, 750, 0, 0) - 1.02).abs() < 0.02);
        assert!((yes(67_000_000, 66_000_000, 1800, 0, 0) - 1.25).abs() < 0.02);
        assert!((no(67_000_000, 66_000_000, 1800, 0, 0) - 3.98).abs() < 0.02);
        assert!((yes(66_000_000, 66_000_000, 1800, 0, 0) - 1.90).abs() < 0.02);
        assert!((yes(65_710_000, 66_000_000, 1800, 160_000_000, 40_000_000) - 1.63).abs() < 0.02);
        assert!((no(65_710_000, 66_000_000, 1800, 160_000_000, 40_000_000) - 2.30).abs() < 0.02);
    }

    #[test]
    fn inventory_skew_shortens_loaded_side() {
        // Inventory skew, fix 2, 5 Dec 2026: price at threshold,
        // 30m left, SOL sigma 300 bps, so base p_yes is 0.5 and
        // base odds are 1.90x both sides. Liability is in base
        // units, 1 USDC = 1_000_000. A Yes stake of 10 USDC at
        // about 1.9x owes about 19 USDC, a stake of 50 owes about
        // 95, a stake of 100 owes about 190. The shift grows with
        // the book, it does not saturate at 0.05 like the old
        // stake flow term did.
        let yes = |y: u64, n: u64| {
            house_odds_milli(66_000_000, 66_000_000, 1800, y, n, crate::state::SIDE_YES, &crate::state::sol_usd_feed_id()).unwrap() as f64 / 1000.0
        };
        let no = |y: u64, n: u64| {
            house_odds_milli(66_000_000, 66_000_000, 1800, y, n, crate::state::SIDE_NO, &crate::state::sol_usd_feed_id()).unwrap() as f64 / 1000.0
        };
        // Empty market: 1.90x both sides.
        assert!((yes(0, 0) - 1.90).abs() < 0.02);
        assert!((no(0, 0) - 1.90).abs() < 0.02);
        // Yes liability 19 (about 10 USDC staked): Yes 1.60x, No 2.36x.
        assert!((yes(19_000_000, 0) - 1.60).abs() < 0.02);
        assert!((no(19_000_000, 0) - 2.36).abs() < 0.02);
        // Yes liability 95 (about 50 USDC staked): Yes 1.31x, No 3.52x.
        assert!((yes(95_000_000, 0) - 1.31).abs() < 0.02);
        assert!((no(95_000_000, 0) - 3.52).abs() < 0.02);
        // Yes liability 190 (about 100 USDC staked): Yes 1.23x, No 4.27x.
        assert!((yes(190_000_000, 0) - 1.23).abs() < 0.02);
        assert!((no(190_000_000, 0) - 4.27).abs() < 0.02);
        // Balanced 95/95: no skew, back to 1.90x both sides.
        assert!((yes(95_000_000, 95_000_000) - 1.90).abs() < 0.02);
        assert!((no(95_000_000, 95_000_000) - 1.90).abs() < 0.02);
        // No heavy, mirror image: Yes 3.52x, No 1.31x.
        assert!((yes(0, 95_000_000) - 3.52).abs() < 0.02);
        assert!((no(0, 95_000_000) - 1.31).abs() < 0.02);
        // Partly balanced 190 Yes / 95 No: Yes 1.59x, No 2.38x.
        assert!((yes(190_000_000, 95_000_000) - 1.59).abs() < 0.02);
        assert!((no(190_000_000, 95_000_000) - 2.38).abs() < 0.02);
    }

    #[test]
    fn inventory_skew_small_book_barely_moves() {
        // A 1 USDC stake at 1.90x owes 1.9 USDC. Total liability
        // 1.9 against the 50 USDC scale gives a shift of only
        // 0.013, Yes 1.86x, No 1.95x, so a tiny book does not
        // swing the odds. The old stake flow term moved a first
        // 1 USDC bet by the same order, this keeps that behaviour.
        let yes = house_odds_milli(66_000_000, 66_000_000, 1800, 1_900_000, 0, crate::state::SIDE_YES, &crate::state::sol_usd_feed_id()).unwrap() as f64 / 1000.0;
        let no = house_odds_milli(66_000_000, 66_000_000, 1800, 1_900_000, 0, crate::state::SIDE_NO, &crate::state::sol_usd_feed_id()).unwrap() as f64 / 1000.0;
        assert!((yes - 1.86).abs() < 0.02, "Yes {}, expected about 1.86", yes);
        assert!((no - 1.95).abs() < 0.02, "No {}, expected about 1.95", no);
        // The shift itself is bounded: even a 500 USDC one sided
        // book shifts p by only 0.318, under the 0.35 weight.
        let shift = liability_skew_shift(500_000_000, 0);
        assert!((shift - 0.318).abs() < 0.005, "shift {}, expected about 0.318", shift);
        assert_eq!(liability_skew_shift(0, 0), 0.0);
        assert_eq!(liability_skew_shift(95_000_000, 95_000_000), 0.0);
        assert!((liability_skew_shift(95_000_000, 0) - 0.229).abs() < 0.005);
        assert!((liability_skew_shift(0, 95_000_000) + 0.229).abs() < 0.005);
    }

    #[test]
    fn inventory_skew_longshot_liability_counts() {
        // A single 5 USDC bet at 50x owes 100 USDC capped, so its
        // liability is 100, not 5. It moves the odds about as much
        // as 95 USDC of even money Yes liability: Yes 1.30x, No
        // 3.57x. Under the old stake term that same bet counted
        // as 5 USDC of flow and barely moved anything, which is
        // exactly how a longshot pile on hurt the house.
        let yes = house_odds_milli(66_000_000, 66_000_000, 1800, 100_000_000, 0, crate::state::SIDE_YES, &crate::state::sol_usd_feed_id()).unwrap() as f64 / 1000.0;
        let no = house_odds_milli(66_000_000, 66_000_000, 1800, 100_000_000, 0, crate::state::SIDE_NO, &crate::state::sol_usd_feed_id()).unwrap() as f64 / 1000.0;
        assert!((yes - 1.30).abs() < 0.02, "Yes {}, expected about 1.30", yes);
        assert!((no - 3.57).abs() < 0.02, "No {}, expected about 3.57", no);
    }

    #[test]
    fn inventory_skew_review_example_with_liability() {
        // 5 Dec 2026, review example: spot 55.89, threshold 55.13,
        // blended sigma 143 bps. With no liability, tau 1112s gives
        // Yes 1.01x, No 22.42x, and tau 1800s gives Yes 1.04x,
        // No 10.84x. Yes liability lengthens No, it cannot shorten
        // Yes past the 1.01 floor, so the skew shows on the No side.
        let yes = |tau: i64, liab: u64| {
            house_odds_milli_with_sigma(55_890_000, 55_130_000, tau, liab, 0, crate::state::SIDE_YES, 143).unwrap() as f64 / 1000.0
        };
        let no = |tau: i64, liab: u64| {
            house_odds_milli_with_sigma(55_890_000, 55_130_000, tau, liab, 0, crate::state::SIDE_NO, 143).unwrap() as f64 / 1000.0
        };
        assert!((no(1112, 0) - 22.42).abs() < 0.5, "No at 1112s, no liability");
        // 10 USDC Yes liability already pushes No to the 50 cap.
        assert!((no(1112, 10_000_000) - 50.0).abs() < 0.02, "No at 1112s, 10 liability");
        assert!((yes(1112, 10_000_000) - 1.01).abs() < 0.02);
        // At a full 30m left, 10 liability takes No from 10.84x to 32.25x.
        assert!((no(1800, 10_000_000) - 32.25).abs() < 0.5, "No at 1800s, 10 liability");
        // 50 liability caps No at 50x at 1800s too.
        assert!((no(1800, 50_000_000) - 50.0).abs() < 0.02, "No at 1800s, 50 liability");
        assert!((yes(1800, 50_000_000) - 1.01).abs() < 0.02);
    }

    #[test]
    fn aggregate_cap_binds_at_150_usdc() {
        // Fix 3, 5 Dec 2026: aggregate liability per asset per
        // direction is capped at 150 USDC. Exactly at the cap
        // is allowed, one base unit past it is refused.
        assert!(!aggregate_cap_exceeded(140_000_000, 10_000_000));
        assert!(!aggregate_cap_exceeded(150_000_000, 0));
        assert!(aggregate_cap_exceeded(140_000_000, 10_000_001));
        assert!(aggregate_cap_exceeded(150_000_000, 1));
        // The live SOL book at 22:32 WAT 5 Dec 2026 owed 84
        // USDC on Yes, so a 5 USDC bet at 50x, 100 USDC capped,
        // would be refused, 84 + 100 is over 150, while a
        // 1 USDC bet at about 2x, about 2 USDC, fits easily.
        assert!(aggregate_cap_exceeded(84_000_000, 100_000_000));
        assert!(!aggregate_cap_exceeded(84_000_000, 2_000_000));
        // The recorded pile on, 89.46 USDC owed on one market,
        // times four durations is 357.84 USDC per asset, far
        // past the cap, so the cap binds well before that pile
        // on completes on any asset.
        assert!(aggregate_cap_exceeded(357_840_000, 0));
    }

    #[test]
    fn aggregate_skew_moves_odds_across_durations() {
        // Fix 3, 5 Dec 2026: the skew now reads the aggregate
        // book for the asset. Live SOL at 22:32 WAT 5 Dec 2026:
        // aggregate Yes 84 USDC, No 18 USDC, all of it on the
        // 1d market, the 30m, 1h and 4h books empty. A 30m bet
        // priced from its own empty book would see no skew,
        // 1.90x both sides at the threshold. Priced from the
        // aggregate it sees the shift below, Yes shortens.
        let shift = liability_skew_shift(84_000_000, 18_000_000);
        assert!((shift - 0.152).abs() < 0.005, "shift {}, expected about 0.152", shift);
        // Price at threshold, 30m left, stored sigma 122 bps.
        let yes_agg = house_odds_milli_with_sigma(57_050_000, 57_050_000, 1800, 84_000_000, 18_000_000, crate::state::SIDE_YES, 122).unwrap() as f64 / 1000.0;
        let no_agg = house_odds_milli_with_sigma(57_050_000, 57_050_000, 1800, 84_000_000, 18_000_000, crate::state::SIDE_NO, 122).unwrap() as f64 / 1000.0;
        assert!((yes_agg - 1.46).abs() < 0.02, "Yes {}, expected about 1.46", yes_agg);
        assert!((no_agg - 2.74).abs() < 0.02, "No {}, expected about 2.74", no_agg);
        // The same market priced from its own empty book is
        // still 1.90x both sides, so the move comes only from
        // the aggregate, not from a formula change.
        let yes_own = house_odds_milli_with_sigma(57_050_000, 57_050_000, 1800, 0, 0, crate::state::SIDE_YES, 122).unwrap() as f64 / 1000.0;
        assert!((yes_own - 1.90).abs() < 0.02);
    }

    #[test]
    fn eth_odds_use_eth_sigma() {
        // ETH sigma 0.010 per hour, SOL 0.030. Same relative move,
        // same time left, ETH odds are far more extreme because
        // its range is narrower. Price 1 percent below threshold,
        // 30m left, empty pot: ETH Yes about 12.11x, SOL Yes
        // about 2.99x. At the threshold both are 1.90x.
        let eth_yes = house_odds_milli(1_393_000_000, 1_407_000_000, 1800, 0, 0, crate::state::SIDE_YES, &crate::state::eth_usd_feed_id()).unwrap() as f64 / 1000.0;
        let sol_yes = house_odds_milli(1_393_000_000, 1_407_000_000, 1800, 0, 0, crate::state::SIDE_YES, &crate::state::sol_usd_feed_id()).unwrap() as f64 / 1000.0;
        assert!((eth_yes - 12.11).abs() < 0.05, "ETH Yes odds {}, expected about 12.11", eth_yes);
        assert!((sol_yes - 2.99).abs() < 0.05, "SOL Yes odds {}, expected about 2.99", sol_yes);
        let eth_at = house_odds_milli(1_407_000_000, 1_407_000_000, 1800, 0, 0, crate::state::SIDE_YES, &crate::state::eth_usd_feed_id()).unwrap() as f64 / 1000.0;
        assert!((eth_at - 1.90).abs() < 0.02);
    }

    #[test]
    fn btc_odds_use_btc_sigma() {
        // BTC sigma 0.008 per hour, ETH 0.010, SOL 0.030. Same
        // relative move, same time left, BTC odds are the most
        // extreme because its range is the narrowest. Price 1
        // percent below threshold, 30m left, empty pot: BTC Yes
        // about 25.11x, ETH Yes about 12.11x, SOL Yes about
        // 2.99x. At the threshold all three are 1.90x.
        let btc_yes = house_odds_milli(43_300_000_000, 43_737_000_000, 1800, 0, 0, crate::state::SIDE_YES, &crate::state::btc_usd_feed_id()).unwrap() as f64 / 1000.0;
        assert!((btc_yes - 25.11).abs() < 0.05, "BTC Yes odds {}, expected about 25.11", btc_yes);
        let btc_at = house_odds_milli(43_737_000_000, 43_737_000_000, 1800, 0, 0, crate::state::SIDE_YES, &crate::state::btc_usd_feed_id()).unwrap() as f64 / 1000.0;
        assert!((btc_at - 1.90).abs() < 0.02);
    }

    #[test]
    fn realised_vol_odds_use_stored_sigma() {
        // Realised vol fix 1, 5 Dec 2026: live Binance 1m candles,
        // last 60, at build time: SOL sigma 0.0242, ETH 0.0305,
        // BTC 0.0238 per hour. Price 1 percent below threshold,
        // 30m left, empty pot. Old hardcoded sigma gave ETH
        // Yes 12.11x and BTC Yes 25.11x, far too extreme in a
        // volatile hour. With realised vol both are near 3x.
        let with_sigma = |p: i64, t: u64, sigma_bps: u64| {
            house_odds_milli_with_sigma(p, t, 1800, 0, 0, crate::state::SIDE_YES, sigma_bps).unwrap() as f64 / 1000.0
        };
        assert!((with_sigma(1_393_000_000, 1_407_000_000, 305) - 2.97).abs() < 0.05, "ETH realised Yes odds");
        assert!((with_sigma(43_300_000_000, 43_737_000_000, 238) - 3.46).abs() < 0.05, "BTC realised Yes odds");
        assert!((with_sigma(1_393_000_000, 1_407_000_000, 242) - 3.41).abs() < 0.05, "SOL realised Yes odds");
        // At the threshold all three are still 1.90x, whatever sigma.
        assert!((with_sigma(1_407_000_000, 1_407_000_000, 305) - 1.90).abs() < 0.02);
        // Fallback form agrees with the old vectors when the
        // stored sigma equals the hardcoded one.
        assert!((with_sigma(65_710_000, 66_000_000, 300) - 2.28).abs() < 0.02);
    }

    #[test]
    fn blended_vol_prices_fair() {
        // 5 Dec 2026, review example: spot 55.89, threshold 55.13, Yes
        // needs SOL not to fall 1.36 percent. Live hardcoded
        // sigma 300 bps gave Yes 1.20x and No 4.63x at 18m32s
        // left, a 16 percent gift to every Yes bettor. The
        // blended vol, 25 percent short (225 bps) plus 75
        // percent long 7d (116 bps), is 143 bps, and must price
        // this case near the fair 1.02x / 31x, not 1.20x / 4.63x.
        let yes = |tau: i64, sigma_bps: u64| {
            house_odds_milli_with_sigma(55_890_000, 55_130_000, tau, 0, 0, crate::state::SIDE_YES, sigma_bps).unwrap() as f64 / 1000.0
        };
        let no = |tau: i64, sigma_bps: u64| {
            house_odds_milli_with_sigma(55_890_000, 55_130_000, tau, 0, 0, crate::state::SIDE_NO, sigma_bps).unwrap() as f64 / 1000.0
        };
        // At 18m32s left, the time quoted: Yes at the
        // 1.01 floor, No about 22x.
        assert!((yes(1112, 143) - 1.01).abs() < 0.02, "Yes at 1112s");
        assert!((no(1112, 143) - 22.4).abs() < 1.0, "No at 1112s");
        // At a full 30m left the same blend is still far from
        // the bad odds: Yes about 1.04x, No about 10.8x.
        assert!((yes(1800, 143) - 1.04).abs() < 0.05, "Yes at 1800s");
        assert!((no(1800, 143) - 10.8).abs() < 1.0, "No at 1800s");
        // And the old hardcoded sigma really does reproduce
        // the quoted odds at 1112s, so this test pins the
        // bug it fixes.
        assert!((yes(1112, 300) - 1.20).abs() < 0.02, "old sigma Yes at 1112s");
        assert!((no(1112, 300) - 4.63).abs() < 0.05, "old sigma No at 1112s");
    }

    #[test]
    fn house_claim_and_cashout() {
        // Winner: 5 USDC at 2.81x pays 14.05 USDC from the pool.
        assert_eq!(
            house_claim_payout(crate::state::STATUS_RESOLVED, crate::state::SIDE_YES, crate::state::SIDE_YES, 5_000_000, 2810).unwrap(),
            14_050_000
        );
        // The 100 USDC payout cap, the only safety, decided 4 Dec 2026:
        // 1 USDC at 50x pays 50, 5 USDC at 50x would pay 250 so it pays
        // 100 capped, 10 USDC at 20x would pay 200 so it pays 100 capped,
        // 1 USDC at 2x pays 2.
        assert_eq!(
            house_claim_payout(crate::state::STATUS_RESOLVED, crate::state::SIDE_YES, crate::state::SIDE_YES, 1_000_000, 50000).unwrap(),
            50_000_000
        );
        assert_eq!(
            house_claim_payout(crate::state::STATUS_RESOLVED, crate::state::SIDE_YES, crate::state::SIDE_YES, 5_000_000, 50000).unwrap(),
            100_000_000
        );
        assert_eq!(
            house_claim_payout(crate::state::STATUS_RESOLVED, crate::state::SIDE_YES, crate::state::SIDE_YES, 10_000_000, 20000).unwrap(),
            100_000_000
        );
        assert_eq!(
            house_claim_payout(crate::state::STATUS_RESOLVED, crate::state::SIDE_YES, crate::state::SIDE_YES, 1_000_000, 2000).unwrap(),
            2_000_000
        );
        // Cash out is capped at the capped full payout too: 10 USDC at
        // 50x, current 1.01x, raw value 470 USDC, capped at 100 USDC.
        // Cash out v3, 5 Dec 2026: a single cash out is also capped
        // at 0.95 x stake, no leg has won, so this pays 9.50 USDC,
        // not 100. The 100 USDC cap only binds once legs have won.
        assert_eq!(
            cashout_payout(10_000_000, 50000, 1010, 1000).unwrap(),
            9_500_000
        );
        // Loser: 0. Losing stakes stay in the pool.
        assert_eq!(
            house_claim_payout(crate::state::STATUS_RESOLVED, crate::state::SIDE_NO, crate::state::SIDE_YES, 5_000_000, 1440).unwrap(),
            0
        );
        // Cancelled: full refund.
        assert_eq!(
            house_claim_payout(crate::state::STATUS_CANCELLED, crate::state::SIDE_YES, 0, 5_000_000, 2810).unwrap(),
            5_000_000
        );
        // Cash out, price moved your way: bet 10 at 2.81, now 1.44, raw
        // value 10 x 2.81 / 1.44 x 0.95 = 18.54 USDC. Cash out v3:
        // no leg won, so it pays the 0.95 x stake cap, 9.50 USDC.
        assert_eq!(cashout_payout(10_000_000, 2810, 1440, 1000).unwrap(), 9_500_000);
        // Cash out, price moved against you: bet 10 at 2.81, now 5.00,
        // value 10 x 2.81 / 5.00 x 0.95 = 5.34 USDC, under the cap.
        assert_eq!(cashout_payout(10_000_000, 2810, 5000, 1000).unwrap(), 5_339_000);
    }

    #[test]
    fn cashout_v3_freshness_gate() {
        // Cash out v3, 5 Dec 2026: a price older than 120 seconds
        // fails cash out with CashoutPriceStale, while the 600
        // second resolve and place limit still accepts it.
        let now = 1_796_500_000i64;
        let fresh = make_update(6_675_567_025, 3_162_249, -8, now - 60);
        let stale = make_update(6_675_567_025, 3_162_249, -8, now - 121);
        let old_but_placeable = make_update(6_675_567_025, 3_162_249, -8, now - 300);
        let owner = crate::state::pyth_receiver_program_id();
        let feed = crate::state::sol_usd_feed_id();
        assert!(validate_price_update_with_max_age(&owner, &fresh, now, &feed, crate::state::MAX_CASHOUT_PRICE_AGE_SECS).is_ok());
        assert_eq!(
            validate_price_update_with_max_age(&owner, &stale, now, &feed, crate::state::MAX_CASHOUT_PRICE_AGE_SECS),
            Err(PredictionMarketError::CashoutPriceStale)
        );
        // Exactly 120 seconds old is still fresh, the limit is inclusive.
        let edge = make_update(6_675_567_025, 3_162_249, -8, now - 120);
        assert!(validate_price_update_with_max_age(&owner, &edge, now, &feed, crate::state::MAX_CASHOUT_PRICE_AGE_SECS).is_ok());
        // The same 300 second old price passes the 600 second
        // resolve and place check, only cash out is stricter.
        assert!(validate_price_update(&owner, &old_but_placeable, now, &feed).is_ok());
        assert_eq!(
            validate_price_update_with_max_age(&owner, &old_but_placeable, now, &feed, crate::state::MAX_CASHOUT_PRICE_AGE_SECS),
            Err(PredictionMarketError::CashoutPriceStale)
        );
    }

    #[test]
    fn cashout_v3_no_win_cap() {
        // Cash out v3, 5 Dec 2026: with no leg won, a cash out
        // pays at most 0.95 x stake, whatever the odds do.
        // Live case, 12:12 WAT 5 Dec 2026: 1 USDC multi, locked
        // 322.078x, current 186.14x at the tx, v2 paid 1.644018
        // USDC. Under v3 it pays at most 0.95 USDC.
        assert_eq!(
            multi_cashout_payout(1_000_000, 322_078, 186_140, 100_000_000, 1000).unwrap(),
            950_000
        );
        // Stress test J, 5 Dec 2026: 1 USDC, locked 12.057x,
        // current 7.185x at the tx, v2 paid 1.593953 USDC.
        // Under v3 it pays at most 0.95 USDC.
        assert_eq!(
            multi_cashout_payout(1_000_000, 12_057, 7_185, 12_057_158, 1000).unwrap(),
            950_000
        );
        // Stress test K, 5 Dec 2026: 1 USDC, locked 700.254x,
        // v2 paid 0.949267 USDC, under the cap, so v3 pays the
        // same to within 0.000019 USDC of integer rounding in
        // this reconstruction of the current combined odds
        // from the paid amount: 700.254 x 0.95 / 0.949267
        // = 700.78x. The cap does not change it.
        assert_eq!(
            multi_cashout_payout(1_000_000, 700_254, 700_780, 100_000_000, 1000).unwrap(),
            949_286
        );
        // Stress test G, single, 5 Dec 2026: 1 USDC at 3.111x,
        // v2 paid 0.948779 USDC, under the 0.95 cap, so v3 pays
        // the same. Current odds implied by the paid amount:
        // 3.111 x 0.95 / 0.948779 = 3.115x.
        assert_eq!(
            cashout_payout(1_000_000, 3111, 3115, 1000).unwrap(),
            948_779
        );
    }

    #[test]
    fn cashout_v3_won_leg_cap() {
        // Cash out v3, 5 Dec 2026: once a leg has won, the won
        // leg is banked and the cash out may rise above stake
        // in proportion to the won legs, never past 0.95 x
        // stake x the won legs. Slip 5 USDC, legs locked
        // 2.00x and 2.00x, one leg won, the other open at
        // 2.00x: v2 pays 9.50 USDC, cap is 0.95 x 5 x 2.00
        // = 9.50 USDC, so it still pays 9.50 USDC.
        assert_eq!(
            multi_cashout_payout(5_000_000, 4000, 2000, 20_000_000, 2000).unwrap(),
            9_500_000
        );
        // Same slip, the open leg moved your way to 1.50x:
        // v2 would pay 5 x 4.00 / 1.50 x 0.95 = 12.67 USDC,
        // but only one leg has won, so the cap binds at 9.50.
        assert_eq!(
            multi_cashout_payout(5_000_000, 4000, 1500, 20_000_000, 2000).unwrap(),
            9_500_000
        );
        // Both legs won: cap is 0.95 x 5 x 4.00 = 19.00 USDC,
        // current combined is 1.00x, v2 pays 19.00 USDC, the
        // cap does not bind. Claiming would pay the full 20.
        assert_eq!(
            multi_cashout_payout(5_000_000, 4000, 1000, 20_000_000, 4000).unwrap(),
            19_000_000
        );
        // Two legs won at 2.00x and 3.00x, third open: cap is
        // 0.95 x 5 x 6.00 = 28.50 USDC, full payout is 30.
        assert_eq!(
            multi_cashout_payout(5_000_000, 12000, 2000, 30_000_000, 6000).unwrap(),
            28_500_000
        );
    }

    #[test]
    fn multi_combined_odds_and_cap() {
        // Design example: 1.19 x 1.44 x 2.81 = 4.82x, 5 USDC pays 24.08 USDC.
        assert_eq!(combined_odds_milli(&[1190, 1440, 2810]), 4815);
        assert_eq!(multi_capped_payout(5_000_000, &[1190, 1440, 2810]), 24_076_080);
        // Design table: 1.80, 1.70 at 10 USDC pays 30.60, under the cap.
        assert_eq!(combined_odds_milli(&[1800, 1700]), 3060);
        assert_eq!(multi_capped_payout(10_000_000, &[1800, 1700]), 30_600_000);
        // 1.80, 1.70, 1.90 at 10 USDC pays 58.14, under the cap.
        assert_eq!(multi_capped_payout(10_000_000, &[1800, 1700, 1900]), 58_140_000);
        // 1.80, 1.70, 1.90, 1.75 at 10 USDC raw 101.75, capped at 100 USDC.
        assert_eq!(combined_odds_milli(&[1800, 1700, 1900, 1750]), 10174);
        assert_eq!(
            multi_capped_payout(10_000_000, &[1800, 1700, 1900, 1750]),
            100_000_000
        );
        // Larger stake hits the cap sooner: 3 legs at 20 USDC raw 116.28, capped.
        assert_eq!(
            multi_capped_payout(20_000_000, &[1800, 1700, 1900]),
            100_000_000
        );
        // The 100 USDC payout cap, the only safety: 1 USDC at 50x pays
        // 50, 5 USDC at 50x would pay 250 so it pays 100 capped.
        assert_eq!(multi_capped_payout(1_000_000, &[50000]), 50_000_000);
        assert_eq!(multi_capped_payout(5_000_000, &[50000]), 100_000_000);
        assert_eq!(multi_capped_payout(5_000_000, &[50000, 1010]), 100_000_000);
        // Empty legs pay nothing, zero stake pays nothing.
        assert_eq!(multi_capped_payout(5_000_000, &[]), 0);
        assert_eq!(multi_capped_payout(0, &[1800, 1700]), 0);
    }

    #[test]
    fn multi_claim_outcome_needs_every_leg() {
        use crate::state::{
            MULTI_LEG_LOST, MULTI_LEG_PENDING, MULTI_LEG_VOID, MULTI_LEG_WON,
        };
        // One leg still running: not ready, no claim.
        assert!(matches!(
            multi_claim_outcome(5_000_000, &[(2810, MULTI_LEG_WON), (1440, MULTI_LEG_PENDING)]),
            MultiClaimOutcome::NotReady
        ));
        // One leg lost: the whole slip loses, even though the other leg won.
        assert!(matches!(
            multi_claim_outcome(5_000_000, &[(2810, MULTI_LEG_WON), (1440, MULTI_LEG_LOST)]),
            MultiClaimOutcome::Lost
        ));
        // All legs won: full capped payout.
        assert!(matches!(
            multi_claim_outcome(5_000_000, &[(1190, MULTI_LEG_WON), (1440, MULTI_LEG_WON), (2810, MULTI_LEG_WON)]),
            MultiClaimOutcome::Won(24_076_080)
        ));
        // One leg void, the rest won: payout worked out on the legs left.
        assert!(matches!(
            multi_claim_outcome(5_000_000, &[(2810, MULTI_LEG_WON), (1440, MULTI_LEG_VOID), (1900, MULTI_LEG_WON)]),
            MultiClaimOutcome::Won(26_695_000)
        ));
        // One leg left after voids: treated as a single bet on that leg.
        assert!(matches!(
            multi_claim_outcome(5_000_000, &[(2810, MULTI_LEG_WON), (1440, MULTI_LEG_VOID)]),
            MultiClaimOutcome::Won(14_050_000)
        ));
        // All legs void: full stake refund.
        assert!(matches!(
            multi_claim_outcome(5_000_000, &[(2810, MULTI_LEG_VOID), (1440, MULTI_LEG_VOID)]),
            MultiClaimOutcome::Refunded(5_000_000)
        ));
    }

    #[test]
    fn multi_cashout_uses_combined_odds() {
        // Slip 5 USDC at 4.815x locked, capped payout 24.08 USDC.
        // Price moved your way, current combined 2.00x:
        // v2 pays 5 x 4.815 / 2.00 x 0.95 = 11.44 USDC. Cash
        // out v3, 5 Dec 2026: no leg has won, so it pays the
        // 0.95 x stake cap, 4.75 USDC, not 11.44.
        assert_eq!(
            multi_cashout_payout(5_000_000, 4815, 2000, 24_076_080, 1000).unwrap(),
            4_750_000
        );
        // Price moved against you, current combined 10.00x:
        // 5 x 4.815 / 10.00 x 0.95 = 2.29 USDC, under the cap.
        assert_eq!(
            multi_cashout_payout(5_000_000, 4815, 10000, 24_076_080, 1000).unwrap(),
            2_287_125
        );
        // Current odds equal locked odds: 5 x 0.95 = 4.75 USDC.
        assert_eq!(
            multi_cashout_payout(5_000_000, 4815, 4815, 24_076_080, 1000).unwrap(),
            4_750_000
        );
        // Cash out never pays more than the capped payout:
        // 10 USDC at 50.00x locked, current 1.01x, raw value 470 USDC,
        // capped at 100 USDC in v2. Cash out v3: no leg won, so
        // it pays the 0.95 x stake cap, 9.50 USDC.
        assert_eq!(
            multi_cashout_payout(10_000_000, 50000, 1010, 100_000_000, 1000).unwrap(),
            9_500_000
        );
        // Zero current odds is an error, never a divide by zero.
        assert_eq!(
            multi_cashout_payout(5_000_000, 4815, 0, 24_076_080, 1000),
            Err(PredictionMarketError::ArithmeticOverflow)
        );
        // Cash out v2, 5 Dec 2026: one leg already won. Slip 5 USDC,
        // legs locked 2.00x and 2.00x, combined 4.00x, capped 20.
        // Won leg counts 1.00x in current, open leg current 2.00x,
        // so current combined is 2.00x: 5 x 4.00 / 2.00 x 0.95
        // = 9.50 USDC. The win is banked, the cash out improves.
        // Cash out v3: the won leg cap is 0.95 x 5 x 2.00 = 9.50
        // USDC, so it still pays 9.50 USDC.
        assert_eq!(
            multi_cashout_payout(5_000_000, 4000, 2000, 20_000_000, 2000).unwrap(),
            9_500_000
        );
        // A void leg counts 1.00x in both products, it is removed
        // from the payout maths. Slip 5 USDC, open leg locked
        // 2.00x, void leg removed: locked cashout 2.00x, current
        // 2.00x, capped 10: 5 x 2.00 / 2.00 x 0.95 = 4.75 USDC.
        // No leg won, cap is 0.95 x 5 = 4.75 USDC, same figure.
        assert_eq!(
            multi_cashout_payout(5_000_000, 2000, 2000, 10_000_000, 1000).unwrap(),
            4_750_000
        );
    }

    #[test]
    fn micro_usd_conversion_edges() {
        assert_eq!(to_micro_usd(70_000_000, -6).unwrap(), 70_000_000);
        assert_eq!(to_micro_usd(7_000_000_000, -8).unwrap(), 70_000_000);
        assert_eq!(to_micro_usd(70, 0).unwrap(), 70_000_000);
    }
}
