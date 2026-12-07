//! Account layouts, seeds and verified constants.
//!
//! Layouts are sized to the spec: Market is 343 bytes, Position is 94 bytes
//! (Borsh serialised size, no padding, fixed-size fields only).
//!
//! Verified live on Solana devnet 4 Dec 2026 (see SPEC.md):
//! - devnet USDC mint 4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU, 6 decimals,
//!   owned by the SPL Token program.
//! - Pyth Core receiver rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ
//!   (same address on mainnet and devnet, docs.pyth.network contract-addresses).
//! - SOL/USD feed id ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d,
//!   sponsored push-feed account 7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE,
//!   read live on devnet: owner = receiver, Full verification, price
//!   $66.75567025, confidence $0.0316 (0.047%), publish time 2026-12-04 08:07:54 UTC.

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

/// Pyth Core receiver program (Pyth Core, post 26 Aug 2026 upgrade).
/// Same address on Solana mainnet and devnet.
pub const PYTH_RECEIVER_PROGRAM_ID: &str = "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ";

pub fn pyth_receiver_program_id() -> Pubkey {
    Pubkey::from_str(PYTH_RECEIVER_PROGRAM_ID).expect("pyth receiver id is a valid pubkey")
}

/// Pyth SOL/USD price feed id (32 bytes, hex).
pub const SOL_USD_FEED_ID_HEX: &str =
    "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";

pub fn sol_usd_feed_id() -> [u8; 32] {
    feed_id_from_hex(SOL_USD_FEED_ID_HEX)
}

/// Pyth ETH/USD price feed id (32 bytes, hex).
/// Verified 5 Dec 2026 through the Pyth price feed ids list
/// (Hermes and the Pyth docs both list it) and live on devnet,
/// see the Step 0 check in RUN_LOG.md.
pub const ETH_USD_FEED_ID_HEX: &str =
    "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace";

pub fn eth_usd_feed_id() -> [u8; 32] {
    feed_id_from_hex(ETH_USD_FEED_ID_HEX)
}

/// Pyth BTC/USD price feed id (32 bytes, hex).
/// Verified live on devnet 5 Dec 2026, Step 0: the same PDA
/// derivation reproduces the known SOL and ETH accounts exactly,
/// and the BTC account is owned by the receiver, holds the BTC
/// feed id, is Fully verified, and priced BTC at $43746.95,
/// 47 seconds old at the check, confidence 0.08 percent.
pub const BTC_USD_FEED_ID_HEX: &str =
    "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43";

pub fn btc_usd_feed_id() -> [u8; 32] {
    feed_id_from_hex(BTC_USD_FEED_ID_HEX)
}

fn feed_id_from_hex(hex: &str) -> [u8; 32] {
    let mut out = [0u8; 32];
    for (i, chunk) in hex.as_bytes().chunks(2).enumerate() {
        let s = std::str::from_utf8(chunk).expect("feed id is ascii hex");
        out[i] = u8::from_str_radix(s, 16).expect("feed id is hex");
    }
    out
}

/// The feed id a market id belongs to. Market ids are base +
/// epoch, and the base is the asset identity: SOL series use
/// bases 5000000 to 8000000, ETH series use bases 15000000 to
/// 18000000, BTC series use bases 25000000 to 28000000. The feed id
/// is stored on the market at creation, and every price check
/// after that reads it from the market, never from a fixed
/// value, so this mapping only runs once, at creation. Unknown
/// ids default to SOL, which is the old behaviour, so old
/// markets and tests keep working.
pub fn feed_id_for_market_id(id: u64) -> [u8; 32] {
    if (21_000_000..=28_999_999).contains(&id) {
        btc_usd_feed_id()
    } else if (11_000_000..=18_999_999).contains(&id) {
        eth_usd_feed_id()
    } else {
        sol_usd_feed_id()
    }
}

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
pub fn sigma_hourly_bps_for_feed(feed_id: &[u8; 32]) -> u64 {
    if *feed_id == btc_usd_feed_id() {
        80
    } else if *feed_id == eth_usd_feed_id() {
        100
    } else {
        HOUSE_SIGMA_HOURLY_BPS
    }
}

/// Sponsored Pyth push-feed account for SOL/USD on Solana devnet.
/// Owned by the Pyth receiver, continuously updated by Pyth's crank.
/// The program does NOT hard-require this address: resolve takes any
/// PriceUpdateV2 account and checks owner, feed id, verification and
/// confidence itself. This constant is the convenient default for clients.
pub const SOL_USD_PUSH_FEED_ACCOUNT_DEVNET: &str =
    "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE";

/// Sponsored Pyth push-feed account for ETH/USD on Solana devnet,
/// shard 1. Shard 0, 42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC,
/// stalled 5 Dec 2026, last publish 17:20:32 WAT, price
/// $1289.58599899, about 4h45m stale, so ETH markets could not
/// settle on it. Shard 1 holds the same ETH feed id, Fully
/// verified, publishing live at the switch, see RUN_LOG.md.
/// Shard 1 publishes slowly and irregularly, gaps over 300
/// seconds seen live, so ETH closes still often miss the 90
/// second pin window: this switch is a partial fix, not a full
/// fix. Derived with Pyth's own SDK rule, seeds [shard u16 LE,
/// feed id], program pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT.
pub const ETH_USD_PUSH_FEED_ACCOUNT_DEVNET: &str =
    "4Ruku1Seg5iaUQT9pQmbfR9RB1r4iYWmiZhrh9A2idwo";

/// Sponsored Pyth push-feed account for BTC/USD on Solana devnet,
/// shard 0. Same derivation rule as SOL and ETH, verified live
/// on devnet 5 Dec 2026, Step 0: the same derivation reproduces
/// the known SOL and ETH accounts exactly, and the BTC account
/// is owned by the receiver, holds the BTC feed id, is Fully
/// verified, and priced BTC at $43746.95, 47 seconds old at the
/// check, confidence 0.08 percent.
pub const BTC_USD_PUSH_FEED_ACCOUNT_DEVNET: &str =
    "4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo";

/// Settlement window after close during which Resolve may be
/// called: 10 minutes. The settlement price itself is the
/// first Pyth update at or after close, see
/// validate_settlement_price in oracle.rs. There is no
/// per-feed pin any more: the time-bound pin, 90 seconds for
/// SOL and BTC, 360 for ETH, was removed 6 Dec 2026 with the
/// pull route, because it let the settlement price land up to
/// 6 minutes after close on ETH. SETTLE_PIN_SECS,
/// SETTLE_PIN_SECS_ETH and settle_pin_secs_for_feed are gone,
/// do not re-add them.
pub const SETTLEMENT_WINDOW_SECS: i64 = 600;
/// Grace period after close: 7 days. After it, anyone may cancel the market.
pub const GRACE_PERIOD_SECS: i64 = 7 * 24 * 60 * 60;
/// Oracle confidence limit: 1% of price (100 basis points).
pub const MAX_CONF_BPS: u64 = 100;
/// Oracle price must not be older than this many seconds versus the clock
/// when resolve is called (the settlement-window check is stricter).
pub const MAX_ORACLE_AGE_SECS: i64 = 600;
/// Cash out v3, 5 Dec 2026: a cash out is priced on a live Pyth
/// price, so its price must be much fresher than the 600 second
/// resolve limit. 120 seconds, per asset, not global: the ETH
/// push feed went 246 seconds between publishes on 5 Dec 2026
/// while SOL and BTC kept updating, and that stale price plus
/// the jump after it made a multi cash out preview wrong by
/// 68 percent. Live ages seen the same day: SOL 18 to 43
/// seconds, BTC 47 seconds, ETH 103 seconds, all inside 120.
/// A price older than this pauses cash out, it never prices
/// on a stale figure. The frontend already treats a Pyth age
/// of 120 seconds or more as stale in pyth.ts, same limit.
pub const MAX_CASHOUT_PRICE_AGE_SECS: i64 = 120;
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
/// say so: the ONLY safety is a 100 USDC payout cap per bet and
/// per slip, no matter the stake and the odds, like Sporty. There
/// is no per market net liability cap and no per market total
/// stakes cap any more: a 5 USDC bet at 50.00x pays 250 USDC gross,
/// so it pays 100 USDC capped, not 250. The pool must still cover
/// the capped payout, that is the only other check. Fix 3, 5 Dec
/// 2026, adds one more layer on top, not per market: the aggregate
/// exposure cap, AGGREGATE_MAX_LIABILITY_BASE, 150 USDC per asset
/// per direction across all four open markets of that asset.
/// The 100 USDC cap is still the only per bet safety, the
/// aggregate cap is the only per asset safety.
pub const HOUSE_MAX_BET_BASE: u64 = 5_000_000; // 5 USDC
pub const HOUSE_MAX_BET_LAST_MIN_BASE: u64 = 1_000_000; // 1 USDC, last 60s
pub const HOUSE_LAST_MIN_SECS: i64 = 60;
pub const HOUSE_MAX_PAYOUT_BASE: u64 = 100_000_000; // 100 USDC, the only safety
pub const HOUSE_MIN_ODDS_MILLI: u32 = 1010; // 1.01x
pub const HOUSE_MAX_ODDS_MILLI: u32 = 50_000; // 50.00x
pub const HOUSE_OVERROUND_BPS: u64 = 10500; // 1.05x, 5 percent margin
pub const HOUSE_SIGMA_HOURLY_BPS: u64 = 300; // 3.0 percent per hour, x10000, cash out v2 5 Dec 2026, was 150
pub const HOUSE_SKEW_WEIGHT_BPS: u64 = 3500; // 0.35, x10000, inventory skew fix 2, 5 Dec 2026: replaces the 0.05 stake flow weight
pub const HOUSE_SKEW_SCALE_BASE: u64 = 50_000_000; // 50 USDC, inventory skew saturation: liability of 50 USDC reaches half the max shift
pub const HOUSE_CASHOUT_FEE_BPS: u64 = 500; // 5 percent house cut on cash out

/// Aggregate exposure cap, fix 3, 5 Dec 2026: total capped
/// payout owed on one side of one asset, summed across all four
/// open markets of that asset (30m, 1h, 4h, 1d), at most 150
/// USDC. SOL 30m, 1h, 4h and 1d are one directional bet, same
/// for ETH and BTC, so a pile on across durations must be
/// capped as one book, not four separate ones. 150 USDC is
/// about 11 percent of the payout pool, 1357.84 USDC at 22:05
/// WAT 5 Dec 2026, so the worst case, all three assets paying
/// the cap on the winning side at once, is 450 USDC, a third
/// of the pool, and the pool keeps about 908 USDC after it.
/// The recorded pile on, 12 bettors on one market, owed 89.46
/// USDC on that market and lost 29.46 USDC if Yes won, so the
/// same pile on across four durations would owe 357.84 USDC
/// and lose 117.84 USDC per asset: the cap binds well before
/// that pile on completes. The live SOL book already owes 84
/// USDC on Yes, so a 100 USDC cap would block normal betting
/// at once, and a 200 USDC cap would let the worst case reach
/// 600 USDC, 44 percent of the pool. 150 sits between them.
/// When the cap binds, the bet is refused, the market stays
/// open for bets on the other side. The cap is a fixed USDC
/// number, not a fraction of the pool balance, so the program
/// and the frontend agree on it exactly with no pool read race.
/// The per bet 100 USDC payout cap still applies on top.
pub const AGGREGATE_MAX_LIABILITY_BASE: u64 = 150_000_000; // 150 USDC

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
/// 100 USDC per slip. The 100 USDC cap is per slip, it is not
/// the pool target: the payout pool has no target, keep claiming
/// devnet USDC from the Circle faucet and sending it to the
/// pool until Superfly says stop.
pub const MULTI_SEED: &[u8] = b"multi";
pub const MULTI_MAX_LEGS: usize = 6;
pub const MULTI_MIN_LEGS: usize = 2;
pub const MULTI_MIN_STAKE_BASE: u64 = 1_000_000; // 1 USDC
pub const MULTI_MAX_STAKE_BASE: u64 = 50_000_000; // 50 USDC per slip
pub const MULTI_MAX_PAYOUT_BASE: u64 = 100_000_000; // 100 USDC max payout
pub const MULTI_MAX_COMBINED_ODDS_MILLI: u32 = 1_000_000; // 1000x, display cap
/// Borsh size of a MultiBet account: 62 byte header + 6 legs of 38 bytes.
pub const MULTI_BET_LEN: usize = 290;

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
/// feed_id 32, close_ts 8, settle_deadline 8, grace_deadline 8,
/// total_yes 8, total_no 8, total_claimed 8, status 1, winning_side 1,
/// resolved_price_micro 8, resolved_at 8, market_bump 1, vault_bump 1,
/// reserved 35. Total: 343.
#[derive(BorshSerialize, BorshDeserialize, Debug, Clone, PartialEq, Eq)]
pub struct Market {
    pub discriminator: [u8; 8],
    pub creator: Pubkey,
    pub question: [u8; MAX_QUESTION_LEN],
    pub threshold_micro_usd: u64,
    pub feed_id: [u8; 32],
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
        feed_id: [u8; 32],
    ) -> Self {
        let mut q = [0u8; MAX_QUESTION_LEN];
        q[..question.len()].copy_from_slice(question.as_bytes());
        Self {
            discriminator: Self::DISCRIMINATOR,
            creator,
            question: q,
            threshold_micro_usd,
            feed_id,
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
    /// This is the capped payout owed, at most 100 USDC per bet, so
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
            sigma_hourly_bps_for_feed(&self.feed_id)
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
            sol_usd_feed_id(),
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
    fn multi_bet_borsh_size_is_290() {
        let legs = [
            MultiLeg::new(Pubkey::new_unique(), SIDE_YES, 1810),
            MultiLeg::new(Pubkey::new_unique(), SIDE_NO, 1700),
            MultiLeg::new(Pubkey::new_unique(), SIDE_YES, 1900),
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
        assert_eq!(bytes.len(), MULTI_BET_LEN, "MultiBet must be 290 bytes");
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
            sol_usd_feed_id(),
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
        // The cap constant is 150 USDC in base units.
        assert_eq!(AGGREGATE_MAX_LIABILITY_BASE, 150_000_000);
    }

    #[test]
    fn feed_id_parses() {
        assert_eq!(sol_usd_feed_id()[0], 0xef);
        assert_eq!(sol_usd_feed_id()[31], 0x6d);
        assert_eq!(eth_usd_feed_id()[0], 0xff);
        assert_eq!(eth_usd_feed_id()[31], 0xce);
        assert_eq!(btc_usd_feed_id()[0], 0xe6);
        assert_eq!(btc_usd_feed_id()[31], 0x43);
    }

    #[test]
    fn feed_id_for_market_id_picks_eth_series() {
        // SOL series, old and house, stay SOL.
        assert_eq!(feed_id_for_market_id(1998031), sol_usd_feed_id());
        assert_eq!(feed_id_for_market_id(5998031), sol_usd_feed_id());
        assert_eq!(feed_id_for_market_id(8020792), sol_usd_feed_id());
        // ETH series 11 to 18M.
        assert_eq!(feed_id_for_market_id(11999999), eth_usd_feed_id());
        assert_eq!(feed_id_for_market_id(15999999), eth_usd_feed_id());
        assert_eq!(feed_id_for_market_id(18000000), eth_usd_feed_id());
        // BTC series 21 to 28M.
        assert_eq!(feed_id_for_market_id(21999999), btc_usd_feed_id());
        assert_eq!(feed_id_for_market_id(25999999), btc_usd_feed_id());
        assert_eq!(feed_id_for_market_id(28000000), btc_usd_feed_id());
        // Unknown ids default to SOL, the old behaviour.
        assert_eq!(feed_id_for_market_id(999), sol_usd_feed_id());
        // Sigma follows the feed: BTC 0.008, ETH 0.010, SOL 0.030.
        assert_eq!(sigma_hourly_bps_for_feed(&btc_usd_feed_id()), 80);
        assert_eq!(sigma_hourly_bps_for_feed(&eth_usd_feed_id()), 100);
        assert_eq!(sigma_hourly_bps_for_feed(&sol_usd_feed_id()), 300);
    }
}
