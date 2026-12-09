//! Pyth PriceUpdateV2 parsing and validation, pull route.
//!
//! Ported from Gerda's oracle.rs, same layout, verified against
//! pyth-solana-receiver-sdk 2.0.0 (`src/price_update.rs`) and
//! against a live devnet account (7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE,
//! read 4 Dec 2026):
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
//!               it, see validate_pyth_settlement_price)
//! +68     8     ema_price (unused)
//! +76     8     ema_conf (unused)
//! +84     8     posted_slot
//!
//! A Full update is 134 bytes, a Partial update 135 bytes.
//!
//! Only 8 of Agora's 40 assets have a Pyth feed the Agora trial
//! key can read (verified per feed 9 Dec 2026): BTC, ETH, BNB,
//! XRP, SOL, HYPE, DOGE, TSLA. The other 32 stay on the CoinGecko
//! path, which is unchanged. A market whose stored source id has
//! no feed here cannot resolve through Pyth at all.

use crate::errors::PredictionMarketError;
use crate::state::{pyth_receiver_program_id, MAX_PYTH_CONF_BPS, MAX_PYTH_PRICE_AGE_SECS};
use solana_program::pubkey::Pubkey;

pub const PRICE_UPDATE_V2_DISCRIMINATOR: [u8; 8] = [0x22, 0xf1, 0x23, 0x63, 0x9d, 0x7e, 0xf4, 0xcd];
pub const PRICE_UPDATE_V2_LEN_FULL: usize = 134;

/// A validated Pyth reading.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OraclePrice {
    /// Price in micro USD (1 USD = 1_000_000).
    pub price_micro_usd: i64,
    /// Unix seconds the price was published.
    pub publish_time: i64,
    /// Unix seconds the previous price on this feed was
    /// published. 0 on the first publish ever for the account.
    /// Settlement pinning reads it: the keeper posts the first
    /// update at or after close, fetched from Hermes, so the
    /// previous Pythnet publish is always before close for that
    /// update, and any later update has a previous publish at
    /// or after close. See validate_pyth_settlement_price.
    pub prev_publish_time: i64,
    /// Confidence interval in basis points of the price (100 = 1%).
    pub conf_bps: u64,
}

/// Parse a PriceUpdateV2 account's raw bytes. Does not check the owner;
/// callers must pass the account owner separately (see
/// `validate_price_update`). The feed id must match the expected feed
/// id, which the caller derives from the market being settled, never
/// a fixed value.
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
    if price <= 0 {
        return Err(PredictionMarketError::OraclePriceNonPositive);
    }
    if !(-18..=0).contains(&exponent) {
        return Err(PredictionMarketError::OracleExponentOutOfRange);
    }
    // Confidence must be at most 1% of the price. conf and price share
    // the same exponent, so the ratio is exponent independent.
    let conf_bps = (conf as u128)
        .checked_mul(10_000)
        .and_then(|v| v.checked_div(price as u128))
        .ok_or(PredictionMarketError::ArithmeticOverflow)? as u64;
    if conf_bps > MAX_PYTH_CONF_BPS {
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
/// freshness against the clock.
pub fn validate_price_update(
    owner: &Pubkey,
    data: &[u8],
    clock_unix: i64,
    expected_feed_id: &[u8; 32],
) -> Result<OraclePrice, PredictionMarketError> {
    if *owner != pyth_receiver_program_id() {
        return Err(PredictionMarketError::OracleOwnerMismatch);
    }
    let price = parse_price_update(data, expected_feed_id)?;
    if price.publish_time > clock_unix + 60 {
        return Err(PredictionMarketError::OraclePriceTooOld);
    }
    if clock_unix - price.publish_time > MAX_PYTH_PRICE_AGE_SECS {
        return Err(PredictionMarketError::OraclePriceTooOld);
    }
    Ok(price)
}

/// Settlement pinning, first-crossing rule, same as Gerda 6 Dec 2026.
/// ResolvePyth accepts exactly one price per market: the first
/// Pyth update published at or after close, that is, the update
/// whose publish_time is at or after close and whose
/// prev_publish_time is before close:
///
/// `prev_publish_time < close_ts <= publish_time`
///
/// The keeper fetches that update from Hermes, the first update at
/// or after close, posts its signed VAA on chain, and passes the
/// posted account to ResolvePyth. The program enforces the rule
/// here, so no keeper, and no one else, can pick a later, more
/// favourable price: any later update has a prev_publish_time at
/// or after close, because the update before it is the first one
/// after close, so it fails with SettlementPriceNotFirst. A price
/// published before close fails with OraclePriceTooOld. There is
/// no upper bound on publish_time: the first update after close
/// is the close price even if it lands late, and a later update
/// can never pass the check. The 600 second max age in
/// validate_price_update still bounds how late a ResolvePyth may
/// land after the update published, so this path is for fresh
/// closes; missed closes settle through the CoinGecko late path.
pub fn validate_pyth_settlement_price(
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{btc_usd_feed_id, sol_usd_feed_id};

    /// Build a synthetic Full PriceUpdateV2 account.
    /// prev_publish_time defaults to 0, the first publish ever.
    fn make_update(price: i64, conf: u64, exponent: i32, publish_time: i64) -> Vec<u8> {
        make_update_with_prev(price, conf, exponent, publish_time, 0, &sol_usd_feed_id())
    }

    fn make_update_with_prev(
        price: i64,
        conf: u64,
        exponent: i32,
        publish_time: i64,
        prev_publish_time: i64,
        feed_id: &[u8; 32],
    ) -> Vec<u8> {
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

    #[test]
    fn parses_live_layout_and_converts_to_micro_usd() {
        // Live devnet values, 4 Dec 2026 08:07:54 UTC: price 6675567025,
        // exponent -8, conf 3162249. That is $66.75567025.
        let data = make_update(6_675_567_025, 3_162_249, -8, 1_796_371_674);
        let p = parse_price_update(&data, &sol_usd_feed_id()).unwrap();
        assert_eq!(p.price_micro_usd, 66_755_670);
        assert_eq!(p.publish_time, 1_796_371_674);
        assert!(p.conf_bps < 100, "live conf is 0.047%, under the 1% limit");
    }

    #[test]
    fn rejects_wrong_feed() {
        let mut data = make_update(6_675_567_025, 3_162_249, -8, 1_796_371_674);
        data[41] ^= 0xff;
        assert_eq!(
            parse_price_update(&data, &sol_usd_feed_id()),
            Err(PredictionMarketError::OracleFeedMismatch)
        );
    }

    #[test]
    fn parses_btc_feed_when_expected_and_rejects_it_for_sol() {
        let data = make_update_with_prev(
            4_373_700_000_000,
            4_373_700_000,
            -8,
            1_796_459_422,
            0,
            &btc_usd_feed_id(),
        );
        let p = parse_price_update(&data, &btc_usd_feed_id()).unwrap();
        assert_eq!(p.price_micro_usd, 43_737_000_000);
        assert_eq!(
            parse_price_update(&data, &sol_usd_feed_id()),
            Err(PredictionMarketError::OracleFeedMismatch)
        );
    }

    #[test]
    fn rejects_partial_verification() {
        let mut data = make_update(6_675_567_025, 3_162_249, -8, 1_796_371_674);
        data[40] = 0;
        assert_eq!(
            parse_price_update(&data, &sol_usd_feed_id()),
            Err(PredictionMarketError::OracleNotFullyVerified)
        );
    }

    #[test]
    fn rejects_confidence_over_one_percent() {
        // conf 2% of price.
        let data = make_update(6_675_567_025, 133_511_340, -8, 1_796_371_674);
        assert_eq!(
            parse_price_update(&data, &sol_usd_feed_id()),
            Err(PredictionMarketError::OracleConfidenceTooHigh)
        );
    }

    #[test]
    fn rejects_non_positive_price_and_bad_exponent() {
        let data = make_update(0, 1, -8, 1_796_371_674);
        assert_eq!(
            parse_price_update(&data, &sol_usd_feed_id()),
            Err(PredictionMarketError::OraclePriceNonPositive)
        );
        let data = make_update(100, 1, 2, 1_796_371_674);
        assert_eq!(
            parse_price_update(&data, &sol_usd_feed_id()),
            Err(PredictionMarketError::OracleExponentOutOfRange)
        );
    }

    #[test]
    fn settlement_price_is_pinned_to_first_price_after_close() {
        let close_ts = 1_796_452_200i64;
        let first = OraclePrice {
            price_micro_usd: 55_200_000,
            publish_time: close_ts + 20,
            prev_publish_time: close_ts - 25,
            conf_bps: 10,
        };
        assert!(validate_pyth_settlement_price(&first, close_ts).is_ok());
        // A second price 90 seconds after close would flip the
        // outcome, but its prev is the first price after close,
        // so it is not the first update after close.
        let second = OraclePrice {
            price_micro_usd: 54_900_000,
            publish_time: close_ts + 90,
            prev_publish_time: close_ts + 20,
            conf_bps: 10,
        };
        assert_eq!(
            validate_pyth_settlement_price(&second, close_ts),
            Err(PredictionMarketError::SettlementPriceNotFirst)
        );
        // A first price that lands late still settles: it is the
        // first update after close, its prev is before close.
        let late_first = OraclePrice {
            price_micro_usd: 55_200_000,
            publish_time: close_ts + 300,
            prev_publish_time: close_ts - 11,
            conf_bps: 10,
        };
        assert!(validate_pyth_settlement_price(&late_first, close_ts).is_ok());
        // A price whose prev is exactly at close is not the first
        // update after close.
        let prev_at_close = OraclePrice {
            price_micro_usd: 55_200_000,
            publish_time: close_ts + 20,
            prev_publish_time: close_ts,
            conf_bps: 10,
        };
        assert_eq!(
            validate_pyth_settlement_price(&prev_at_close, close_ts),
            Err(PredictionMarketError::SettlementPriceNotFirst)
        );
        let before_close = OraclePrice {
            price_micro_usd: 55_200_000,
            publish_time: close_ts - 10,
            prev_publish_time: close_ts - 40,
            conf_bps: 10,
        };
        assert_eq!(
            validate_pyth_settlement_price(&before_close, close_ts),
            Err(PredictionMarketError::OraclePriceTooOld)
        );
        // A price published exactly at close is accepted.
        let at_close = OraclePrice {
            price_micro_usd: 55_200_000,
            publish_time: close_ts,
            prev_publish_time: close_ts - 30,
            conf_bps: 10,
        };
        assert!(validate_pyth_settlement_price(&at_close, close_ts).is_ok());
    }
}
