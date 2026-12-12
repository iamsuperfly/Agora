//! Account layouts, seeds, constants and pool maths.
//!
//! Layouts are fixed-size Borsh, no padding. The frontend and the
//! keeper decode these accounts manually, so every field offset
//! is documented below and must not move once markets exist.
//! Spare room lives in the reserved tail of each account.

use borsh::{BorshDeserialize, BorshSerialize};
use solana_program::pubkey::Pubkey;
use std::str::FromStr;

pub const MARKET_SEED: &[u8] = b"t2market";
pub const VAULT_SEED: &[u8] = b"t2vault";
pub const POSITION_SEED: &[u8] = b"t2position";
pub const SEED_VAULT_SEED: &[u8] = b"t2seedvault";
pub const CONFIG_SEED: &[u8] = b"t2config";

/// Borsh size of a Market account. See the offset table below.
pub const MARKET_LEN: usize = 220;
/// Borsh size of a Position account. See the offset table below.
pub const POSITION_LEN: usize = 104;
/// Borsh size of the Config account. See the offset table below.
pub const CONFIG_LEN: usize = 153;
/// Config size before series durations were appended. Old
/// accounts are migrated by SetRecorderGrace or
/// SetSeriesDurations realloc.
pub const CONFIG_LEN_V2: usize = 121;
/// Config size before recorder and grace were added. Old
/// accounts are migrated by SetRecorderGrace realloc.
pub const CONFIG_LEN_V1: usize = 97;

/// Devnet USDC mint (Circle), 6 decimals.
pub const USDC_MINT_DEVNET: &str = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
/// Mainnet USDC mint (Circle), 6 decimals. Both mints are
/// accepted so the same program works on devnet now and mainnet
/// later without a redeploy. A market vault is created against
/// whichever mint the creator passes, and every later transfer
/// checks the token account mint, so the two can never mix
/// inside one market.
pub const USDC_MINT_MAINNET: &str = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

pub fn usdc_mint_devnet() -> Pubkey {
    Pubkey::from_str(USDC_MINT_DEVNET).expect("devnet USDC mint is a valid pubkey")
}

pub fn usdc_mint_mainnet() -> Pubkey {
    Pubkey::from_str(USDC_MINT_MAINNET).expect("mainnet USDC mint is a valid pubkey")
}

pub fn is_accepted_usdc_mint(mint: &Pubkey) -> bool {
    *mint == usdc_mint_devnet() || *mint == usdc_mint_mainnet()
}

/// Keeper and house wallet: the only account allowed to init and
/// fund the seed vault, resolve and void markets, and the wallet
/// creator fees are paid to. Same wallet as Tier 1.
pub const KEEPER_PUBKEY_STR: &str = "H9WXQz3gKVg2SPWRvyHYtwogVSRRh3tVvFkvLDey78J9";

pub fn keeper_pubkey() -> Pubkey {
    Pubkey::from_str(KEEPER_PUBKEY_STR).expect("keeper pubkey is a valid pubkey")
}

/// Bet limits per bet, USDC base units (6 decimals): 1 to 50
/// USDC. Repeat bets are allowed, so these bound one bet, not
/// one wallet's total.
pub const MIN_BET_BASE: u64 = 1_000_000;
pub const MAX_BET_BASE: u64 = 50_000_000;

/// Pool fee taken at resolve, basis points of the whole pool:
/// 200 total, 150 to the house, 50 to the creator. No fee on a
/// void market.
pub const HOUSE_FEE_BPS: u64 = 150;
pub const CREATOR_FEE_BPS: u64 = 50;
pub const BPS_DENOMINATOR: u64 = 10_000;

/// Market status.
pub const STATUS_OPEN: u8 = 0;
pub const STATUS_RESOLVED: u8 = 1;
pub const STATUS_VOID: u8 = 2;

/// Bet side. Winning side 0 means not settled yet.
pub const SIDE_NONE: u8 = 0;
pub const SIDE_YES: u8 = 1;
pub const SIDE_NO: u8 = 2;

/// Market account, 220 bytes Borsh.
///
/// Offset table (all integers little endian):
///   0    discriminator      [u8; 8]   "AGT2MKT\0"
///   8    creator            Pubkey
///   40   token_mint         Pubkey    the memecoin mint
///   72   coingecko_id       [u8; 32]  zero padded CoinGecko id
///   104  start_price_micro_usd  u64   live price at creation
///   112  close_price_micro_usd  u64   0 until resolved
///   120  created_ts         i64
///   128  close_ts           i64       next epoch boundary for
///                                     the config duration,
///                                     rolled one duration
///                                     when under 300 seconds
///                                     would remain
///   136  seed_base          u64       house seed, USDC base units
///   144  yes_total          u64       includes the Yes seed half
///   152  no_total           u64       includes the No seed half
///   160  distributable_base u64       pool after fees, set at resolve
///   168  resolved_ts        i64       0 until resolved or void
///   176  market_id          u64
///   184  status             u8        0 open, 1 resolved, 2 void
///   185  winning_side       u8        0 none, 1 yes, 2 no
///   186  bump               u8        market PDA bump
///   187  vault_bump         u8        vault PDA bump
///   188  reserved           [u8; 32]  [0..8] start_price_ts
///                                     i64, [8..16]
///                                     close_price_ts i64,
///                                     [16..24]
///                                     sell_residual_base
///                                     i64, [24] void pool
///                                     recorded flag, rest
///                                     zero. Markets created
///                                     before price
///                                     timestamps existed
///                                     read zero for both.
/// Total: 220.
#[derive(BorshSerialize, BorshDeserialize, Debug, Clone, PartialEq, Eq)]
pub struct Market {
    pub discriminator: [u8; 8],
    pub creator: Pubkey,
    pub token_mint: Pubkey,
    pub coingecko_id: [u8; 32],
    pub start_price_micro_usd: u64,
    pub close_price_micro_usd: u64,
    pub created_ts: i64,
    pub close_ts: i64,
    pub seed_base: u64,
    pub yes_total: u64,
    pub no_total: u64,
    pub distributable_base: u64,
    pub resolved_ts: i64,
    pub market_id: u64,
    pub status: u8,
    pub winning_side: u8,
    pub bump: u8,
    pub vault_bump: u8,
    pub reserved: [u8; 32],
}

impl Market {
    pub const DISCRIMINATOR: [u8; 8] = *b"AGT2MKT\0";

    pub fn market_pda(program_id: &Pubkey, market_id: u64) -> (Pubkey, u8) {
        Pubkey::find_program_address(
            &[MARKET_SEED, &market_id.to_le_bytes()],
            program_id,
        )
    }

    pub fn vault_pda(program_id: &Pubkey, market: &Pubkey) -> (Pubkey, u8) {
        Pubkey::find_program_address(&[VAULT_SEED, market.as_ref()], program_id)
    }

    pub fn pool_base(&self) -> u64 {
        self.yes_total.saturating_add(self.no_total)
    }

    /// Unix time of the start price, stored in reserved
    /// [0..8]. Zero on markets created before this field
    /// existed, which means unknown, never a real price time.
    pub fn start_price_ts(&self) -> i64 {
        i64::from_le_bytes(self.reserved[0..8].try_into().unwrap())
    }

    pub fn set_start_price_ts(&mut self, price_ts: i64) {
        self.reserved[0..8].copy_from_slice(&price_ts.to_le_bytes());
    }

    /// Unix time of the close price, stored in reserved
    /// [8..16]. Zero until resolved, and zero on markets
    /// resolved before this field existed.
    pub fn close_price_ts(&self) -> i64 {
        i64::from_le_bytes(self.reserved[8..16].try_into().unwrap())
    }

    pub fn set_close_price_ts(&mut self, price_ts: i64) {
        self.reserved[8..16].copy_from_slice(&price_ts.to_le_bytes());
    }

    /// Vault balance minus remaining stake totals, stored in
    /// reserved [16..24]. A sell burns stake s and pays q, so
    /// the residual moves by s - q: a discount sell leaves
    /// money in the vault for the remaining pool, a premium
    /// sell takes money out ahead of resolve. Resolve and
    /// void settle from the actual vault, never from stake
    /// totals alone, so this residual is the bridge between
    /// claim weights (totals) and money held (vault). Zero
    /// on markets with no sell since this field existed;
    /// resolve and void read the vault itself, so legacy
    /// sells are captured there even with a zero residual.
    pub fn sell_residual_base(&self) -> i64 {
        i64::from_le_bytes(self.reserved[16..24].try_into().unwrap())
    }

    pub fn set_sell_residual_base(&mut self, residual_base: i64) {
        self.reserved[16..24].copy_from_slice(&residual_base.to_le_bytes());
    }

    /// True once Void has recorded the actual vault balance
    /// in distributable_base. The flag separates a recorded
    /// zero vault from a legacy void market that never
    /// recorded its pool, which claims by stake totals.
    pub fn void_pool_recorded(&self) -> bool {
        self.reserved[24] != 0
    }

    pub fn set_void_pool_recorded(&mut self) {
        self.reserved[24] = 1;
    }

    /// True once sell_residual_base is tracked. Before that,
    /// a legacy market adopts residual = vault - totals at
    /// its first sell, resolve or void. After that, donations
    /// to the vault do not enter the residual, so a donation
    /// cannot raise the sell cap and be extracted by a
    /// seller; it is captured for remaining holders at
    /// resolve or void instead.
    pub fn sell_accounting_tracked(&self) -> bool {
        self.reserved[25] != 0
    }

    pub fn set_sell_accounting_tracked(&mut self) {
        self.reserved[25] = 1;
    }

    pub fn winning_total(&self) -> u64 {
        if self.winning_side == SIDE_YES {
            self.yes_total
        } else {
            self.no_total
        }
    }
}

/// Position account, 104 bytes Borsh. One per bettor per market.
/// Both sides can be non-zero: repeat bets and betting both
/// sides are allowed. The house seed sits in a position owned by
/// the house wallet, so it settles through the same claim maths
/// as every bettor.
///
/// Offset table (all integers little endian):
///   0    discriminator  [u8; 8]  "AGT2POS\0"
///   8    bettor         Pubkey
///   40   market         Pubkey
///   72   yes_amount     u64
///   80   no_amount      u64
///   88   claimed        u8       0 or 1
///   89   bump           u8       position PDA bump
///   90   reserved       [u8; 14]
/// Total: 104.
#[derive(BorshSerialize, BorshDeserialize, Debug, Clone, PartialEq, Eq)]
pub struct Position {
    pub discriminator: [u8; 8],
    pub bettor: Pubkey,
    pub market: Pubkey,
    pub yes_amount: u64,
    pub no_amount: u64,
    pub claimed: u8,
    pub bump: u8,
    pub reserved: [u8; 14],
}

impl Position {
    pub const DISCRIMINATOR: [u8; 8] = *b"AGT2POS\0";

    pub fn new(bettor: Pubkey, market: Pubkey, bump: u8) -> Self {
        Self {
            discriminator: Self::DISCRIMINATOR,
            bettor,
            market,
            yes_amount: 0,
            no_amount: 0,
            claimed: 0,
            bump,
            reserved: [0u8; 14],
        }
    }

    pub fn position_pda(
        program_id: &Pubkey,
        market: &Pubkey,
        bettor: &Pubkey,
    ) -> (Pubkey, u8) {
        Pubkey::find_program_address(
            &[POSITION_SEED, market.as_ref(), bettor.as_ref()],
            program_id,
        )
    }

    pub fn amount_on(&self, side: u8) -> u64 {
        if side == SIDE_YES {
            self.yes_amount
        } else {
            self.no_amount
        }
    }
}


/// Config account, 153 bytes Borsh. One per program, PDA seeds
/// ["t2config"]. Holds the creator fee, the house seed amount,
/// the market duration, the permissionless void grace window,
/// the recorder pubkey and the four series durations so
/// CreateMarket, CreateSeriesMarket and Void read them from
/// chain state set by the admin, never from the caller and
/// never from hardcoded constants that rot when the SOL price
/// moves or testing needs a short market. The keeper updates
/// values through UpdateConfig, SetRecorderGrace and
/// SetSeriesDurations. Accounts created before recorder and
/// grace existed are 97 bytes, accounts created before series
/// durations existed are 121 bytes; SetRecorderGrace and
/// SetSeriesDurations realloc either to 153.
///
/// Offset table (all integers little endian):
///   0    discriminator          [u8; 8]  "AGT2CFG\0"
///   8    admin                  Pubkey   keeper wallet
///   40   creator_fee_lamports   u64      SOL fee per creation
///   48   seed_base              u64      house seed, USDC base
///   56   duration_secs          i64      market length, seconds
///   64   bump                   u8       config PDA bump
///   65   void_grace_secs        i64      anyone can void after
///                                        close plus this
///   73   recorder               Pubkey   must co-sign creation
///   105  reserved               [u8; 16]  seed cap: [0] cap
///                                        percent, [1..9]
///                                        outstanding seed
///                                        base u64; sell
///                                        shares: [9..11]
///                                        sell fee bps u16,
///                                        [11..13] sigma
///                                        bps per hour u16,
///                                        rest zero
///   121  series_durations       [i64; 4] series leg lengths,
///                                        seconds, shortest
///                                        first; all zero
///                                        until the admin sets
///                                        them, and series
///                                        creation fails
///                                        closed while zero
/// Total: 153.
#[derive(BorshSerialize, BorshDeserialize, Debug, Clone, PartialEq, Eq)]
pub struct Config {
    pub discriminator: [u8; 8],
    pub admin: Pubkey,
    pub creator_fee_lamports: u64,
    pub seed_base: u64,
    pub duration_secs: i64,
    pub bump: u8,
    pub void_grace_secs: i64,
    pub recorder: Pubkey,
    pub reserved: [u8; 16],
    pub series_durations: [i64; 4],
}

impl Config {
    pub const DISCRIMINATOR: [u8; 8] = *b"AGT2CFG\0";

    pub fn new(
        admin: Pubkey,
        creator_fee_lamports: u64,
        seed_base: u64,
        duration_secs: i64,
        bump: u8,
        void_grace_secs: i64,
        recorder: Pubkey,
        series_durations: [i64; 4],
    ) -> Self {
        Self {
            discriminator: Self::DISCRIMINATOR,
            admin,
            creator_fee_lamports,
            seed_base,
            duration_secs,
            bump,
            void_grace_secs,
            recorder,
            reserved: [0u8; 16],
            series_durations,
        }
    }

    pub fn config_pda(program_id: &Pubkey) -> (Pubkey, u8) {
        Pubkey::find_program_address(&[CONFIG_SEED], program_id)
    }

    /// Apply an admin update. A value of 0 keeps the current
    /// value, same convention as the Tier 1 config, so the
    /// keeper can move one value without restating the others.
    /// Values can therefore never be set back to zero.
    pub fn apply_update(
        &mut self,
        creator_fee_lamports: u64,
        seed_base: u64,
        duration_secs: i64,
    ) {
        if creator_fee_lamports != 0 {
            self.creator_fee_lamports = creator_fee_lamports;
        }
        if seed_base != 0 {
            self.seed_base = seed_base;
        }
        if duration_secs != 0 {
            self.duration_secs = duration_secs;
        }
    }
}

/// Who may void an open market. The keeper may void at any
/// time (rug, dead feed). Anyone else may void only once the
/// market is past close plus the grace window held in config,
/// so a market the keeper never settles can never lock bettor
/// funds. A grace of zero or less means permissionless void
/// is not configured yet and strangers can never void.
pub fn void_allowed(now_ts: i64, close_ts: i64, void_grace_secs: i64, is_keeper: bool) -> bool {
    if is_keeper {
        return true;
    }
    if void_grace_secs <= 0 {
        return false;
    }
    match close_ts.checked_add(void_grace_secs) {
        Some(deadline) => now_ts >= deadline,
        None => false,
    }
}

/// Recorder gate for CreateMarket: the recorder held in config
/// must be set, must be the account passed, and must have
/// signed. The API co-signs only after the token checks pass,
/// so a market created by calling the program directly, with
/// no recorder signature, cannot exist.
pub fn recorder_authorized(config_recorder: &Pubkey, signer: &Pubkey, is_signer: bool) -> bool {
    *config_recorder != Pubkey::default() && is_signer && signer == config_recorder
}

/// Duration for one series leg, picked by index from the four
/// durations held in config. None when the index is out of
/// range or the selected duration is not positive, so series
/// creation fails closed until the admin sets the durations.
pub fn series_duration(series_durations: &[i64; 4], duration_index: u8) -> Option<i64> {
    let duration = *series_durations.get(duration_index as usize)?;
    if duration <= 0 {
        return None;
    }
    Some(duration)
}

/// Smallest time a new market may have left before its
/// aligned close. A creation landing closer than this to the
/// next boundary rolls to the boundary after it, so no leg
/// opens with under five minutes to bet.
pub const MIN_CLOSE_REMAINING_SECS: i64 = 300;
/// Start price time window at creation, relative to the chain
/// clock time stored as created_ts: at most 300 seconds old
/// and at most 60 seconds ahead. The future allowance covers
/// the chain clock sitting behind wall time. The recorder
/// co-signature attests the price and this time together.
pub const START_PRICE_TS_MAX_AGE_SECS: i64 = 300;
pub const START_PRICE_TS_MAX_FUTURE_SECS: i64 = 60;
/// Close price time window at resolve: the first chart point
/// at or after close_ts, no more than 300 seconds after it,
/// and no more than 60 seconds ahead of the chain clock, the
/// same future allowance as the start price.
pub const CLOSE_PRICE_TS_WINDOW_SECS: i64 = 300;
pub const CLOSE_PRICE_TS_MAX_FUTURE_SECS: i64 = 60;

/// Aligned close time for a nominal duration: the next UTC
/// epoch calendar boundary for that duration after now. The
/// configured durations 1800, 3600, 14400 and 86400 divide
/// the UTC day, so their epoch boundaries are the half hour,
/// hour, four hour and midnight boundaries. When under
/// MIN_CLOSE_REMAINING_SECS would remain, the close rolls one
/// whole duration to the following boundary. Exactly 300
/// seconds remaining does not roll. Creation exactly on a
/// boundary closes one duration later, never at once. None
/// on a non-positive duration or overflow, so creation fails
/// closed.
pub fn aligned_close_ts(now_ts: i64, duration_secs: i64) -> Option<i64> {
    if duration_secs <= 0 {
        return None;
    }
    let until_next_boundary = duration_secs - now_ts.rem_euclid(duration_secs);
    let mut close_ts = now_ts.checked_add(until_next_boundary)?;
    if until_next_boundary < MIN_CLOSE_REMAINING_SECS {
        close_ts = close_ts.checked_add(duration_secs)?;
    }
    Some(close_ts)
}

/// Start price time check at creation: within
/// [created_ts - 300, created_ts + 60], both ends inclusive.
pub fn valid_start_price_ts(price_ts: i64, created_ts: i64) -> bool {
    match (
        created_ts.checked_sub(START_PRICE_TS_MAX_AGE_SECS),
        created_ts.checked_add(START_PRICE_TS_MAX_FUTURE_SECS),
    ) {
        (Some(earliest), Some(latest)) => price_ts >= earliest && price_ts <= latest,
        _ => false,
    }
}

/// Close price time check at resolve: within
/// [close_ts, close_ts + 300], both ends inclusive, and no
/// more than 60 seconds ahead of the chain clock. A resolve
/// submitted long after close still passes when the price
/// time itself sits in the close window, so a keeper outage
/// never makes a market unresolvable.
pub fn valid_close_price_ts(price_ts: i64, close_ts: i64, now_ts: i64) -> bool {
    match (
        close_ts.checked_add(CLOSE_PRICE_TS_WINDOW_SECS),
        now_ts.checked_add(CLOSE_PRICE_TS_MAX_FUTURE_SECS),
    ) {
        (Some(latest_in_window), Some(latest_vs_clock)) => {
            price_ts >= close_ts
                && price_ts <= latest_in_window
                && price_ts <= latest_vs_clock
        }
        _ => false,
    }
}

/// Creator fee for one series leg: the full config fee on the
/// first leg only, nothing on the other legs, so a series is
/// paid for once however many legs it opens. The house seed is
/// not part of this: every leg draws the full config seed.
pub fn series_creator_fee_lamports(
    config_creator_fee_lamports: u64,
    duration_index: u8,
) -> u64 {
    if duration_index == 0 {
        config_creator_fee_lamports
    } else {
        0
    }
}

/// Series durations the admin may set: all four positive and
/// strictly increasing, shortest leg first, so every index
/// names one distinct leg length and no leg can close before
/// it opens.
pub fn valid_series_durations(series_durations: &[i64; 4]) -> bool {
    series_durations[0] > 0
        && series_durations[0] < series_durations[1]
        && series_durations[1] < series_durations[2]
        && series_durations[2] < series_durations[3]
}

/// Global Long Tail seed cap, held in config reserved bytes:
/// reserved[0] is the cap percent, reserved[1..9] is total
/// outstanding house seed in open markets, USDC base units.
/// Bettor stakes fund their own pool promises, so house
/// exposure is the seed. Creation is refused on chain when
/// outstanding plus the new seed would pass the cap percent
/// of total seed capital (seed vault balance plus
/// outstanding). Percent zero fails closed until admin sets it.
pub fn seed_cap_percent(config: &Config) -> u8 {
    config.reserved[0]
}

pub fn outstanding_seed_base(config: &Config) -> u64 {
    u64::from_le_bytes(config.reserved[1..9].try_into().unwrap())
}

pub fn set_seed_cap(config: &mut Config, percent: u8, outstanding_base: u64) {
    config.reserved[0] = percent;
    config.reserved[1..9].copy_from_slice(&outstanding_base.to_le_bytes());
}

/// Sell shares parameters, held in config reserved bytes:
/// reserved[9..11] is the sell fee in basis points of the
/// sell value, reserved[11..13] is the hourly volatility
/// sigma in basis points used to price a sell from the live
/// price against the start price. Zero sigma fails closed
/// until the admin sets it, same convention as the seed cap.
pub fn sell_fee_bps(config: &Config) -> u16 {
    u16::from_le_bytes(config.reserved[9..11].try_into().unwrap())
}

pub fn sell_sigma_bps(config: &Config) -> u16 {
    u16::from_le_bytes(config.reserved[11..13].try_into().unwrap())
}

pub fn set_sell_params(config: &mut Config, fee_bps: u16, sigma_bps: u16) {
    config.reserved[9..11].copy_from_slice(&fee_bps.to_le_bytes());
    config.reserved[11..13].copy_from_slice(&sigma_bps.to_le_bytes());
}

pub fn seed_cap_allows(
    percent: u8,
    outstanding_base: u64,
    new_seed_base: u64,
    seed_vault_balance_base: u64,
) -> bool {
    if percent == 0 || percent > 100 {
        return false;
    }
    let new_outstanding = outstanding_base as u128 + new_seed_base as u128;
    let seed_capital = seed_vault_balance_base as u128 + outstanding_base as u128;
    new_outstanding * 100 <= percent as u128 * seed_capital
}

/// Seed vault PDA. The token account lives at this address and
/// is its own authority: the program signs for it with these
/// seeds when it moves seed into a new market vault.
pub fn seed_vault_pda(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[SEED_VAULT_SEED], program_id)
}

// Pool maths. Pure functions, unit tested below, no validator
// needed. All amounts are USDC base units.

/// Split the house seed half Yes, half No. An odd seed gives
/// the extra base unit to Yes, so yes + no always equals the
/// seed exactly.
pub fn split_seed(seed_base: u64) -> (u64, u64) {
    let no_half = seed_base / 2;
    let yes_half = seed_base - no_half;
    (yes_half, no_half)
}

/// Fees on the whole pool at resolve: house 150 bps, creator 50
/// bps, both integer floor. Returns (house fee, creator fee,
/// distributable). The floor dust stays in the distributable,
/// so winners split pool minus the two fees exactly.
pub fn pool_fees(pool_base: u64) -> (u64, u64, u64) {
    let pool = pool_base as u128;
    let house_fee = (pool * HOUSE_FEE_BPS as u128 / BPS_DENOMINATOR as u128) as u64;
    let creator_fee = (pool * CREATOR_FEE_BPS as u128 / BPS_DENOMINATOR as u128) as u64;
    let distributable = pool_base - house_fee - creator_fee;
    (house_fee, creator_fee, distributable)
}

/// Resolve fees and distributable from the actual vault.
/// Fees are 2 percent of the smaller of remaining stake
/// totals and the vault: a discount-sell surplus goes to
/// remaining winners, not to extra fees, and a premium-sell
/// shortfall is shared 2/98 between fees and winners.
/// Distributable is vault minus fees, so fees plus winner
/// claims equal the vault exactly.
pub fn resolve_fees(pool_total_base: u64, vault_base: u64) -> (u64, u64, u64) {
    let fee_base = pool_total_base.min(vault_base);
    let (house_fee, creator_fee, _) = pool_fees(fee_base);
    let distributable = vault_base - house_fee - creator_fee;
    (house_fee, creator_fee, distributable)
}

/// A winner's share of the distributable pool: their stake on
/// the winning side over the winning side total, integer floor,
/// u128 maths so big pools cannot overflow. Floor dust from all
/// claims stays in the vault.
pub fn winner_payout(
    amount_on_winning_side: u64,
    winning_total: u64,
    distributable_base: u64,
) -> u64 {
    if amount_on_winning_side == 0 || winning_total == 0 {
        return 0;
    }
    ((amount_on_winning_side as u128 * distributable_base as u128)
        / winning_total as u128) as u64
}

/// Standard normal CDF, Abramowitz and Stegun erf
/// approximation, same form as the Tier 1 program. Accurate
/// to about 1e-7, far tighter than a sell quote needs.
pub fn norm_cdf(z: f64) -> f64 {
    let sign = if z < 0.0 { -1.0 } else { 1.0 };
    let x = z.abs() / std::f64::consts::SQRT_2;
    let t = 1.0 / (1.0 + 0.327_591_1 * x);
    let erf = 1.0
        - (((((1.061_405_429 * t - 1.453_152_027) * t) + 1.421_413_741) * t
            - 0.284_496_736)
            * t
            + 0.254_829_592)
            * t
            * (-x * x).exp();
    0.5 * (1.0 + sign * erf)
}

/// Probability the Yes side wins from the live price against
/// the start price, lognormal with the config hourly sigma
/// over the time left, clamped to 1..99 percent so a sell
/// quote never prices a side as certain or worthless while
/// the market is still open. Time left is floored at 30
/// seconds, same convention as Tier 1 cash out.
pub fn yes_win_probability(
    start_price_micro_usd: u64,
    live_price_micro_usd: u64,
    secs_left: i64,
    sigma_bps_per_hour: u16,
) -> Option<f64> {
    if start_price_micro_usd == 0 || live_price_micro_usd == 0 || sigma_bps_per_hour == 0 {
        return None;
    }
    let tau = (secs_left.max(30)) as f64;
    let sigma = (sigma_bps_per_hour as f64 / BPS_DENOMINATOR as f64) * (tau / 3600.0).sqrt();
    if !(sigma > 0.0) {
        return None;
    }
    let z = ((live_price_micro_usd as f64) / (start_price_micro_usd as f64)).ln() / sigma;
    Some(norm_cdf(z).clamp(0.01, 0.99))
}

/// Sell shares payout. Shares are a display of stake
/// proportion: a stake of `stake_base` on a side holding
/// `side_total` of remaining stakes owns stake/side of the
/// winning claim weight. Its win payout is that fraction of
/// 98 percent of the actual vault balance, not of stake
/// totals, because earlier sells can leave the vault above
/// or below the totals. Selling burns that stake from the
/// position and the side total and pays its live value now:
/// win payout times the side win probability from the
/// attested live price, less the config sell fee.
/// `max_payout_base` caps the payout so the vault always
/// keeps enough to refund every remaining non-house stake
/// in full on a void: the house seed buffer, not other
/// bettors, funds any sell profit above stake. Returns
/// None on any zero or invalid input.
#[allow(clippy::too_many_arguments)]
pub fn sell_payout(
    stake_base: u64,
    side: u8,
    side_total: u64,
    vault_base: u64,
    pool_total_base: u64,
    max_payout_base: u64,
    start_price_micro_usd: u64,
    live_price_micro_usd: u64,
    secs_left: i64,
    sigma_bps_per_hour: u16,
    sell_fee_bps: u16,
) -> Option<u64> {
    if stake_base == 0 || side_total == 0 || vault_base == 0 || max_payout_base == 0 || stake_base > side_total {
        return None;
    }
    if sell_fee_bps as u64 >= BPS_DENOMINATOR {
        return None;
    }
    let p_yes = yes_win_probability(
        start_price_micro_usd,
        live_price_micro_usd,
        secs_left,
        sigma_bps_per_hour,
    )?;
    let p_side = if side == SIDE_YES {
        p_yes
    } else if side == SIDE_NO {
        1.0 - p_yes
    } else {
        return None;
    };
    // Win payout from the resolve distributable of the
    // effective pool, so a sell never prices above what
    // holding to a win would pay.
    let (_, _, distributable) = resolve_fees(pool_total_base, vault_base);
    let win_payout = stake_base as f64 / side_total as f64 * distributable as f64;
    let value = win_payout * p_side
        * (1.0 - sell_fee_bps as f64 / BPS_DENOMINATOR as f64);
    if !(value >= 1.0) {
        return None;
    }
    let payout = (value.floor() as u64).min(max_payout_base);
    if payout == 0 || payout >= vault_base {
        return None;
    }
    Some(payout)
}

/// Void refund: the whole stake back, both sides, no fee.
pub fn void_refund(yes_amount: u64, no_amount: u64) -> Option<u64> {
    yes_amount.checked_add(no_amount)
}

/// Void payout from the actual vault balance recorded at
/// void. A surplus over remaining stakes splits pro rata
/// over every remaining holder, house seed included, so a
/// discount sell stays in the pool for remaining bettors.
/// A shortfall is absorbed by the house seed first:
/// non-house bettors refund in full while the vault covers
/// their stakes, the house takes what is left. If legacy
/// premium sells already took the vault below non-house
/// stakes, non-house refunds split what is left pro rata
/// and the house gets nothing, so claims can never exceed
/// the vault or race each other. The house position stake
/// is the seed alone: PlaceBet refuses the keeper, so
/// non-house stakes are totals minus seed.
pub fn void_payout(
    stake_base: u64,
    is_house: bool,
    pool_total_base: u64,
    seed_base: u64,
    vault_base: u64,
) -> u64 {
    let non_house_total = pool_total_base.saturating_sub(seed_base);
    if vault_base >= pool_total_base {
        if pool_total_base == 0 {
            return 0;
        }
        return ((stake_base as u128 * vault_base as u128) / pool_total_base as u128) as u64;
    }
    if is_house {
        return vault_base.saturating_sub(non_house_total);
    }
    if stake_base == 0 {
        return 0;
    }
    if vault_base >= non_house_total {
        return stake_base;
    }
    if non_house_total == 0 {
        return 0;
    }
    ((stake_base as u128 * vault_base as u128) / non_house_total as u128) as u64
}

/// Largest sell payout that still leaves every remaining
/// non-house stake refundable in full on a void. The buffer
/// is the house seed plus the tracked sell residual, so
/// cumulative sell profit above stake can never pass the
/// seed. A legacy market whose residual already sits below
/// minus the seed gets a cap below stake, so a new sell
/// can only improve the shortfall, never deepen it. Zero
/// when nothing can be paid without touching refund money.
/// Donations do not enter the residual once tracked, so
/// they cannot raise this cap.
pub fn sell_payout_cap(stake_base: u64, seed_base: u64, sell_residual_base: i64) -> u64 {
    let buffer = seed_base as i128 + sell_residual_base as i128;
    let cap = stake_base as i128 + buffer;
    if cap <= 0 {
        0
    } else if cap > u64::MAX as i128 {
        u64::MAX
    } else {
        cap as u64
    }
}

/// Winning side from prices: close above start means Yes wins,
/// close at or below start means No wins. Equal counts as No:
/// the price did not go up.
pub fn winning_side(start_price_micro_usd: u64, close_price_micro_usd: u64) -> u8 {
    if close_price_micro_usd > start_price_micro_usd {
        SIDE_YES
    } else {
        SIDE_NO
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn market_layout_size_is_220() {
        let market = Market {
            discriminator: Market::DISCRIMINATOR,
            creator: Pubkey::default(),
            token_mint: Pubkey::default(),
            coingecko_id: [0u8; 32],
            start_price_micro_usd: 0,
            close_price_micro_usd: 0,
            created_ts: 0,
            close_ts: 0,
            seed_base: 0,
            yes_total: 0,
            no_total: 0,
            distributable_base: 0,
            resolved_ts: 0,
            market_id: 0,
            status: 0,
            winning_side: 0,
            bump: 0,
            vault_bump: 0,
            reserved: [0u8; 32],
        };
        let bytes = borsh::to_vec(&market).unwrap();
        assert_eq!(bytes.len(), MARKET_LEN);
        // Spot check documented offsets.
        assert_eq!(&bytes[0..8], b"AGT2MKT\0");
    }

    #[test]
    fn position_layout_size_is_104() {
        let position = Position::new(Pubkey::default(), Pubkey::default(), 255);
        let bytes = borsh::to_vec(&position).unwrap();
        assert_eq!(bytes.len(), POSITION_LEN);
        assert_eq!(&bytes[0..8], b"AGT2POS\0");
        assert_eq!(bytes[89], 255);
    }

    #[test]
    fn config_layout_size_is_153() {
        let config = Config::new(Pubkey::default(), 123_456_789, 12_345_678, 86_400, 254, 3_600, Pubkey::default(), [111, 222, 333, 444]);
        let bytes = borsh::to_vec(&config).unwrap();
        assert_eq!(bytes.len(), CONFIG_LEN);
        assert_eq!(&bytes[0..8], b"AGT2CFG\0");
        // Spot check documented offsets.
        assert_eq!(
            u64::from_le_bytes(bytes[40..48].try_into().unwrap()),
            123_456_789
        );
        assert_eq!(
            u64::from_le_bytes(bytes[48..56].try_into().unwrap()),
            12_345_678
        );
        assert_eq!(
            i64::from_le_bytes(bytes[56..64].try_into().unwrap()),
            86_400
        );
        assert_eq!(bytes[64], 254);
        assert_eq!(
            i64::from_le_bytes(bytes[65..73].try_into().unwrap()),
            3_600
        );
        assert_eq!(&bytes[73..105], Pubkey::default().as_ref());
        assert_eq!(&bytes[105..121], &[0u8; 16]);
        // Series durations appended at offset 121, one i64
        // each, so the 121 byte prefix never moves.
        for (i, expected) in [111i64, 222, 333, 444].iter().enumerate() {
            let start = 121 + i * 8;
            assert_eq!(
                i64::from_le_bytes(bytes[start..start + 8].try_into().unwrap()),
                *expected
            );
        }
        assert_eq!(CONFIG_LEN_V1, 97);
        assert_eq!(CONFIG_LEN_V2, 121);
        assert_eq!(CONFIG_LEN, 153);
    }

    #[test]
    fn series_duration_selection_fails_closed() {
        let durations = [111, 222, 333, 444];
        assert_eq!(series_duration(&durations, 0), Some(111));
        assert_eq!(series_duration(&durations, 3), Some(444));
        // Index outside the four legs.
        assert_eq!(series_duration(&durations, 4), None);
        assert_eq!(series_duration(&durations, 255), None);
        // Not set yet: zero durations fail closed.
        assert_eq!(series_duration(&[0, 0, 0, 0], 0), None);
        assert_eq!(series_duration(&[111, 0, 333, 444], 1), None);
        assert_eq!(series_duration(&[111, -5, 333, 444], 1), None);
    }

    #[test]
    fn aligned_close_lands_on_epoch_boundaries() {
        // 1,728,000,000 is 20,000 whole UTC days after the
        // epoch, so it is a boundary for every configured
        // duration: 1800, 3600, 14400 and 86400.
        let boundary = 1_728_000_000;
        for duration in [1800, 3600, 14400, 86400] {
            // Exactly on a boundary: one full duration later.
            assert_eq!(aligned_close_ts(boundary, duration), Some(boundary + duration));
            // Just after a boundary: the next boundary.
            assert_eq!(aligned_close_ts(boundary + 1, duration), Some(boundary + duration));
            // Exactly 300 seconds left: no roll.
            assert_eq!(
                aligned_close_ts(boundary + duration - 300, duration),
                Some(boundary + duration)
            );
            // 299 seconds left: rolls one whole duration.
            assert_eq!(
                aligned_close_ts(boundary + duration - 299, duration),
                Some(boundary + 2 * duration)
            );
            // One second before a boundary rolls past it, so
            // the leg still gets a full duration to run.
            assert_eq!(aligned_close_ts(boundary - 1, duration), Some(boundary + duration));
            // Exactly 300 seconds before a boundary keeps it.
            assert_eq!(aligned_close_ts(boundary - 300, duration), Some(boundary));
        }
        // Non-positive durations and overflow fail closed.
        assert_eq!(aligned_close_ts(boundary, 0), None);
        assert_eq!(aligned_close_ts(boundary, -1800), None);
        assert_eq!(aligned_close_ts(i64::MAX, 86400), None);
    }

    #[test]
    fn start_price_ts_window_is_inclusive() {
        let created = 1_728_000_000;
        assert!(!valid_start_price_ts(created - 301, created));
        assert!(valid_start_price_ts(created - 300, created));
        assert!(valid_start_price_ts(created, created));
        assert!(valid_start_price_ts(created + 60, created));
        assert!(!valid_start_price_ts(created + 61, created));
        // Zero is not a valid start price time on a real
        // market, so the new argument cannot be left unset.
        assert!(!valid_start_price_ts(0, created));
    }

    #[test]
    fn close_price_ts_window_is_inclusive_and_not_future() {
        let close = 1_728_000_000;
        // At the close itself, the price time may run up to
        // the 60 second future allowance and no further.
        assert!(!valid_close_price_ts(close - 1, close, close));
        assert!(valid_close_price_ts(close, close, close));
        assert!(valid_close_price_ts(close + 60, close, close));
        assert!(!valid_close_price_ts(close + 61, close, close));
        // Once the clock is past the window, the whole
        // window is usable and nothing past it is.
        assert!(valid_close_price_ts(close, close, close + 300));
        assert!(valid_close_price_ts(close + 300, close, close + 300));
        assert!(!valid_close_price_ts(close + 301, close, close + 301));
        // A late resolve with an in-window price time passes:
        // the window binds the price, not the submission.
        assert!(valid_close_price_ts(close + 120, close, close + 86_400));
        assert!(!valid_close_price_ts(0, close, close + 86_400));
    }

    #[test]
    fn price_timestamps_live_in_market_reserved() {
        let mut market = Market {
            discriminator: Market::DISCRIMINATOR,
            creator: Pubkey::default(),
            token_mint: Pubkey::default(),
            coingecko_id: [0u8; 32],
            start_price_micro_usd: 0,
            close_price_micro_usd: 0,
            created_ts: 0,
            close_ts: 0,
            seed_base: 0,
            yes_total: 0,
            no_total: 0,
            distributable_base: 0,
            resolved_ts: 0,
            market_id: 0,
            status: 0,
            winning_side: 0,
            bump: 0,
            vault_bump: 0,
            reserved: [0u8; 32],
        };
        // Old markets: reserved is all zero, both times read
        // zero and the layout size never moves.
        assert_eq!(market.start_price_ts(), 0);
        assert_eq!(market.close_price_ts(), 0);
        market.set_start_price_ts(1_728_000_000);
        // Setting the close time leaves the start time and
        // the rest of reserved untouched.
        market.set_close_price_ts(1_728_086_400);
        assert_eq!(market.start_price_ts(), 1_728_000_000);
        assert_eq!(market.close_price_ts(), 1_728_086_400);
        market.set_sell_residual_base(-17_040_000);
        assert_eq!(market.sell_residual_base(), -17_040_000);
        assert!(!market.void_pool_recorded());
        market.set_void_pool_recorded();
        assert!(market.void_pool_recorded());
        assert_eq!(&market.reserved[25..32], &[0u8; 7]);
        // Serialized offsets: reserved starts at 188, so the
        // start time sits at 188..196 and the close time at
        // 196..204.
        let bytes = borsh::to_vec(&market).unwrap();
        assert_eq!(bytes.len(), MARKET_LEN);
        assert_eq!(
            i64::from_le_bytes(bytes[188..196].try_into().unwrap()),
            1_728_000_000
        );
        assert_eq!(
            i64::from_le_bytes(bytes[196..204].try_into().unwrap()),
            1_728_086_400
        );
        assert_eq!(
            i64::from_le_bytes(bytes[204..212].try_into().unwrap()),
            -17_040_000
        );
        assert_eq!(bytes[212], 1);
        assert_eq!(&bytes[213..220], &[0u8; 7]);
    }

    #[test]
    fn series_fee_only_on_first_leg() {
        let fee = 123_456_789;
        assert_eq!(series_creator_fee_lamports(fee, 0), fee);
        assert_eq!(series_creator_fee_lamports(fee, 1), 0);
        assert_eq!(series_creator_fee_lamports(fee, 2), 0);
        assert_eq!(series_creator_fee_lamports(fee, 3), 0);
    }

    #[test]
    fn series_durations_must_be_positive_and_increasing() {
        assert!(valid_series_durations(&[111, 222, 333, 444]));
        assert!(!valid_series_durations(&[0, 222, 333, 444]));
        assert!(!valid_series_durations(&[-1, 222, 333, 444]));
        assert!(!valid_series_durations(&[111, 111, 333, 444]));
        assert!(!valid_series_durations(&[444, 333, 222, 111]));
        assert!(!valid_series_durations(&[111, 222, 333, 333]));
        assert!(!valid_series_durations(&[0, 0, 0, 0]));
    }

    #[test]
    fn void_grace_rules() {
        let close = 1_000_000;
        let grace = 3_600;
        // Keeper voids any time, rug or dead feed.
        assert!(void_allowed(close - 10, close, grace, true));
        // Stranger before close plus grace is refused.
        assert!(!void_allowed(close, close, grace, false));
        assert!(!void_allowed(close + grace - 1, close, grace, false));
        // Stranger at and after close plus grace succeeds.
        assert!(void_allowed(close + grace, close, grace, false));
        assert!(void_allowed(close + grace + 999_999, close, grace, false));
        // Grace not configured: strangers never void.
        assert!(!void_allowed(close + 999_999, close, 0, false));
    }

    #[test]
    fn recorder_gate_rules() {
        let recorder = Pubkey::new_unique();
        let stranger = Pubkey::new_unique();
        assert!(recorder_authorized(&recorder, &recorder, true));
        // Recorder account passed but did not sign.
        assert!(!recorder_authorized(&recorder, &recorder, false));
        // Wrong signer.
        assert!(!recorder_authorized(&recorder, &stranger, true));
        // Recorder not set in config: creation fails closed.
        assert!(!recorder_authorized(&Pubkey::default(), &stranger, true));
    }

    #[test]
    fn config_update_zero_keeps_current_values() {
        let mut config = Config::new(Pubkey::default(), 123_456_789, 12_345_678, 86_400, 254, 3_600, Pubkey::default(), [111, 222, 333, 444]);
        // Both zero: nothing moves.
        config.apply_update(0, 0, 0);
        assert_eq!(config.creator_fee_lamports, 123_456_789);
        assert_eq!(config.seed_base, 12_345_678);
        assert_eq!(config.duration_secs, 86_400);
        // Zeros keep current values: only named values move.
        config.apply_update(0, 23_456_789, 0);
        assert_eq!(config.creator_fee_lamports, 123_456_789);
        assert_eq!(config.seed_base, 23_456_789);
        assert_eq!(config.duration_secs, 86_400);
        config.apply_update(98_765_432, 0, 180);
        assert_eq!(config.creator_fee_lamports, 98_765_432);
        assert_eq!(config.seed_base, 23_456_789);
        assert_eq!(config.duration_secs, 180);
        // UpdateConfig never touches the series durations.
        assert_eq!(config.series_durations, [111, 222, 333, 444]);
    }

    #[test]
    fn create_uses_config_amounts() {
        // The amounts CreateMarket moves come from config alone:
        // the fee transfer is config.creator_fee_lamports and
        // the seed moved and split is config.seed_base. There
        // is no caller supplied amount left to influence either.
        let config = Config::new(Pubkey::default(), 123_456_789, 12_345_679, 86_400, 254, 3_600, Pubkey::default(), [111, 222, 333, 444]);
        assert_eq!(config.creator_fee_lamports, 123_456_789);
        let (yes_half, no_half) = split_seed(config.seed_base);
        assert_eq!((yes_half, no_half), (6_172_840, 6_172_839));
        assert_eq!(yes_half + no_half, config.seed_base);
        assert_eq!(config.duration_secs, 86_400);
    }

    #[test]
    fn seed_split_even_and_odd() {
        assert_eq!(split_seed(50_000_000), (25_000_000, 25_000_000));
        // Odd seed: extra base unit to Yes, sum exact.
        assert_eq!(split_seed(12_345_679), (6_172_840, 6_172_839));
        assert_eq!(split_seed(1), (1, 0));
    }

    #[test]
    fn fee_split_on_round_pool() {
        // Pool 170 USDC: house 1.5 percent = 2.55, creator 0.5
        // percent = 0.85, distributable 166.60.
        let (house, creator, distributable) = pool_fees(170_000_000);
        assert_eq!(house, 2_550_000);
        assert_eq!(creator, 850_000);
        assert_eq!(distributable, 166_600_000);
    }

    #[test]
    fn fee_split_floors_and_keeps_dust_for_winners() {
        // Pool of 1 base unit: both fees floor to 0.
        assert_eq!(pool_fees(1), (0, 0, 1));
        // Pool 9999: house floor(149.985) = 149, creator
        // floor(49.995) = 49, rest to winners.
        let (house, creator, distributable) = pool_fees(9_999);
        assert_eq!(house, 149);
        assert_eq!(creator, 49);
        assert_eq!(house + creator + distributable, 9_999);
    }

    #[test]
    fn winner_share_including_house_seed() {
        // Seed 50 (25/25), bettors add 100 Yes and 20 No.
        // Pool 170, distributable 166.60, Yes total 125.
        // A 100 USDC Yes bettor takes 100/125 of 166.60.
        assert_eq!(
            winner_payout(100_000_000, 125_000_000, 166_600_000),
            133_280_000
        );
        // The house seed position claims the same way: its 25
        // Yes takes 25/125 of 166.60 = 33.32 back on 50 seeded.
        assert_eq!(
            winner_payout(25_000_000, 125_000_000, 166_600_000),
            33_320_000
        );
        // If No wins instead, No total is 45 and the house 25
        // No takes 25/45 of 166.60.
        assert_eq!(
            winner_payout(25_000_000, 45_000_000, 166_600_000),
            92_555_555
        );
    }

    #[test]
    fn winner_share_edges() {
        assert_eq!(winner_payout(0, 100, 100), 0);
        assert_eq!(winner_payout(100, 0, 100), 0);
        // Sole winner takes the whole distributable.
        assert_eq!(winner_payout(7, 7, 123_456), 123_456);
    }

    #[test]
    fn void_refund_returns_both_sides() {
        assert_eq!(void_refund(10_000_000, 5_000_000), Some(15_000_000));
        assert_eq!(void_refund(0, 0), Some(0));
        assert_eq!(void_refund(u64::MAX, 1), None);
    }

    #[test]
    fn equal_price_is_no() {
        assert_eq!(winning_side(100, 101), SIDE_YES);
        assert_eq!(winning_side(100, 100), SIDE_NO);
        assert_eq!(winning_side(100, 99), SIDE_NO);
    }

    #[test]
    fn sell_payout_at_start_price_is_half_win_value_less_fees() {
        // Pool 122, No side 82.50, stake 50, live price equals
        // start so probability is one half either side. Win
        // payout is 50/82.50 x 98 percent of 122 = 72.46, sell
        // value half of that less the 2 percent sell fee.
        let payout = sell_payout(
            50_000_000, SIDE_NO, 82_500_000, 122_000_000, 122_000_000, u64::MAX,
            55_982, 55_982, 7_200, 300, 200,
        )
        .unwrap();
        assert!((35_505_690..=35_505_700).contains(&payout), "payout {payout}");
        // Same numbers on Yes price the same at the start
        // price, within the erf approximation dust.
        let yes = sell_payout(
            50_000_000, SIDE_YES, 82_500_000, 122_000_000, 122_000_000, u64::MAX,
            55_982, 55_982, 7_200, 300, 200,
        )
        .unwrap();
        assert!(yes.abs_diff(payout) <= 2, "yes {yes} no {payout}");
    }

    #[test]
    fn sell_payout_moves_with_live_price_and_time() {
        // Price up 5 percent with an hour left at 3 percent
        // hourly sigma: Yes is likely, No is not, and the two
        // sell values split the win value between them.
        let yes = sell_payout(
            10_000_000, SIDE_YES, 50_000_000, 100_000_000, 100_000_000, u64::MAX,
            100_000, 105_000, 3_600, 300, 200,
        )
        .unwrap();
        let no = sell_payout(
            10_000_000, SIDE_NO, 50_000_000, 100_000_000, 100_000_000, u64::MAX,
            100_000, 105_000, 3_600, 300, 200,
        )
        .unwrap();
        assert!(yes > no * 4, "yes {yes} no {no}");
        // Near close the losing side is worth the 1 percent
        // probability floor, never a full stake refund: the
        // known-loser exit cannot drain the pool.
        let loser = sell_payout(
            50_000_000, SIDE_NO, 82_500_000, 122_000_000, 122_000_000, u64::MAX,
            55_982, 70_000, 60, 300, 200,
        )
        .unwrap();
        assert!(loser < 1_000_000, "loser payout {loser}");
        // The winning side near close sells near its win
        // payout, still under the pool and under the win value.
        let winner = sell_payout(
            50_000_000, SIDE_YES, 82_500_000, 122_000_000, 122_000_000, u64::MAX,
            55_982, 70_000, 60, 300, 200,
        )
        .unwrap();
        assert!(winner > 70_000_000 && winner < 72_460_000, "winner {winner}");
    }

    #[test]
    fn sell_payout_rejects_invalid_inputs() {
        // Zero stake, stake over the side total, zero prices,
        // zero sigma (not configured) and a fee at 100 percent
        // all fail closed.
        assert_eq!(sell_payout(0, SIDE_YES, 50, 100, 100, u64::MAX, 100, 100, 3600, 300, 200), None);
        assert_eq!(sell_payout(51, SIDE_YES, 50, 100, 100, u64::MAX, 100, 100, 3600, 300, 200), None);
        assert_eq!(sell_payout(10, SIDE_YES, 50, 100, 100, u64::MAX, 0, 100, 3600, 300, 200), None);
        assert_eq!(sell_payout(10, SIDE_YES, 50, 100, 100, u64::MAX, 100, 0, 3600, 300, 200), None);
        assert_eq!(sell_payout(10, SIDE_YES, 50, 100, 100, u64::MAX, 100, 100, 3600, 0, 200), None);
        assert_eq!(sell_payout(10, SIDE_YES, 50, 100, 100, u64::MAX, 100, 100, 3600, 300, 10_000), None);
        assert_eq!(sell_payout(10, SIDE_NONE, 50, 100, 100, u64::MAX, 100, 100, 3600, 300, 200), None);
        // Config reserved round trip, seed cap bytes untouched.
        let mut config = Config::new(Pubkey::default(), 1, 2, 3, 254, 0, Pubkey::default(), [0; 4]);
        set_seed_cap(&mut config, 70, 123_456);
        set_sell_params(&mut config, 200, 300);
        assert_eq!(sell_fee_bps(&config), 200);
        assert_eq!(sell_sigma_bps(&config), 300);
        assert_eq!(seed_cap_percent(&config), 70);
        assert_eq!(outstanding_seed_base(&config), 123_456);
    }

    #[test]
    fn sell_accounting_conserves_vault_on_discount_and_premium() {
        // POPCAT shape: seed 57, Yes total 28.50, No total
        // 78.50 including a 50 No stake, vault 107. Selling
        // the 50 stake at the live-price value 32.96 leaves
        // totals 57 and vault 74.04. Resolve fees and the
        // distributable come from the vault, so fees plus
        // winner claims equal the vault exactly and the
        // 17.04 discount residual is not stranded.
        let (house, creator, distributable) = resolve_fees(57_000_000, 74_040_000);
        assert_eq!((house, creator, distributable), (855_000, 285_000, 72_900_000));
        assert_eq!(house + creator + distributable, 74_040_000);
        // Premium sell: stake 10 paid 25 from a 107 vault
        // with totals 107 and seed 57. Remaining totals 97,
        // vault 82, resolve still distributes exactly 82,
        // never the 97 the totals claim.
        let (house, creator, distributable) = resolve_fees(97_000_000, 82_000_000);
        assert_eq!(house + creator + distributable, 82_000_000);
        // The cap funds premium only from the seed buffer:
        // buffer is vault 107 minus non-house stakes 50, so
        // a 10 stake can be paid at most 67, and after a
        // discount sell the buffer grows by the discount.
        assert_eq!(sell_payout_cap(10_000_000, 57_000_000, 0), 67_000_000);
        assert_eq!(sell_payout_cap(50_000_000, 57_000_000, 17_040_000), 124_040_000);
        // Legacy shortfall: vault already below non-house
        // stakes, a new sell cap sits below stake so the
        // shortfall can only shrink.
        assert_eq!(sell_payout_cap(10_000_000, 57_000_000, -62_000_000), 5_000_000);
        assert_eq!(sell_payout_cap(10_000_000, 57_000_000, -72_000_000), 0);
        // Capped payout binds in sell_payout itself.
        let capped = sell_payout(
            50_000_000, SIDE_YES, 82_500_000, 122_000_000, 122_000_000, 20_000_000,
            55_982, 70_000, 60, 300, 200,
        )
        .unwrap();
        assert_eq!(capped, 20_000_000);
    }

    #[test]
    fn void_payout_refunds_bettors_and_house_takes_residual() {
        // No sell: vault equals totals, everyone full.
        assert_eq!(void_payout(50_000_000, false, 107_000_000, 57_000_000, 107_000_000), 50_000_000);
        assert_eq!(void_payout(57_000_000, true, 107_000_000, 57_000_000, 107_000_000), 57_000_000);
        // Discount sell left vault 74.04 over totals 57, all
        // seed: remaining holder takes the surplus, nothing
        // stranded. With a bettor remaining, surplus splits
        // pro rata over remaining stakes.
        assert_eq!(void_payout(57_000_000, true, 57_000_000, 57_000_000, 74_040_000), 74_040_000);
        assert_eq!(void_payout(28_500_000, false, 57_000_000, 28_500_000, 74_040_000), 37_020_000);
        // Premium sell took 15 of seed buffer: remaining
        // bettor still full, house gets what is left.
        assert_eq!(void_payout(40_000_000, false, 97_000_000, 57_000_000, 82_000_000), 40_000_000);
        assert_eq!(void_payout(57_000_000, true, 97_000_000, 57_000_000, 82_000_000), 42_000_000);
        // Legacy shortfall below non-house stakes: bettors
        // split the vault pro rata, house zero, sum exact.
        let a = void_payout(30_000_000, false, 107_000_000, 57_000_000, 25_000_000);
        let b = void_payout(20_000_000, false, 107_000_000, 57_000_000, 25_000_000);
        assert_eq!(a + b, 25_000_000);
        assert_eq!(void_payout(57_000_000, true, 107_000_000, 57_000_000, 25_000_000), 0);
    }

    #[test]
    fn seed_cap_refuses_past_percent_of_seed_capital() {
        // Vault 300, outstanding 700, capital 1000, cap 70:
        // already at cap, any new seed refused.
        assert!(!seed_cap_allows(70, 700, 1, 300));
        // Vault 400, outstanding 600: seed 100 lands exactly
        // at 700 of 1000, allowed. Seed 101 refused.
        assert!(seed_cap_allows(70, 600, 100, 400));
        assert!(!seed_cap_allows(70, 600, 101, 400));
        // Percent zero fails closed, over 100 invalid.
        assert!(!seed_cap_allows(0, 0, 1, 1000));
        assert!(!seed_cap_allows(101, 0, 1, 1000));
        // Config reserved round trip.
        let mut config = Config::new(Pubkey::default(), 1, 2, 3, 254, 0, Pubkey::default(), [0; 4]);
        set_seed_cap(&mut config, 70, 123_456);
        assert_eq!(seed_cap_percent(&config), 70);
        assert_eq!(outstanding_seed_base(&config), 123_456);
    }
}
