//! Account layouts, seeds and verified constants.
//!
//! Layouts are sized to the spec: Market is 343 bytes, Position is 94 bytes
//! (Borsh serialised size, no padding, fixed-size fields only).
//!
//! Verified live on Solana devnet 4 Dec 2026 (see SPEC.md):
//! - devnet USDC mint 4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU, 6 decimals,
//!   owned by the SPL Token program.
//! - Prices come from CoinGecko, posted on chain by the keeper. There is
//!   no on-chain oracle account any more: the keeper signs every posted
//!   price and the program checks that signature, the market id, the
//!   close timestamp and the freshness window, see oracle.rs.
//!   read live on devnet: owner = receiver, Full verification, price

use borsh::{BorshDeserialize, BorshSerialize};
use solana_program::pubkey::Pubkey;
use std::str::FromStr;

pub const MARKET_SEED: &[u8] = b"market";
pub const VAULT_SEED: &[u8] = b"vault";
pub const POSITION_SEED: &[u8] = b"position";

/// Borsh size of a Market account. See the field table in SPEC.md.
pub const MARKET_LEN: usize = 343;
/// Borsh size of a Position account (94 bytes, locked odds).
pub const POSITION_LEN: usize = 94;

/// Question text is stored fixed-size, UTF-8, zero padded.
pub const MAX_QUESTION_LEN: usize = 160;

/// Devnet USDC mint (Circle), 6 decimals. Verified live on devnet.
pub const USDC_MINT_DEVNET: &str = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
/// Mainnet USDC mint, listed only so nobody wires the wrong one in by accident.
/// This program refuses any mint that is not the devnet mint.
pub const USDC_MINT_MAINNET: &str = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

pub fn usdc_mint_devnet() -> Pubkey {
    Pubkey::from_str(USDC_MINT_DEVNET).expect("devnet USDC mint is a valid pubkey")
}

/// A market's price source id: the CoinGecko id of the asset, as bytes.
/// For the three house assets it is "SOL", "ETH" or "BTC", zero padded to
/// 32 bytes. For Tier 1 and Tier 2 assets it is the CoinGecko id
/// (for example "bitcoin", "apple-tokenized-stock") truncated to 32
/// bytes. The id is stored on the market at creation, and every price
/// check after that reads it from the market, never from a fixed value.
pub fn source_id_from_str(id: &str) -> [u8; 32] {
    let mut out = [0u8; 32];
    let b = id.as_bytes();
    let n = b.len().min(32);
    out[..n].copy_from_slice(&b[..n]);
    out
}

pub fn source_id_str(source_id: &[u8; 32]) -> &str {
    let end = source_id.iter().position(|b| *b == 0).unwrap_or(32);
    std::str::from_utf8(&source_id[..end]).unwrap_or("")
}

/// The source id a market id belongs to. Market ids are base +
/// epoch, and the base is the asset identity: SOL series use
/// bases 5000000 to 8000000, ETH series use bases 15000000 to
/// 18000000, BTC series use bases 25000000 to 28000000. The source
/// id is stored on the market at creation, and every price check
/// after that reads it from the market, never from a fixed
/// value, so this mapping only runs once, at creation. Unknown
/// ids default to SOL, which is the old behaviour, so old
/// markets and tests keep working.
pub fn source_id_for_market_id(id: u64) -> [u8; 32] {
    if (21_000_000..=28_999_999).contains(&id) {
        source_id_from_str("BTC")
    } else if (11_000_000..=18_999_999).contains(&id) {
        source_id_from_str("ETH")
    } else {
        source_id_from_str("SOL")
    }
}

/// Keeper wallet: the only account allowed to post prices and to
/// create or update the config. This is the Agora wallet, it also
/// funds the payout pool.
pub const KEEPER_PUBKEY_STR: &str = "H9WXQz3gKVg2SPWRvyHYtwogVSRRh3tVvFkvLDey78J9";

pub fn keeper_pubkey() -> Pubkey {
    Pubkey::from_str(KEEPER_PUBKEY_STR).expect("keeper pubkey is a valid pubkey")
}

/// Pyth price feed ids (from the Hermes price feed catalog,
/// read 9 Dec 2026), for the 8 of Agora's 40 assets the Agora
/// trial key can read. The other 32 assets have no feed here:
/// the trial key is not entitled to them (Hermes answers 403),
/// so those markets stay on the CoinGecko path. The feed id is
/// derived from the market's stored source id, never a fixed
/// value: ResolvePyth looks the market's source id up here, so
/// a market whose source id is not one of these 8 cannot resolve
/// through Pyth at all.
pub const BTC_USD_FEED_ID_HEX: &str =
    "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43";
pub const ETH_USD_FEED_ID_HEX: &str =
    "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace";
pub const SOL_USD_FEED_ID_HEX: &str =
    "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
pub const DOGE_USD_FEED_ID_HEX: &str =
    "dcef50dd0a4cd2dcc17e45df1676dcb336a11a61c69df7a0299b0150c672d25c";
pub const XRP_USD_FEED_ID_HEX: &str =
    "ec5d399846a9209f3fe5881d70aae9268c94339ff9817e8d18ff19fa05eea1c8";
pub const BNB_USD_FEED_ID_HEX: &str =
    "2f95862b045670cd22bee3114c39763a4a08beeb663b145d283c31d7d1101c4f";
pub const HYPE_USD_FEED_ID_HEX: &str =
    "4279e31cc369bbcc2faf022b382b080e32a8e689ff20fbc530d2a603eb6cd98b";
pub const TSLA_USD_FEED_ID_HEX: &str =
    "16dad506d7db8da01c87581c87ca897a012a153557d4d578c3b9c9e1bc0632f1";

/// The Pyth Solana Receiver program id, the owner of every
/// PriceUpdateV2 account. The program checks the price account's
/// owner against this, so a fake account owned by anyone else is
/// rejected before its bytes are read.
pub const PYTH_RECEIVER_PROGRAM_ID_STR: &str = "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ";

pub fn pyth_receiver_program_id() -> Pubkey {
    Pubkey::from_str(PYTH_RECEIVER_PROGRAM_ID_STR).expect("pyth receiver pubkey is a valid pubkey")
}

/// A Pyth price update is only accepted when its confidence is
/// at most this many basis points of the price (100 = 1 percent).
pub const MAX_PYTH_CONF_BPS: u64 = 100;
/// A Pyth price update must not be older than this many seconds
/// versus the clock when ResolvePyth is called. This bounds how
/// late a Pyth resolve may land after the update published, so
/// the Pyth path is for fresh closes; missed closes settle
/// through the CoinGecko late path.
pub const MAX_PYTH_PRICE_AGE_SECS: i64 = 600;

fn feed_id_from_hex(hex: &str) -> [u8; 32] {
    let mut out = [0u8; 32];
    let bytes = hex.as_bytes();
    let mut i = 0usize;
    while i < 32 {
        let hi = (bytes[2 * i] as char).to_digit(16).unwrap_or(0) as u8;
        let lo = (bytes[2 * i + 1] as char).to_digit(16).unwrap_or(0) as u8;
        out[i] = (hi << 4) | lo;
        i += 1;
    }
    out
}

pub fn btc_usd_feed_id() -> [u8; 32] {
    feed_id_from_hex(BTC_USD_FEED_ID_HEX)
}
pub fn eth_usd_feed_id() -> [u8; 32] {
    feed_id_from_hex(ETH_USD_FEED_ID_HEX)
}
pub fn sol_usd_feed_id() -> [u8; 32] {
    feed_id_from_hex(SOL_USD_FEED_ID_HEX)
}
pub fn doge_usd_feed_id() -> [u8; 32] {
    feed_id_from_hex(DOGE_USD_FEED_ID_HEX)
}
pub fn xrp_usd_feed_id() -> [u8; 32] {
    feed_id_from_hex(XRP_USD_FEED_ID_HEX)
}
pub fn bnb_usd_feed_id() -> [u8; 32] {
    feed_id_from_hex(BNB_USD_FEED_ID_HEX)
}
pub fn hype_usd_feed_id() -> [u8; 32] {
    feed_id_from_hex(HYPE_USD_FEED_ID_HEX)
}
pub fn tsla_usd_feed_id() -> [u8; 32] {
    feed_id_from_hex(TSLA_USD_FEED_ID_HEX)
}

/// The Pyth feed id for a market's stored source id, or None
/// when the asset has no feed the Agora trial key can read.
/// The stored source id is the market's own identity (see item
/// 3): a swapped market stores the other asset's id, so it
/// resolves through the other asset's feed, or through no feed
/// at all when the stored id is not one of the 8.
pub fn feed_id_for_source_id(source_id: &[u8; 32]) -> Option<[u8; 32]> {
    match source_id_str(source_id) {
        "BTC" | "bitcoin" => Some(btc_usd_feed_id()),
        "ETH" | "ethereum" => Some(eth_usd_feed_id()),
        "SOL" | "solana" => Some(sol_usd_feed_id()),
        "DOGE" | "dogecoin" => Some(doge_usd_feed_id()),
        "XRP" | "ripple" => Some(xrp_usd_feed_id()),
        "BNB" | "binancecoin" => Some(bnb_usd_feed_id()),
        "HYPE" | "hyperliquid" => Some(hype_usd_feed_id()),
        "TSLA" | "tesla-tokenized-stock" => Some(tsla_usd_feed_id()),
        _ => None,
    }
}

/// Config account seed and size. The config holds the limits, so
/// they can change without a redeploy. 8 discriminator + 32 admin
/// + 32 keeper + 8 max payout + 8 max single stake + 1 max multi
/// legs + 8 max multi stake + 8 aggregate max liability + 32
/// reserved = 137 bytes. Accounts created at the old 121 byte
/// size are padded on load and grown by UpdateSigma.
pub const CONFIG_SEED: &[u8] = b"config";
pub const CONFIG_LEN: usize = 137;

/// Default limits, used when the config account is created.
/// Payout cap 1000 USDC per bet and per slip, single max stake
/// 20 USDC, multi max 12 legs, multi max stake 50 USDC,
/// aggregate exposure cap 1500 USDC per asset per direction.
/// These are defaults only: once the config account exists,
/// every bet, cash out and multi path reads the limits from
/// the config account, not from these constants.
pub const DEFAULT_MAX_PAYOUT_BASE: u64 = 1_000_000_000;
pub const DEFAULT_MAX_SINGLE_STAKE_BASE: u64 = 20_000_000;
pub const DEFAULT_MAX_MULTI_LEGS: u8 = 12;
pub const DEFAULT_MAX_MULTI_STAKE_BASE: u64 = 50_000_000;
pub const DEFAULT_AGGREGATE_MAX_LIABILITY_BASE: u64 = 1_500_000_000;

/// House odds volatility, per hour, in basis points x10000.
/// SOL 0.030, cash out v2, 5 Dec 2026. ETH 0.010, proposed in
/// the step 6 design and approved with ETH first, 5 Dec 2026:
/// ETH usually moves less per hour than SOL, so it gets a
/// narrower range and fairer, shorter odds near the middle.
/// BTC 0.008, step 6, 5 Dec 2026: BTC usually moves less per
/// hour than ETH, so it gets the narrowest range of the three.
/// The program picks the sigma from the market feed id, so
/// a SOL market, an ETH market and a BTC market price the same
/// relative move differently, as they should.
///
/// Realised vol, Realised vol fix 1, 5 Dec 2026: these hardcoded
/// values are now only the fallback. The keeper computes the
/// realised hourly vol from the last 60 one minute Binance
/// candles at market creation and stores it on the market,
/// reserved[25..29], see Market::sigma_bps. The program uses
/// the stored value when it is in range, and falls back to
/// these values when it is 0 (a market created before this
/// fix) or out of range. The floor and ceiling below are the
/// clamp for that stored value, applied by the keeper and
/// re-checked by the program at creation.
pub const REALISED_VOL_MIN_BPS: u32 = 50; // 0.5 percent per hour
pub const REALISED_VOL_MAX_BPS: u32 = 200; // 2.0 percent per hour, horizon fix 5 Dec 2026: the old 800 bps ceiling (749 percent annualised) never bound on anything real, so a crash hour flattened every market to even money
pub fn sigma_hourly_bps_for_source(source_id: &[u8; 32]) -> u64 {
    let name = source_id_str(source_id);
    if name == "BTC" || name == "bitcoin" {
        80
    } else if name == "ETH" || name == "ethereum" {
        100
    } else {
        HOUSE_SIGMA_HOURLY_BPS
    }
}

/// Settlement window after close during which Resolve may be
/// called: 10 minutes. The settlement price itself is the
/// CoinGecko price at close, posted by the keeper, see
/// validate_settlement_price in oracle.rs.
pub const SETTLEMENT_WINDOW_SECS: i64 = 600;
/// Grace period after close: 7 days. After it, anyone may cancel the market.
pub const GRACE_PERIOD_SECS: i64 = 7 * 24 * 60 * 60;
/// A posted price must not be older than this many seconds versus
/// the clock when resolve is called (the settlement-window check
/// is stricter).
pub const MAX_POSTED_PRICE_AGE_SECS: i64 = 600;
/// A cash out is priced on a live CoinGecko price, so its price
/// must be much fresher than the 600 second resolve limit.
/// 300 seconds, per asset, not global: CoinGecko updates on a
/// slower cadence than an on-chain feed, so the window is 5
/// minutes. A price older than this pauses cash out, it never
/// prices on a stale figure. The frontend treats a CoinGecko
/// age of 300 seconds or more as stale, same limit.
pub const MAX_CASHOUT_PRICE_AGE_SECS: i64 = 300;
/// Default market threshold for the first market: $70.00, in micro USD.
pub const DEFAULT_THRESHOLD_MICRO_USD: u64 = 70_000_000;

/// Market status.
pub const STATUS_OPEN: u8 = 0;
pub const STATUS_RESOLVED: u8 = 1;
pub const STATUS_CANCELLED: u8 = 2;

/// Market mode, stored in reserved[8]. Every market is house
/// odds, mode 1. The byte stays in the instruction data and on
/// the account so the wire format does not change; any other
/// value is rejected at creation.
pub const MODE_HOUSE: u8 = 1;

/// House odds limits, revised 4 Dec 2026, 23:13 WAT, at Superfly's
/// say so: the ONLY safety is a 1000 USDC payout cap per bet and
/// per slip, no matter the stake and the odds, like Sporty. There
/// is no per market net liability cap and no per market total
/// stakes cap any more: a 20 USDC bet at 50.00x pays 1000 USDC gross,
/// so it pays 1000 USDC capped, not more. The cap lives in the
/// config account, see DEFAULT_MAX_PAYOUT_BASE, and can change
/// without a redeploy. The pool must still cover
/// the capped payout, that is the only other check. Fix 3, 5 Dec
/// 2026, adds one more layer on top, not per market: the aggregate
/// exposure cap, 1500 USDC per asset per direction across all
/// four open markets of that asset, read from the config account
/// (DEFAULT_AGGREGATE_MAX_LIABILITY_BASE is the default it is
/// created with, not a limit the program enforces on its own).
/// The 1000 USDC cap is still the only per bet safety, the
/// aggregate cap is the only per asset safety.
///
/// The constants below that are limits are defaults or capacity
/// only. HOUSE_MAX_BET_LAST_MIN_BASE is the last minute stake
/// cap, 1 USDC, which has no config field. The odds, overround,
/// sigma, skew and cash out fee constants are pricing, not
/// limits, and stay fixed in code. The payout, single stake,
/// multi stake, multi legs and aggregate limits all live in
/// the config account, see Config.
pub const HOUSE_MAX_BET_LAST_MIN_BASE: u64 = 1_000_000; // 1 USDC, last 60s
pub const HOUSE_LAST_MIN_SECS: i64 = 60;
pub const HOUSE_MIN_ODDS_MILLI: u32 = 1010; // 1.01x
pub const HOUSE_MAX_ODDS_MILLI: u32 = 50_000; // 50.00x
pub const HOUSE_OVERROUND_BPS: u64 = 10500; // 1.05x, 5 percent margin
pub const HOUSE_SIGMA_HOURLY_BPS: u64 = 300; // 3.0 percent per hour, x10000, cash out v2 5 Dec 2026, was 150
/// Soft skew defaults, 11 Dec 2026: the old 0.35 weight at
/// 50 USDC scale collapsed a copied 7-pick slip from 51.862x
/// to 2.24x live, one slip liability shifted every leg about
/// 27 probability points and social copying broke. Max shift
/// is now 6 probability points, half of it at 200 USDC total
/// liability. These are defaults only: the live values live
/// in the config account reserved[9..15], set by UpdateSkew,
/// so tuning needs no redeploy. The 70 percent book cap and
/// the aggregate cap are the solvency guards, skew is only a
/// gentle nudge pulling later money the other way.
pub const DEFAULT_SKEW_MAX_BPS: u16 = 600; // 0.06 probability points max
pub const DEFAULT_SKEW_SCALE_USDC: u32 = 200; // half max shift at 200 USDC liability
/// Calmer odds sigma floors, 12 Dec 2026, per asset class in
/// bps x10000 per hour. Each floor is 1.5x the sigma that class
/// priced at before: BTC 80 to 120, ETH 100 to 150, SOL 300 to
/// 450, Tier crypto 150 to 225, Tier stock 60 to 90. Effective
/// sigma is the larger of the market stored sigma and its class
/// floor, so a price tick moves probability about a third less
/// than before while the 1.05 overround, the house margin, is
/// untouched. Defaults only: live values live in config
/// reserved[15..25], set by UpdateSigma, no redeploy to tune.
pub const DEFAULT_SIGMA_FLOOR_BTC_BPS: u16 = 120;
pub const DEFAULT_SIGMA_FLOOR_ETH_BPS: u16 = 150;
pub const DEFAULT_SIGMA_FLOOR_SOL_BPS: u16 = 450;
pub const DEFAULT_SIGMA_FLOOR_CRYPTO_BPS: u16 = 225;
pub const DEFAULT_SIGMA_FLOOR_STOCK_BPS: u16 = 90;
/// Massive shift guard default, 12 Dec 2026: confirm refuses
/// only when live combined odds moved more than 25 percent
/// between the confirm tap and signing. Small moves place at
/// the live odds shown. Live value in config reserved[25..27].
pub const DEFAULT_MASSIVE_SHIFT_BPS: u16 = 2500;
pub const HOUSE_CASHOUT_FEE_BPS: u64 = 500; // 5 percent house cut on cash out

/// Aggregate exposure cap, fix 3, 5 Dec 2026, raised to 1500
/// USDC on 8 Dec 2026 at Superfly's say so: total capped
/// payout owed on one side of one asset, summed across all four
/// open markets of that asset (30m, 1h, 4h, 1d), at most 1500
/// USDC, read from the config account. SOL 30m, 1h, 4h and 1d
/// are one directional bet, same for ETH and BTC, so a pile on
/// across durations must be capped as one book, not four
/// separate ones. 1500 USDC is about 25 percent of the payout
/// pool, 6006 USDC at 8 Dec 2026, so the worst case, all three
/// assets paying the cap on the winning side at once, is 4500
/// USDC, and the pool keeps about 1506 USDC after it. The old
/// 150 USDC cap was about 11 percent of the 1357.84 USDC Gerda
/// pool at 22:05 WAT 5 Dec 2026, and only 2.5 percent of the
/// Agora pool, so it bound far too early and blocked normal
/// betting. When the cap binds, the bet is refused, the market
/// stays open for bets on the other side. The cap is a fixed
/// USDC number in the config account, not a fraction of the
/// pool balance, so the program and the frontend agree on it
/// exactly with no pool read race. The frontend also makes a
/// side unpickable once it is 95 percent full, so a bettor
/// rarely reaches the on chain refusal. The per bet 1000 USDC
/// payout cap still applies on top.

/// The four duration series for one asset, as (base market id,
/// duration seconds). House series only: SOL 5 to 8M, ETH 15
/// to 18M, BTC 25 to 28M. Older series ids have no sibling
/// markets created by the keeper, so they price from their own
/// market only.
///
/// NOTE, 6 Dec 2026: do not compute the base as
/// (id / 1_000_000) * 1_000_000. The current toolchain lowers
/// that multiply-back to a mod64 instruction, and the devnet
/// loader rejects the program for it (sbpf_version required
/// by the executable which are not enabled). Matching on the
/// quotient keeps only a division, which the loader accepts.
pub fn series_for_market_id(id: u64) -> Option<[(u64, i64); 4]> {
    match id / 1_000_000 {
        5 | 6 | 7 | 8 => Some([
            (5_000_000, 1800),
            (6_000_000, 3600),
            (7_000_000, 14400),
            (8_000_000, 86400),
        ]),
        15 | 16 | 17 | 18 => Some([
            (15_000_000, 1800),
            (16_000_000, 3600),
            (17_000_000, 14400),
            (18_000_000, 86400),
        ]),
        25 | 26 | 27 | 28 => Some([
            (25_000_000, 1800),
            (26_000_000, 3600),
            (27_000_000, 14400),
            (28_000_000, 86400),
        ]),
        _ => None,
    }
}

/// The series base (the million block) a market id belongs
/// to: 5,000,000 for SOL 30m, 6,000,000 for SOL 1h, and so
/// on. The base is a literal per quotient, never
/// (id / 1_000_000) * 1_000_000, for the same mod64 reason
/// as series_for_market_id above.
pub fn series_base_for_market_id(id: u64) -> Option<u64> {
    match id / 1_000_000 {
        5 => Some(5_000_000),
        6 => Some(6_000_000),
        7 => Some(7_000_000),
        8 => Some(8_000_000),
        15 => Some(15_000_000),
        16 => Some(16_000_000),
        17 => Some(17_000_000),
        18 => Some(18_000_000),
        25 => Some(25_000_000),
        26 => Some(26_000_000),
        27 => Some(27_000_000),
        28 => Some(28_000_000),
        _ => None,
    }
}

/// The market ids of the other three durations of the same
/// asset, in duration order 30m, 1h, 4h, 1d, for the epoch the
/// clock is in. The keeper creates markets with
/// id = base + floor(now / duration), so the sibling of a
/// market at clock time is base + floor(clock / duration) for
/// each other duration. Empty for a market id outside the
/// house series, which has no siblings.
pub fn sibling_market_ids(id: u64, clock_unix: i64) -> Vec<u64> {
    let Some(series) = series_for_market_id(id) else {
        return Vec::new();
    };
    let base = series_base_for_market_id(id).unwrap_or(0);
    series
        .iter()
        .filter(|(b, _)| *b != base)
        .map(|(b, dur)| b + (clock_unix / *dur) as u64)
        .collect()
}

/// HousePool PDA seed.
pub const HOUSE_SEED: &[u8] = b"house";

/// Multi bet (accumulator) limits, decided 4 Dec 2026.
/// One slip, one stake, combined odds multiply, max payout
/// 1000 USDC per slip, read from the config account. The 1000
/// USDC cap is per slip, it is not the pool target: the payout
/// pool has no target, keep claiming devnet USDC from the
/// Circle faucet and sending it to the pool until Superfly
/// says stop.
pub const MULTI_SEED: &[u8] = b"multi";
/// MULTI_MAX_LEGS is allocation capacity only, the size of
/// the legs array in a MultiBet account. The limit a slip
/// may use is config.max_multi_legs, never above this.
pub const MULTI_MAX_LEGS: usize = 12;
pub const MULTI_MIN_LEGS: usize = 2;
pub const MULTI_MIN_STAKE_BASE: u64 = 1_000_000; // 1 USDC
pub const MULTI_MAX_COMBINED_ODDS_MILLI: u32 = 1_000_000; // 1000x, display cap
/// Borsh size of a MultiBet account: 62 byte header + 6 legs of 38 bytes.
pub const MULTI_BET_LEN: usize = 518; // 62 header + 12 legs x 38 bytes

/// Multi bet status.
pub const MULTI_STATUS_OPEN: u8 = 0;
pub const MULTI_STATUS_LOST: u8 = 1;
pub const MULTI_STATUS_CLAIMED: u8 = 2;
pub const MULTI_STATUS_CASHED_OUT: u8 = 3;
pub const MULTI_STATUS_REFUNDED: u8 = 4;

/// Leg result, written onto the slip when the leg market settles.
pub const MULTI_LEG_PENDING: u8 = 0;
pub const MULTI_LEG_WON: u8 = 1;
pub const MULTI_LEG_LOST: u8 = 2;
pub const MULTI_LEG_VOID: u8 = 3;

/// Bet side.
pub const SIDE_YES: u8 = 1;
pub const SIDE_NO: u8 = 2;

/// Market account, 343 bytes Borsh.
///
/// Field sizes: discriminator 8, creator 32, question 160, threshold 8,
/// source_id 32, close_ts 8, settle_deadline 8, grace_deadline 8,
/// total_yes 8, total_no 8, total_claimed 8, status 1, winning_side 1,
/// resolved_price_micro 8, resolved_at 8, market_bump 1, vault_bump 1,
/// reserved 35. Total: 343.
#[derive(BorshSerialize, BorshDeserialize, Debug, Clone, PartialEq, Eq)]
pub struct Market {
    pub discriminator: [u8; 8],
    pub creator: Pubkey,
    pub question: [u8; MAX_QUESTION_LEN],
    pub threshold_micro_usd: u64,
    pub source_id: [u8; 32],
    pub close_ts: i64,
    pub settle_deadline: i64,
    pub grace_deadline: i64,
    pub total_yes: u64,
    pub total_no: u64,
    pub total_claimed: u64,
    pub status: u8,
    pub winning_side: u8,
    pub resolved_price_micro: i64,
    pub resolved_at: i64,
    pub market_bump: u8,
    pub vault_bump: u8,
    pub reserved: [u8; 35],
}

impl Market {
    pub const DISCRIMINATOR: [u8; 8] = *b"PREDMKT\0";

    pub fn new(
        creator: Pubkey,
        question: &str,
        threshold_micro_usd: u64,
        close_ts: i64,
        market_bump: u8,
        vault_bump: u8,
        source_id: [u8; 32],
    ) -> Self {
        let mut q = [0u8; MAX_QUESTION_LEN];
        q[..question.len()].copy_from_slice(question.as_bytes());
        Self {
            discriminator: Self::DISCRIMINATOR,
            creator,
            question: q,
            threshold_micro_usd,
            source_id,
            close_ts,
            settle_deadline: close_ts + SETTLEMENT_WINDOW_SECS,
            grace_deadline: close_ts + GRACE_PERIOD_SECS,
            total_yes: 0,
            total_no: 0,
            total_claimed: 0,
            status: STATUS_OPEN,
            winning_side: 0,
            resolved_price_micro: 0,
            resolved_at: 0,
            market_bump,
            vault_bump,
            reserved: [0u8; 35],
        }
    }

    /// The market id is stored in the first 8 bytes of `reserved` so the
    /// program can re-derive the market PDA seeds when it signs for the
    /// vault on claim. The id is part of the PDA seeds
    /// ["market", creator, id_le].
    pub fn set_id(&mut self, id: u64) {
        self.reserved[0..8].copy_from_slice(&id.to_le_bytes());
    }

    pub fn market_id(&self) -> u64 {
        u64::from_le_bytes(self.reserved[0..8].try_into().unwrap())
    }

    pub fn question_str(&self) -> &str {
        let end = self
            .question
            .iter()
            .position(|&b| b == 0)
            .unwrap_or(MAX_QUESTION_LEN);
        std::str::from_utf8(&self.question[..end]).unwrap_or("")
    }

    /// Market mode, reserved[8]. Every market is house odds,
    /// mode 1, written at creation and never read for branching:
    /// there is only one mode now, so no code checks it.
    pub fn set_mode(&mut self, mode: u8) {
        self.reserved[8] = mode;
    }

    /// Gross payout owed if Yes wins, reserved[9..17].
    /// This is the capped payout owed, at most 1000 USDC per bet, so
    /// the sum on a side is what the pool must cover if that side wins.
    pub fn yes_liability(&self) -> u64 {
        u64::from_le_bytes(self.reserved[9..17].try_into().unwrap())
    }

    pub fn set_yes_liability(&mut self, v: u64) {
        self.reserved[9..17].copy_from_slice(&v.to_le_bytes());
    }

    /// Gross payout owed if No wins, reserved[17..25].
    pub fn no_liability(&self) -> u64 {
        u64::from_le_bytes(self.reserved[17..25].try_into().unwrap())
    }

    pub fn set_no_liability(&mut self, v: u64) {
        self.reserved[17..25].copy_from_slice(&v.to_le_bytes());
    }

    /// Realised vol sigma for this market, in basis points x10000,
    /// stored at creation in reserved[25..29], u32 little endian.
    /// 0 means unset, a market created before the realised vol
    /// fix, and the program falls back to the hardcoded sigma
    /// for the market feed id. Bytes 29..35 of reserved stay free.
    pub fn sigma_bps(&self) -> u32 {
        u32::from_le_bytes(self.reserved[25..29].try_into().unwrap())
    }

    pub fn set_sigma_bps(&mut self, v: u32) {
        self.reserved[25..29].copy_from_slice(&v.to_le_bytes());
    }

    /// Sigma to price this market with, in basis points x10000.
    /// The stored realised vol wins when it is in the clamp
    /// range, 50 to 200 bps. Anything else, 0 or out of range,
    /// falls back to the hardcoded sigma for the feed id, so an
    /// old market, or a bad stored value, still prices.
    pub fn sigma_hourly_bps(&self) -> u64 {
        let stored = self.sigma_bps();
        if (REALISED_VOL_MIN_BPS..=REALISED_VOL_MAX_BPS).contains(&stored) {
            stored as u64
        } else {
            sigma_hourly_bps_for_source(&self.source_id)
        }
    }

}

/// Position account, 94 bytes Borsh.
///
/// Field sizes: discriminator 8, market 32, bettor 32, side 1, claimed 1,
/// amount_yes 8, amount_no 8, locked_odds_milli 4. Total: 94. Only one of
/// amount_yes / amount_no is non-zero: one position per bettor per market,
/// one side. locked_odds_milli is the fixed odds locked at bet time,
/// odds x 1000, for example 2810 for 2.81x.
#[derive(BorshSerialize, BorshDeserialize, Debug, Clone, PartialEq, Eq)]
pub struct Position {
    pub discriminator: [u8; 8],
    pub market: Pubkey,
    pub bettor: Pubkey,
    pub side: u8,
    pub claimed: u8,
    pub amount_yes: u64,
    pub amount_no: u64,
    pub locked_odds_milli: u32,
}

impl Position {
    pub const DISCRIMINATOR: [u8; 8] = *b"PREDPOS\0";

    pub fn new(market: Pubkey, bettor: Pubkey, side: u8) -> Self {
        Self {
            discriminator: Self::DISCRIMINATOR,
            market,
            bettor,
            side,
            claimed: 0,
            amount_yes: 0,
            amount_no: 0,
            locked_odds_milli: 0,
        }
    }

    pub fn stake(&self) -> u64 {
        self.amount_yes.saturating_add(self.amount_no)
    }

    /// Gross payout if this position wins, house mode: stake x locked odds.
    pub fn house_payout(&self) -> u64 {
        (self.stake() as u128)
            .saturating_mul(self.locked_odds_milli as u128)
            .saturating_div(1000) as u64
    }

    pub fn is_claimed(&self) -> bool {
        self.claimed != 0
    }
}

/// One leg of a multi bet: one market, one side, odds locked at
/// placement. 38 bytes Borsh: market 32, side 1, locked odds 4,
/// result 1.
#[derive(BorshSerialize, BorshDeserialize, Debug, Clone, PartialEq, Eq)]
pub struct MultiLeg {
    pub market: Pubkey,
    pub side: u8,
    pub locked_odds_milli: u32,
    pub result: u8,
}

impl MultiLeg {
    pub fn new(market: Pubkey, side: u8, locked_odds_milli: u32) -> Self {
        Self {
            market,
            side,
            locked_odds_milli,
            result: MULTI_LEG_PENDING,
        }
    }
}

/// Multi bet (accumulator) account, 290 bytes Borsh.
///
/// One record per slip, not one position per market. It holds the
/// owner, the single stake, the locked odds for each leg, the
/// combined odds, the capped payout agreed at placement, and the
/// list of legs. Each leg points to its market, but the bet itself
/// is one record with one status: Open, Lost, Claimed, CashedOut
/// or Refunded. Placement is all or nothing, claim is one payment
/// for the whole slip, and leg results are written onto the slip
/// as markets settle.
///
/// Field sizes: discriminator 8, owner 32, stake 8,
/// combined_odds_milli 4, capped_payout 8, leg_count 1, status 1,
/// legs 6 x 38. Total: 290.
#[derive(BorshSerialize, BorshDeserialize, Debug, Clone, PartialEq, Eq)]
pub struct MultiBet {
    pub discriminator: [u8; 8],
    pub owner: Pubkey,
    pub stake: u64,
    pub combined_odds_milli: u32,
    pub capped_payout: u64,
    pub leg_count: u8,
    pub status: u8,
    pub legs: [MultiLeg; MULTI_MAX_LEGS],
}

impl MultiBet {
    pub const DISCRIMINATOR: [u8; 8] = *b"PREDMULT";

    pub fn new(
        owner: Pubkey,
        stake: u64,
        combined_odds_milli: u32,
        capped_payout: u64,
        legs: [MultiLeg; MULTI_MAX_LEGS],
        leg_count: u8,
    ) -> Self {
        Self {
            discriminator: Self::DISCRIMINATOR,
            owner,
            stake,
            combined_odds_milli,
            capped_payout,
            leg_count,
            status: MULTI_STATUS_OPEN,
            legs,
        }
    }

    pub fn is_settled(&self) -> bool {
        self.status != MULTI_STATUS_OPEN
    }

    pub fn legs(&self) -> &[MultiLeg] {
        &self.legs[..self.leg_count as usize]
    }

    /// Gross payout if the slip wins in full:
    /// the capped payout agreed at placement.
    pub fn payout(&self) -> u64 {
        self.capped_payout
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn market_borsh_size_is_343() {
        let m = Market::new(
            Pubkey::new_unique(),
            "Will SOL close above $70 by Friday?",
            DEFAULT_THRESHOLD_MICRO_USD,
            1_796_371_200,
            255,
            254,
            source_id_for_market_id(5_000_000),
        );
        let bytes = borsh::to_vec(&m).unwrap();
        assert_eq!(bytes.len(), MARKET_LEN, "Market must be 343 bytes");
        assert_eq!(m.total_yes + m.total_no, 0);
        assert_eq!(m.question_str(), "Will SOL close above $70 by Friday?");
        assert_eq!(m.settle_deadline, m.close_ts + SETTLEMENT_WINDOW_SECS);
        assert_eq!(m.grace_deadline, m.close_ts + GRACE_PERIOD_SECS);
    }

    #[test]
    fn position_borsh_size_is_94() {
        let p = Position::new(Pubkey::new_unique(), Pubkey::new_unique(), SIDE_YES);
        let bytes = borsh::to_vec(&p).unwrap();
        assert_eq!(bytes.len(), POSITION_LEN, "Position must be 94 bytes");
        assert_eq!(p.stake(), 0);
        assert!(!p.is_claimed());
        assert_eq!(p.locked_odds_milli, 0);
    }

    #[test]
    fn multi_bet_borsh_size_is_518() {
        let legs = [
            MultiLeg::new(Pubkey::new_unique(), SIDE_YES, 1810),
            MultiLeg::new(Pubkey::new_unique(), SIDE_NO, 1700),
            MultiLeg::new(Pubkey::new_unique(), SIDE_YES, 1900),
            MultiLeg::new(Pubkey::new_unique(), SIDE_YES, 0),
            MultiLeg::new(Pubkey::new_unique(), SIDE_YES, 0),
            MultiLeg::new(Pubkey::new_unique(), SIDE_YES, 0),
            MultiLeg::new(Pubkey::new_unique(), SIDE_YES, 0),
            MultiLeg::new(Pubkey::new_unique(), SIDE_YES, 0),
            MultiLeg::new(Pubkey::new_unique(), SIDE_YES, 0),
            MultiLeg::new(Pubkey::new_unique(), SIDE_YES, 0),
            MultiLeg::new(Pubkey::new_unique(), SIDE_YES, 0),
            MultiLeg::new(Pubkey::new_unique(), SIDE_YES, 0),
        ];
        let m = MultiBet::new(
            Pubkey::new_unique(),
            10_000_000,
            5814,
            58_140_000,
            legs,
            3,
        );
        let bytes = borsh::to_vec(&m).unwrap();
        assert_eq!(bytes.len(), MULTI_BET_LEN, "MultiBet must be 518 bytes");
        assert_eq!(m.legs().len(), 3);
        assert!(!m.is_settled());
        assert_eq!(m.payout(), 58_140_000);
    }

    #[test]
    fn realised_vol_sigma_storage_and_fallback() {
        let mut m = Market::new(
            Pubkey::new_unique(),
            "Will SOL close above $70 by Friday?",
            DEFAULT_THRESHOLD_MICRO_USD,
            1_796_371_200,
            255,
            254,
            source_id_for_market_id(5_000_000),
        );
        // Unset, 0, falls back to the hardcoded SOL sigma, 300 bps.
        assert_eq!(m.sigma_bps(), 0);
        assert_eq!(m.sigma_hourly_bps(), 300);
        // Stored realised vol in range wins, 143 bps (the
        // blended 25/75 vol for The review example, 5 Dec 2026).
        m.set_sigma_bps(143);
        assert_eq!(m.sigma_bps(), 143);
        assert_eq!(m.sigma_hourly_bps(), 143);
        // Out of range stored values fall back, never price wild.
        m.set_sigma_bps(49);
        assert_eq!(m.sigma_hourly_bps(), 300);
        m.set_sigma_bps(201);
        assert_eq!(m.sigma_hourly_bps(), 300);
        // Round trip through Borsh, market stays 343 bytes.
        m.set_sigma_bps(145);
        let bytes = borsh::to_vec(&m).unwrap();
        assert_eq!(bytes.len(), MARKET_LEN);
        let back = Market::try_from_slice(&bytes).unwrap();
        assert_eq!(back.sigma_bps(), 145);
        assert_eq!(back.sigma_hourly_bps(), 145);
    }

    #[test]
    fn sibling_market_ids_follow_the_keeper_epochs() {
        // Live clock 5 Dec 2026 22:32:43 WAT, unix 1796506363.
        // SOL 30m market 5998059, its siblings are the current
        // 1h, 4h and 1d markets, exactly the ids the live chain
        // check read the same evening.
        let sibs = sibling_market_ids(5_998_059, 1_796_506_363);
        assert_eq!(sibs, vec![6_499_029, 7_124_757, 8_020_792]);
        // ETH 1h market 16499029: siblings are ETH 30m, 4h, 1d.
        let sibs = sibling_market_ids(16_499_029, 1_796_506_363);
        assert_eq!(sibs, vec![15_998_059, 17_124_757, 18_020_792]);
        // BTC 4h market 27124757: siblings are BTC 30m, 1h, 1d.
        let sibs = sibling_market_ids(27_124_757, 1_796_506_363);
        assert_eq!(sibs, vec![25_998_059, 26_499_029, 28_020_792]);
        // A market id outside the house series has no siblings.
        assert!(sibling_market_ids(1_997_989, 1_796_506_363).is_empty());
        assert!(sibling_market_ids(999, 1_796_506_363).is_empty());
        // The default aggregate cap is 1500 USDC in base units.
        assert_eq!(DEFAULT_AGGREGATE_MAX_LIABILITY_BASE, 1_500_000_000);
    }

    #[test]
    fn source_id_parses() {
        assert_eq!(source_id_str(&source_id_for_market_id(5_000_000)), "SOL");
        assert_eq!(source_id_str(&source_id_for_market_id(15_000_000)), "ETH");
        assert_eq!(source_id_str(&source_id_for_market_id(25_000_000)), "BTC");
        assert_eq!(source_id_from_str("bitcoin")[0], b'b');
    }

    #[test]
    fn source_id_for_market_id_picks_eth_series() {
        // SOL series, old and house, stay SOL.
        assert_eq!(source_id_for_market_id(1998031), source_id_from_str("SOL"));
        assert_eq!(source_id_for_market_id(5998031), source_id_from_str("SOL"));
        assert_eq!(source_id_for_market_id(8020792), source_id_from_str("SOL"));
        // ETH series 11 to 18M.
        assert_eq!(source_id_for_market_id(11999999), source_id_from_str("ETH"));
        assert_eq!(source_id_for_market_id(15999999), source_id_from_str("ETH"));
        assert_eq!(source_id_for_market_id(18000000), source_id_from_str("ETH"));
        // BTC series 21 to 28M.
        assert_eq!(source_id_for_market_id(21999999), source_id_from_str("BTC"));
        assert_eq!(source_id_for_market_id(25999999), source_id_from_str("BTC"));
        assert_eq!(source_id_for_market_id(28000000), source_id_from_str("BTC"));
        // Unknown ids default to SOL, the old behaviour.
        assert_eq!(source_id_for_market_id(999), source_id_from_str("SOL"));
        // Sigma follows the source: BTC 0.008, ETH 0.010, SOL 0.030.
        assert_eq!(sigma_hourly_bps_for_source(&source_id_from_str("BTC")), 80);
        assert_eq!(sigma_hourly_bps_for_source(&source_id_from_str("ETH")), 100);
        assert_eq!(sigma_hourly_bps_for_source(&source_id_from_str("SOL")), 300);
    }

    #[test]
    fn pyth_feed_map_covers_eight_assets_only() {
        // The 8 assets the Agora trial key can read, verified per
        // feed 9 Dec 2026. Each maps to its catalog feed id.
        assert_eq!(
            feed_id_for_source_id(&source_id_from_str("BTC")),
            Some(btc_usd_feed_id())
        );
        assert_eq!(
            feed_id_for_source_id(&source_id_from_str("ETH")),
            Some(eth_usd_feed_id())
        );
        assert_eq!(
            feed_id_for_source_id(&source_id_from_str("SOL")),
            Some(sol_usd_feed_id())
        );
        assert_eq!(
            feed_id_for_source_id(&source_id_from_str("DOGE")),
            Some(doge_usd_feed_id())
        );
        assert_eq!(
            feed_id_for_source_id(&source_id_from_str("XRP")),
            Some(xrp_usd_feed_id())
        );
        assert_eq!(
            feed_id_for_source_id(&source_id_from_str("BNB")),
            Some(bnb_usd_feed_id())
        );
        assert_eq!(
            feed_id_for_source_id(&source_id_from_str("HYPE")),
            Some(hype_usd_feed_id())
        );
        assert_eq!(
            feed_id_for_source_id(&source_id_from_str("TSLA")),
            Some(tsla_usd_feed_id())
        );
        // The other 32 assets have no feed: LINK, LTC, ADA,
        // AVAX, NVDA, AAPL and the rest return None, so their
        // markets stay on the CoinGecko path.
        assert_eq!(feed_id_for_source_id(&source_id_from_str("LINK")), None);
        assert_eq!(feed_id_for_source_id(&source_id_from_str("LTC")), None);
        assert_eq!(feed_id_for_source_id(&source_id_from_str("ADA")), None);
        assert_eq!(feed_id_for_source_id(&source_id_from_str("AVAX")), None);
        assert_eq!(feed_id_for_source_id(&source_id_from_str("NVDA")), None);
        assert_eq!(feed_id_for_source_id(&source_id_from_str("AAPL")), None);
        assert_eq!(feed_id_for_source_id(&source_id_from_str("CC")), None);
        // The 8 feed ids are all distinct.
        let ids = [
            btc_usd_feed_id(),
            eth_usd_feed_id(),
            sol_usd_feed_id(),
            doge_usd_feed_id(),
            xrp_usd_feed_id(),
            bnb_usd_feed_id(),
            hype_usd_feed_id(),
            tsla_usd_feed_id(),
        ];
        for i in 0..ids.len() {
            for j in (i + 1)..ids.len() {
                assert_ne!(ids[i], ids[j]);
            }
        }
    }
}

/// Config account: the limits, stored on chain so they can change
/// without a redeploy. Created once by the keeper with
/// CreateConfig, updated with UpdateConfig. Borsh size 121 bytes.
#[derive(Debug, Clone, BorshSerialize, BorshDeserialize, PartialEq)]
pub struct Config {
    pub discriminator: [u8; 8],
    pub admin: Pubkey,
    pub keeper: Pubkey,
    pub max_payout_base: u64,
    pub max_single_stake_base: u64,
    pub max_multi_legs: u8,
    pub max_multi_stake_base: u64,
    pub aggregate_max_liability_base: u64,
    pub reserved: [u8; 32],
}

impl Config {
    pub const DISCRIMINATOR: [u8; 8] = *b"AGORACFG";
    pub fn new(admin: Pubkey, keeper: Pubkey) -> Self {
        Self {
            discriminator: Self::DISCRIMINATOR,
            admin,
            keeper,
            max_payout_base: DEFAULT_MAX_PAYOUT_BASE,
            max_single_stake_base: DEFAULT_MAX_SINGLE_STAKE_BASE,
            max_multi_legs: DEFAULT_MAX_MULTI_LEGS,
            max_multi_stake_base: DEFAULT_MAX_MULTI_STAKE_BASE,
            aggregate_max_liability_base: DEFAULT_AGGREGATE_MAX_LIABILITY_BASE,
            reserved: [0u8; 32],
        }
    }
    pub fn config_pda(program_id: &Pubkey) -> (Pubkey, u8) {
        Pubkey::find_program_address(&[CONFIG_SEED], program_id)
    }
    /// Global book cap percent, reserved[0]. 0 means not set yet,
    /// bets are refused until the admin sets it. The percent
    /// lives here on chain, never as a code constant.
    pub fn book_cap_percent(&self) -> u8 { self.reserved[0] }
    pub fn set_book_cap_percent(&mut self, v: u8) { self.reserved[0] = v; }
    /// Total outstanding promised payout, reserved[1..9], base units.
    pub fn total_liability_base(&self) -> u64 {
        u64::from_le_bytes(self.reserved[1..9].try_into().unwrap())
    }
    pub fn set_total_liability_base(&mut self, v: u64) {
        self.reserved[1..9].copy_from_slice(&v.to_le_bytes());
    }
    /// Soft skew max shift, reserved[9..11], bps of probability.
    /// 0 means unset, the soft default applies.
    pub fn skew_max_bps(&self) -> u16 {
        let v = u16::from_le_bytes(self.reserved[9..11].try_into().unwrap());
        if v == 0 { DEFAULT_SKEW_MAX_BPS } else { v }
    }
    pub fn set_skew_max_bps(&mut self, v: u16) {
        self.reserved[9..11].copy_from_slice(&v.to_le_bytes());
    }
    /// Soft skew scale, reserved[11..15], whole USDC liability
    /// at half the max shift. 0 means unset, default applies.
    pub fn skew_scale_usdc(&self) -> u32 {
        let v = u32::from_le_bytes(self.reserved[11..15].try_into().unwrap());
        if v == 0 { DEFAULT_SKEW_SCALE_USDC } else { v }
    }
    pub fn set_skew_scale_usdc(&mut self, v: u32) {
        self.reserved[11..15].copy_from_slice(&v.to_le_bytes());
    }
    fn sigma_floor_at(&self, off: usize, default: u16) -> u16 {
        let v = u16::from_le_bytes(self.reserved[off..off + 2].try_into().unwrap());
        if v == 0 { default } else { v }
    }
    /// Sigma floor for a market source id, reserved[15..25]:
    /// BTC, ETH, SOL, Tier crypto, Tier stock, u16 bps each.
    /// Stock is read from the stored source id, tokenized or
    /// bstocks, the same ids the keeper creates stock markets
    /// with, never a hardcoded asset list.
    pub fn sigma_floor_bps_for_source(&self, source_id: &[u8; 32]) -> u64 {
        let name = source_id_str(source_id);
        let v = if name == "BTC" || name == "bitcoin" {
            self.sigma_floor_at(15, DEFAULT_SIGMA_FLOOR_BTC_BPS)
        } else if name == "ETH" || name == "ethereum" {
            self.sigma_floor_at(17, DEFAULT_SIGMA_FLOOR_ETH_BPS)
        } else if name == "SOL" || name == "solana" {
            self.sigma_floor_at(19, DEFAULT_SIGMA_FLOOR_SOL_BPS)
        } else if name.contains("tokenized") || name.contains("bstocks") {
            self.sigma_floor_at(23, DEFAULT_SIGMA_FLOOR_STOCK_BPS)
        } else {
            self.sigma_floor_at(21, DEFAULT_SIGMA_FLOOR_CRYPTO_BPS)
        };
        v as u64
    }
    pub fn set_sigma_floors_bps(&mut self, btc: u16, eth: u16, sol: u16, crypto: u16, stock: u16) {
        self.reserved[15..17].copy_from_slice(&btc.to_le_bytes());
        self.reserved[17..19].copy_from_slice(&eth.to_le_bytes());
        self.reserved[19..21].copy_from_slice(&sol.to_le_bytes());
        self.reserved[21..23].copy_from_slice(&crypto.to_le_bytes());
        self.reserved[23..25].copy_from_slice(&stock.to_le_bytes());
    }
    /// Massive shift threshold, reserved[25..27], bps of
    /// combined odds movement. 0 means unset, default applies.
    pub fn massive_shift_bps(&self) -> u16 {
        let v = u16::from_le_bytes(self.reserved[25..27].try_into().unwrap());
        if v == 0 { DEFAULT_MASSIVE_SHIFT_BPS } else { v }
    }
    pub fn set_massive_shift_bps(&mut self, v: u16) {
        self.reserved[25..27].copy_from_slice(&v.to_le_bytes());
    }
    /// Effective sigma for a market: stored sigma or class
    /// fallback, raised to the config class floor. This is the
    /// one sigma every odds path prices with.
    pub fn effective_sigma_bps(&self, market: &Market) -> u64 {
        market
            .sigma_hourly_bps()
            .max(self.sigma_floor_bps_for_source(&market.source_id))
    }
}

/// Global book cap check: total promised payout plus the new
/// payout must fit inside percent of the pool balance after the
/// stake lands. Percent 0, not set, refuses. Exactly at cap fits.
pub fn book_cap_allows(total_base: u64, new_payout_base: u64, pool_after_stake_base: u64, percent: u8) -> bool {
    if percent == 0 || percent > 100 { return false; }
    let cap = (pool_after_stake_base as u128).saturating_mul(percent as u128) / 100;
    (total_base as u128).saturating_add(new_payout_base as u128) <= cap
}

/// Posted price account seed and size. One account per price
/// source id, seeds ["price", source_id], written only by the
/// keeper through PostPrice. 8 discriminator + 32 source id +
/// 8 price micro USD + 8 price timestamp + 8 posted at = 64 bytes.
pub const POSTED_PRICE_SEED: &[u8] = b"price";
pub const POSTED_PRICE_LEN: usize = 64;

/// A keeper posted price, stored on chain. The keeper fetches the
/// CoinGecko price off chain and posts it here; bets, cash outs
/// and resolves read it from this account, never from a caller
/// supplied number, so a bettor cannot price their own bet.
#[derive(Debug, Clone, BorshSerialize, BorshDeserialize, PartialEq)]
pub struct PostedPriceAccount {
    pub discriminator: [u8; 8],
    pub source_id: [u8; 32],
    pub price_micro_usd: i64,
    pub price_ts: i64,
    pub posted_at: i64,
}

impl PostedPriceAccount {
    pub const DISCRIMINATOR: [u8; 8] = *b"AGORAPRC";
    pub fn new(source_id: [u8; 32], price_micro_usd: i64, price_ts: i64, posted_at: i64) -> Self {
        Self {
            discriminator: Self::DISCRIMINATOR,
            source_id,
            price_micro_usd,
            price_ts,
            posted_at,
        }
    }
    pub fn posted_price_pda(program_id: &Pubkey, source_id: &[u8; 32]) -> (Pubkey, u8) {
        Pubkey::find_program_address(&[POSTED_PRICE_SEED, source_id], program_id)
    }
}

#[cfg(test)]
mod book_cap_tests {
    use super::*;
    #[test]
    fn book_cap_maths() {
        // percent from config value passed in, pool 10,000 USDC
        assert!(book_cap_allows(0, 7_000_000_000, 10_000_000_000, 70));
        assert!(!book_cap_allows(0, 7_000_000_001, 10_000_000_000, 70));
        assert!(book_cap_allows(6_999_000_000, 1_000_000, 10_000_000_000, 70));
        assert!(!book_cap_allows(7_000_000_000, 1, 10_000_000_000, 70));
        assert!(!book_cap_allows(0, 1, 10_000_000_000, 0));
        assert!(!book_cap_allows(0, 1, 10_000_000_000, 101));
        // pool growth raises cap, no hardcoded amount
        assert!(book_cap_allows(7_000_000_000, 1_000_000_000, 12_000_000_000, 70));
    }
    #[test]
    fn config_reserved_book_fields_round_trip() {
        let mut c = Config::new(Pubkey::new_unique(), Pubkey::new_unique());
        assert_eq!(c.book_cap_percent(), 0);
        c.set_book_cap_percent(70);
        c.set_total_liability_base(1_843_559_368);
        let bytes = borsh::to_vec(&c).unwrap();
        assert_eq!(bytes.len(), CONFIG_LEN);
        let back = Config::try_from_slice(&bytes).unwrap();
        assert_eq!(back.book_cap_percent(), 70);
        assert_eq!(back.total_liability_base(), 1_843_559_368);
        // Skew unset reads soft defaults, set values round trip
        // without disturbing book cap fields.
        assert_eq!(back.skew_max_bps(), DEFAULT_SKEW_MAX_BPS);
        assert_eq!(back.skew_scale_usdc(), DEFAULT_SKEW_SCALE_USDC);
        let mut c2 = back.clone();
        c2.set_skew_max_bps(600);
        c2.set_skew_scale_usdc(200);
        let back2 = Config::try_from_slice(&borsh::to_vec(&c2).unwrap()).unwrap();
        assert_eq!(back2.skew_max_bps(), 600);
        assert_eq!(back2.skew_scale_usdc(), 200);
        assert_eq!(back2.book_cap_percent(), 70);
        assert_eq!(back2.total_liability_base(), 1_843_559_368);
        // Sigma floors unset read calmer defaults per class,
        // set values round trip, book fields untouched.
        assert_eq!(back2.sigma_floor_bps_for_source(&source_id_from_str("bitcoin")), 120);
        assert_eq!(back2.sigma_floor_bps_for_source(&source_id_from_str("ethereum")), 150);
        assert_eq!(back2.sigma_floor_bps_for_source(&source_id_from_str("solana")), 450);
        assert_eq!(back2.sigma_floor_bps_for_source(&source_id_from_str("dogecoin")), 225);
        assert_eq!(back2.sigma_floor_bps_for_source(&source_id_from_str("apple-tokenized-stock")), 90);
        assert_eq!(back2.massive_shift_bps(), DEFAULT_MASSIVE_SHIFT_BPS);
        let mut c3 = back2.clone();
        c3.set_sigma_floors_bps(120, 150, 450, 225, 90);
        c3.set_massive_shift_bps(2500);
        let back3 = Config::try_from_slice(&borsh::to_vec(&c3).unwrap()).unwrap();
        assert_eq!(back3.sigma_floor_bps_for_source(&source_id_from_str("dogecoin")), 225);
        assert_eq!(back3.massive_shift_bps(), 2500);
        assert_eq!(back3.book_cap_percent(), 70);
        // Effective sigma: stored 150 crypto raised to floor
        // 225, stored 200 stock raised to 90 floor stays 200.
        let mut m = Market::new(Pubkey::new_unique(), "q", 1, 1, 1, 1, source_id_from_str("dogecoin"));
        m.set_sigma_bps(150);
        assert_eq!(back3.effective_sigma_bps(&m), 225);
        let mut ms = Market::new(Pubkey::new_unique(), "q", 1, 1, 1, 1, source_id_from_str("apple-tokenized-stock"));
        ms.set_sigma_bps(60);
        assert_eq!(back3.effective_sigma_bps(&ms), 90);
    }
}
