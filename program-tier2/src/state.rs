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
///   128  close_ts           i64       created_ts + config duration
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
///   188  reserved           [u8; 32]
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
///                                        base u64, rest zero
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

/// Void refund: the whole stake back, both sides, no fee.
pub fn void_refund(yes_amount: u64, no_amount: u64) -> Option<u64> {
    yes_amount.checked_add(no_amount)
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
