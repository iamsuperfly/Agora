//! Instruction handlers (native Solana program, no Anchor).
//!
//! Fifteen instructions: CreateMarket, PlaceBet, Resolve, CancelStale,
//! Claim, CashOut, FundPool, PlaceMultiBet, ClaimMulti, CashOutMulti,
//! WithdrawPool, CreateConfig, UpdateConfig, PostPrice, ResolvePyth. Account order
//! for each instruction is
//! documented in SPEC.md and in the frontend
//! (`frontend/src/lib/solana.ts` builds the same order).
//!
//! Every market is house odds (mode 1): fixed odds locked at bet
//! time, payout from the HousePool, losing stakes stay in the pool
//! and fund future payouts. There is no other mode.

use borsh::{BorshDeserialize, BorshSerialize};
use solana_program::{
    account_info::{next_account_info, AccountInfo},
    clock::Clock,
    entrypoint::ProgramResult,
    msg,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    program_pack::Pack,
    pubkey::Pubkey,
    rent::Rent,
    sysvar::Sysvar,
    system_instruction,
};

use crate::errors::PredictionMarketError;
use crate::oracle::{
    cashout_payout, combined_odds_milli, combined_odds_raw_milli, house_claim_payout,
    house_odds_milli_with_sigma_and_skew, multi_capped_payout, multi_cashout_payout,
    multi_claim_outcome, posted_price_from_account,
    posted_price_from_account_for_settlement, validate_settlement_price, MultiClaimOutcome,
};
use crate::pyth::{validate_price_update, validate_pyth_settlement_price};
use crate::state::{
    feed_id_for_source_id, sibling_market_ids, source_id_for_market_id, Config, Market, MultiBet,
    MultiLeg, Position, PostedPriceAccount, CONFIG_LEN, CONFIG_SEED, HOUSE_LAST_MIN_SECS,
    HOUSE_MAX_BET_LAST_MIN_BASE, HOUSE_SEED, MARKET_LEN, MARKET_SEED,
    MAX_CASHOUT_PRICE_AGE_SECS, MAX_POSTED_PRICE_AGE_SECS, MAX_QUESTION_LEN, MODE_HOUSE,
    MULTI_BET_LEN, MULTI_LEG_LOST, MULTI_LEG_VOID, MULTI_LEG_WON, MULTI_MAX_LEGS,
    MULTI_MIN_LEGS, MULTI_MIN_STAKE_BASE, MULTI_SEED, MULTI_STATUS_CASHED_OUT,
    MULTI_STATUS_CLAIMED, MULTI_STATUS_LOST, MULTI_STATUS_OPEN, MULTI_STATUS_REFUNDED,
    POSITION_LEN, POSITION_SEED, POSTED_PRICE_LEN, POSTED_PRICE_SEED, SIDE_NO, SIDE_YES,
    STATUS_CANCELLED, STATUS_OPEN, STATUS_RESOLVED, VAULT_SEED, book_cap_allows,
};

#[derive(BorshSerialize, BorshDeserialize, Debug)]
pub enum PredictionMarketInstruction {
    /// Create a market. Args: market id (u64), question, threshold in
    /// micro USD, close unix time, mode, always 1 (house odds). The mode
    /// byte stays in the instruction data so the wire format does not
    /// change; any other value is rejected. sigma_bps is the realised
    /// vol sigma in basis points x10000, computed by the keeper from
    /// the last 60 one minute Binance candles at creation, clamped
    /// 50 to 200 bps, 0 means unset, the program falls back to the
    /// hardcoded sigma for the feed id. Stored on the market,
    /// reserved[25..29], so PlaceBet, CashOut and the multi
    /// instructions all price from the same stored sigma, and the
    /// frontend preview reads it from the market account.
    /// source_id is the CoinGecko id of the asset, zero padded to
    /// 32 bytes, passed by the caller: the program never hardcodes
    /// asset names, the Top 20 list changes daily and markets
    /// follow it with no code change and no redeploy. All zeros
    /// means legacy: derive from the market id, so old SOL, ETH
    /// and BTC markets keep working.
    CreateMarket {
        id: u64,
        question: String,
        threshold_micro_usd: u64,
        close_ts: i64,
        mode: u8,
        sigma_bps: u32,
        source_id: [u8; 32],
    },
    /// Bet on a side. Args: side (1 Yes, 2 No), amount in USDC base units (6 decimals).
    /// House mode takes trailing accounts after rent: the keeper
    /// posted price account for the market asset, then the
    /// HousePool token account, then the config account, then
    /// the three sibling market accounts for the aggregate
    /// exposure cap, fix 3, 5 Dec 2026, in the order
    /// sibling_market_ids returns them: the other three durations
    /// of the same asset, same creator. The program derives their
    /// PDAs and reads the aggregate book from them, so a loaded
    /// sibling cannot be omitted. A market with no series
    /// siblings takes no sibling accounts. The price is read
    /// from the posted price account, never from the caller.
    PlaceBet { side: u8, amount: u64 },
    /// Resolve on the CoinGecko close price posted by the keeper.
    /// No args. Accounts: resolver (the keeper, signer), market,
    /// posted price account for the market asset.
    Resolve,
    /// Cancel after the 7-day grace period. No args.
    CancelStale,
    /// Claim winnings (resolved) or a refund (cancelled). No args.
    /// House mode takes an extra trailing account after the token
    /// program: the HousePool token account, the payout source.
    Claim,
    /// Cash out early, house mode only. Sell your position back to the
    /// house before close, at the current odds, minus a 5 percent cut.
    /// Accounts: bettor, market, position, payout pool, bettor token
    /// account, token program, keeper posted price account, then the
    /// three sibling market accounts for the aggregate book, fix 3,
    /// 5 Dec 2026, same order as PlaceBet. The current odds read
    /// the aggregate book with this position's own capped payout
    /// excluded. No args.
    CashOut,
    /// Create the HousePool token account, owned by the house PDA.
    /// Accounts: funder, pool account, mint, token program,
    /// SystemProgram, rent sysvar. No args.
    FundPool,
    /// Place a multi bet (accumulator). Args: slip id (u64), stake
    /// in USDC base units, legs as a list of (market, side).
    /// One slip, one stake, combined odds multiply, max payout
    /// 1000 USDC. House mode only, all legs must be on open house
    /// markets. Accounts: bettor, multi PDA, bettor token account,
    /// HousePool, token program, SystemProgram, rent, config,
    /// then one keeper posted price account per leg, in leg
    /// order, then one market account per leg, in leg order. One
    /// price account per leg is what lets a slip mix SOL, ETH and
    /// BTC legs: each leg is priced against its own asset price,
    /// checked against that leg market's stored source id. After
    /// the leg markets come the sibling market accounts for the
    /// aggregate exposure cap, fix 3, 5 Dec 2026, in the order
    /// multi_expected_siblings returns them: the sibling markets
    /// of the leg assets that are not themselves a leg market.
    /// Each leg is priced from the aggregate book of its asset,
    /// and the slip is refused when it would push any leg asset
    /// past 1500 USDC owed on one side.
    PlaceMultiBet {
        id: u64,
        stake: u64,
        legs: Vec<MultiLegArg>,
    },
    /// Claim a multi bet. Pays the capped payout from the pool
    /// only if every leg won. A lost leg marks the slip lost and
    /// pays nothing. All legs void refunds the stake. A leg on a
    /// cancelled market is void and removed from the maths.
    /// Accounts: bettor, multi PDA, HousePool, bettor token
    /// account, token program, then one market account per leg.
    ClaimMulti,
    /// Cash out a multi bet early, house mode only, while every
    /// leg market is still open. The house buys the whole slip
    /// back at the current combined odds, minus a 5 percent cut.
    /// Accounts: bettor, multi PDA, HousePool, bettor token
    /// account, token program, then one keeper posted price
    /// account per leg, in leg order, then one market account
    /// per leg, then the sibling market accounts for the
    /// aggregate book, fix 3, 5 Dec 2026, in the order
    /// multi_expected_siblings returns them. Each open leg is
    /// priced from the aggregate book of its asset with the
    /// slip's own capped payout excluded. No args.
    CashOutMulti,
    /// Withdraw USDC from the HousePool to a destination token
    /// account. Only the program upgrade authority can call it,
    /// verified against the ProgramData account passed in.
    /// Args: amount in USDC base units, 0 means withdraw the
    /// whole pool balance. Emergency evacuation only, it is not
    /// a payout path and it never touches market totals.
    /// Accounts: authority (signer), HousePool, destination
    /// token account, token program, ProgramData account.
    WithdrawPool { amount: u64 },
    /// Create the config account holding the limits. Only the
    /// keeper can call it. Accounts: keeper (signer, payer),
    /// config PDA, SystemProgram, rent sysvar. No args.
    CreateConfig,
    /// Update the limits in the config account. Only the config
    /// admin can call it. A value of 0 keeps the current value,
    /// except max_multi_legs, where 0 also keeps the current
    /// value. Args: max payout, max single stake, max multi
    /// legs, max multi stake, aggregate max liability, all in
    /// USDC base units except max multi legs, which is a count.
    /// Accounts: admin (signer), config PDA.
    UpdateConfig {
        max_payout_base: u64,
        max_single_stake_base: u64,
        max_multi_legs: u8,
        max_multi_stake_base: u64,
        aggregate_max_liability_base: u64,
    },
/// Post a CoinGecko price on chain. Only the keeper can call
    /// it. Args: price in micro USD, unix time the price is for,
    /// source id (the CoinGecko id, zero padded to 32 bytes).
    /// Accounts: keeper (signer, payer), config PDA, posted
    /// price PDA, SystemProgram, rent sysvar.
    PostPrice {
        price_micro_usd: i64,
        price_ts: i64,
        source_id: [u8; 32],
    },
    /// Resolve on a Pyth price update, first-crossing at close.
    /// No args. Accounts: resolver (any signer, the trust root
    /// is the verified Pyth update, not the keeper), market,
    /// Pyth PriceUpdateV2 account for the market asset, posted
    /// by the keeper through the Pyth receiver program from a
    /// Hermes signed update. The feed id is derived from the
    /// market's stored source id, so only the 8 assets with a
    /// feed the Agora trial key can read resolve this way; the
    /// other 32 stay on the CoinGecko Resolve path.
    ResolvePyth,
    /// Set global book cap percent and, when set_total is 1,
    /// recalibrate total outstanding liability. Admin only.
    /// Percent 0 keeps current. Accounts: admin, config PDA.
    UpdateBookCap { percent: u8, total_liability_base: u64, set_total: u8 },
    /// Set soft skew params in config reserved[9..15]. Admin
    /// only. max_bps is the max probability shift in bps,
    /// scale_usdc whole USDC liability at half max shift.
    /// Accounts: admin, config PDA.
    UpdateSkew { max_bps: u16, scale_usdc: u32 },
    /// Set calmer odds sigma floors per asset class and the
    /// massive shift threshold, config reserved[15..27].
    /// Admin only. Grows a 121 byte config account to 137.
    /// Accounts: admin, config PDA, SystemProgram.
    UpdateSigma { btc_bps: u16, eth_bps: u16, sol_bps: u16, crypto_bps: u16, stock_bps: u16, massive_shift_bps: u16 },
}

/// One leg of a multi bet as passed in the PlaceMultiBet data:
/// the market and the side. The odds are computed on chain, never
/// taken from the caller.
#[derive(BorshSerialize, BorshDeserialize, Debug, Clone, PartialEq, Eq)]
pub struct MultiLegArg {
    pub market: Pubkey,
    pub side: u8,
}

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    let instruction = PredictionMarketInstruction::try_from_slice(data)
        .map_err(|_| ProgramError::InvalidInstructionData)?;
    match instruction {
        PredictionMarketInstruction::CreateMarket {
            id,
            question,
            threshold_micro_usd,
            close_ts,
            mode,
            sigma_bps,
            source_id,
        } => create_market(
            program_id,
            accounts,
            id,
            &question,
            threshold_micro_usd,
            close_ts,
            mode,
            sigma_bps,
            source_id,
        ),
        PredictionMarketInstruction::PlaceBet { side, amount } => {
            place_bet(program_id, accounts, side, amount)
        }
        PredictionMarketInstruction::Resolve => resolve(program_id, accounts),
        PredictionMarketInstruction::CancelStale => cancel_stale(program_id, accounts),
        PredictionMarketInstruction::Claim => claim(program_id, accounts),
        PredictionMarketInstruction::CashOut => cash_out(program_id, accounts),
        PredictionMarketInstruction::FundPool => fund_pool(program_id, accounts),
        PredictionMarketInstruction::PlaceMultiBet { id, stake, legs } => {
            place_multi_bet(program_id, accounts, id, stake, legs)
        }
        PredictionMarketInstruction::ClaimMulti => claim_multi(program_id, accounts),
        PredictionMarketInstruction::CashOutMulti => cash_out_multi(program_id, accounts),
        PredictionMarketInstruction::WithdrawPool { amount } => {
            withdraw_pool(program_id, accounts, amount)
        }
        PredictionMarketInstruction::CreateConfig => create_config(program_id, accounts),
        PredictionMarketInstruction::UpdateConfig {
            max_payout_base,
            max_single_stake_base,
            max_multi_legs,
            max_multi_stake_base,
            aggregate_max_liability_base,
        } => update_config(
            program_id,
            accounts,
            max_payout_base,
            max_single_stake_base,
            max_multi_legs,
            max_multi_stake_base,
            aggregate_max_liability_base,
        ),
        PredictionMarketInstruction::PostPrice {
            price_micro_usd,
            price_ts,
            source_id,
        } => post_price(program_id, accounts, price_micro_usd, price_ts, source_id),
        PredictionMarketInstruction::ResolvePyth => resolve_pyth(program_id, accounts),
        PredictionMarketInstruction::UpdateBookCap { percent, total_liability_base, set_total } =>
            update_book_cap(program_id, accounts, percent, total_liability_base, set_total),
        PredictionMarketInstruction::UpdateSkew { max_bps, scale_usdc } =>
            update_skew(program_id, accounts, max_bps, scale_usdc),
        PredictionMarketInstruction::UpdateSigma { btc_bps, eth_bps, sol_bps, crypto_bps, stock_bps, massive_shift_bps } =>
            update_sigma(program_id, accounts, btc_bps, eth_bps, sol_bps, crypto_bps, stock_bps, massive_shift_bps),
    }
}

/// Load the config account, checking it is the config PDA and
/// that it is initialised. Every instruction that reads limits
/// takes the config account and calls this.
fn load_config(program_id: &Pubkey, account: &AccountInfo) -> Result<Config, ProgramError> {
    let (expected, _bump) = Config::config_pda(program_id);
    if *account.key != expected {
        return Err(PredictionMarketError::BadConfig.into());
    }
    let data = account.try_borrow_data()?;
    if data.len() < 121 {
        return Err(PredictionMarketError::BadConfig.into());
    }
    // Old 121 byte accounts pad with zeros, sigma floors and
    // massive shift then read their defaults until UpdateSigma
    // grows the account and sets them.
    let mut buf = vec![0u8; CONFIG_LEN];
    let n = data.len().min(CONFIG_LEN);
    buf[..n].copy_from_slice(&data[..n]);
    let config = Config::try_from_slice(&buf)
        .map_err(|_| ProgramError::InvalidAccountData)?;
    if config.discriminator != Config::DISCRIMINATOR {
        return Err(PredictionMarketError::BadConfig.into());
    }
    Ok(config)
}

fn save_config(account: &AccountInfo, config: &Config) -> ProgramResult {
    let bytes = borsh::to_vec(config).map_err(|_| ProgramError::InvalidAccountData)?;
    let mut data = account.try_borrow_mut_data()?;
    let n = data.len().min(bytes.len());
    data[..n].copy_from_slice(&bytes[..n]);
    Ok(())
}

/// Create the config account. Only the keeper wallet can do it,
/// and it can only be created once.
fn create_config(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let keeper = next_account_info(iter)?;
    let config_account = next_account_info(iter)?;
    let system_program = next_account_info(iter)?;
    let _rent_account = next_account_info(iter)?;
    if !keeper.is_signer {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    if *keeper.key != crate::state::keeper_pubkey() {
        return Err(PredictionMarketError::BadKeeper.into());
    }
    let (config_pda, bump) = Config::config_pda(program_id);
    if *config_account.key != config_pda {
        return Err(PredictionMarketError::BadConfig.into());
    }
    if config_account.lamports() != 0 {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let bump_arr = [bump];
    let seeds: [&[u8]; 2] = [CONFIG_SEED, &bump_arr];
    create_pda_account(
        keeper,
        config_account,
        system_program,
        program_id,
        &seeds,
        CONFIG_LEN,
    )?;
    let config = Config::new(*keeper.key, *keeper.key);
    save_config(config_account, &config)?;
    msg!(
        "Config created: max payout {} base units, max single stake {}, max multi legs {}",
        config.max_payout_base,
        config.max_single_stake_base,
        config.max_multi_legs
    );
    Ok(())
}

/// Update the limits in the config account. Only the config
/// admin can do it. A value of 0 keeps the current value.
fn update_config(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    max_payout_base: u64,
    max_single_stake_base: u64,
    max_multi_legs: u8,
    max_multi_stake_base: u64,
    aggregate_max_liability_base: u64,
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let admin = next_account_info(iter)?;
    let config_account = next_account_info(iter)?;
    if !admin.is_signer {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let mut config = load_config(program_id, config_account)?;
    if *admin.key != config.admin {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    if max_payout_base != 0 {
        if max_payout_base < 1_000_000 {
            return Err(PredictionMarketError::InvalidAmount.into());
        }
        config.max_payout_base = max_payout_base;
    }
    if max_single_stake_base != 0 {
        if max_single_stake_base < 1_000_000 {
            return Err(PredictionMarketError::InvalidAmount.into());
        }
        config.max_single_stake_base = max_single_stake_base;
    }
    if max_multi_legs != 0 {
        // MULTI_MAX_LEGS is the array capacity, 12, not a limit:
        // the config limit can never exceed the legs the account
        // can hold, so the range ends at the capacity.
        if !(MULTI_MIN_LEGS as u8..=MULTI_MAX_LEGS as u8).contains(&max_multi_legs) {
            return Err(PredictionMarketError::InvalidLegCount.into());
        }
        config.max_multi_legs = max_multi_legs;
    }
    if max_multi_stake_base != 0 {
        if max_multi_stake_base < 1_000_000 {
            return Err(PredictionMarketError::InvalidAmount.into());
        }
        config.max_multi_stake_base = max_multi_stake_base;
    }
    if aggregate_max_liability_base != 0 {
        if aggregate_max_liability_base < 1_000_000 {
            return Err(PredictionMarketError::InvalidAmount.into());
        }
        config.aggregate_max_liability_base = aggregate_max_liability_base;
    }
    save_config(config_account, &config)?;
    msg!("Config updated");
    Ok(())
}

fn update_book_cap(program_id: &Pubkey, accounts: &[AccountInfo], percent: u8, total_liability_base: u64, set_total: u8) -> ProgramResult {
    let iter = &mut accounts.iter();
    let admin = next_account_info(iter)?;
    let config_account = next_account_info(iter)?;
    if !admin.is_signer { return Err(PredictionMarketError::Unauthorized.into()); }
    let mut config = load_config(program_id, config_account)?;
    if *admin.key != config.admin { return Err(PredictionMarketError::Unauthorized.into()); }
    if percent != 0 {
        if percent > 100 { return Err(PredictionMarketError::InvalidAmount.into()); }
        config.set_book_cap_percent(percent);
    }
    if set_total == 1 { config.set_total_liability_base(total_liability_base); }
    save_config(config_account, &config)?;
    msg!("Book cap updated: percent {} total liability {}", config.book_cap_percent(), config.total_liability_base());
    Ok(())
}

fn update_skew(program_id: &Pubkey, accounts: &[AccountInfo], max_bps: u16, scale_usdc: u32) -> ProgramResult {
    let iter = &mut accounts.iter();
    let admin = next_account_info(iter)?;
    let config_account = next_account_info(iter)?;
    if !admin.is_signer { return Err(PredictionMarketError::Unauthorized.into()); }
    let mut config = load_config(program_id, config_account)?;
    if *admin.key != config.admin { return Err(PredictionMarketError::Unauthorized.into()); }
    if max_bps == 0 || max_bps > 2000 || scale_usdc == 0 {
        return Err(PredictionMarketError::InvalidAmount.into());
    }
    config.set_skew_max_bps(max_bps);
    config.set_skew_scale_usdc(scale_usdc);
    save_config(config_account, &config)?;
    msg!("Skew updated: max {} bps scale {} USDC", config.skew_max_bps(), config.skew_scale_usdc());
    Ok(())
}

fn update_sigma(program_id: &Pubkey, accounts: &[AccountInfo], btc_bps: u16, eth_bps: u16, sol_bps: u16, crypto_bps: u16, stock_bps: u16, massive_shift_bps: u16) -> ProgramResult {
    let iter = &mut accounts.iter();
    let admin = next_account_info(iter)?;
    let config_account = next_account_info(iter)?;
    let system_program = next_account_info(iter)?;
    if !admin.is_signer { return Err(PredictionMarketError::Unauthorized.into()); }
    let mut config = load_config(program_id, config_account)?;
    if *admin.key != config.admin { return Err(PredictionMarketError::Unauthorized.into()); }
    for v in [btc_bps, eth_bps, sol_bps, crypto_bps, stock_bps] {
        if v == 0 || v > 2000 { return Err(PredictionMarketError::InvalidAmount.into()); }
    }
    if massive_shift_bps == 0 || massive_shift_bps > 10000 {
        return Err(PredictionMarketError::InvalidAmount.into());
    }
    // Grow old 121 byte config, admin funds rent difference.
    if config_account.data_len() < CONFIG_LEN {
        let rent = Rent::get()?;
        let needed = rent.minimum_balance(CONFIG_LEN);
        if config_account.lamports() < needed {
            invoke(
                &system_instruction::transfer(admin.key, config_account.key, needed - config_account.lamports()),
                &[admin.clone(), config_account.clone(), system_program.clone()],
            )?;
        }
        config_account.realloc(CONFIG_LEN, false)?;
    }
    config.set_sigma_floors_bps(btc_bps, eth_bps, sol_bps, crypto_bps, stock_bps);
    config.set_massive_shift_bps(massive_shift_bps);
    save_config(config_account, &config)?;
    msg!("Sigma floors updated: btc {} eth {} sol {} crypto {} stock {} massive shift {}", btc_bps, eth_bps, sol_bps, crypto_bps, stock_bps, massive_shift_bps);
    Ok(())
}

fn add_book_liability(config_account: &AccountInfo, config: &mut Config, amount: u64) -> ProgramResult {
    let total = config.total_liability_base().checked_add(amount).ok_or(PredictionMarketError::ArithmeticOverflow)?;
    config.set_total_liability_base(total);
    save_config(config_account, config)
}
fn remove_book_liability(config_account: &AccountInfo, config: &mut Config, amount: u64) -> ProgramResult {
    let total = config.total_liability_base().saturating_sub(amount);
    config.set_total_liability_base(total);
    save_config(config_account, config)
}


/// Post a CoinGecko price on chain. Only the keeper can do it.
/// The price is bound to its source id by the PDA seeds, and
/// to its timestamp by the stored price_ts. Callers read this
/// account and check freshness and, for settlement, that the
/// price_ts is the market close.
fn post_price(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    price_micro_usd: i64,
    price_ts: i64,
    source_id: [u8; 32],
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let keeper = next_account_info(iter)?;
    let config_account = next_account_info(iter)?;
    let price_account = next_account_info(iter)?;
    let system_program = next_account_info(iter)?;
    let _rent_account = next_account_info(iter)?;
    if !keeper.is_signer {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    if *keeper.key != crate::state::keeper_pubkey() {
        return Err(PredictionMarketError::BadKeeper.into());
    }
    let config = load_config(program_id, config_account)?;
    if config.keeper != *keeper.key {
        return Err(PredictionMarketError::BadKeeper.into());
    }
    if price_micro_usd <= 0 || price_ts <= 0 {
        return Err(PredictionMarketError::PostedPriceNonPositive.into());
    }
    let clock = Clock::get()?;
    if price_ts > clock.unix_timestamp {
        return Err(PredictionMarketError::PostedPriceTimestampOutOfRange.into());
    }
    let (price_pda, bump) = PostedPriceAccount::posted_price_pda(program_id, &source_id);
    if *price_account.key != price_pda {
        return Err(PredictionMarketError::PostedPriceInvalid.into());
    }
    let posted = PostedPriceAccount::new(source_id, price_micro_usd, price_ts, clock.unix_timestamp);
    if price_account.lamports() == 0 {
        let bump_arr = [bump];
        let seeds: [&[u8]; 3] = [POSTED_PRICE_SEED, &source_id, &bump_arr];
        create_pda_account(
            keeper,
            price_account,
            system_program,
            program_id,
            &seeds,
            POSTED_PRICE_LEN,
        )?;
    }
    let mut data = price_account.try_borrow_mut_data()?;
    posted
        .serialize(&mut &mut data[..POSTED_PRICE_LEN])
        .map_err(|_| ProgramError::InvalidAccountData)?;
    msg!(
        "Price posted: source {} price {} micro USD at {}",
        crate::state::source_id_str(&source_id),
        price_micro_usd,
        price_ts
    );
    Ok(())
}

/// Market PDA for a creator and a market id, seeds
/// ["market", creator, id_le]. Sibling markets are derived
/// from the same creator as the market being bet on, so the
/// program can check a passed sibling account really is the
/// sibling market and not a different market, or an empty
/// account a caller made up.
fn market_pda_for(program_id: &Pubkey, creator: &Pubkey, id: u64) -> Pubkey {
    Pubkey::find_program_address(
        &[MARKET_SEED, creator.as_ref(), &id.to_le_bytes()],
        program_id,
    )
    .0
}

/// Liabilities of one sibling market account, fix 3, 5 Dec
/// 2026. The account key must be the PDA derived from the
/// market creator and the sibling id, so a caller cannot
/// substitute a different market or omit a loaded sibling by
/// passing a different address. An account that does not exist
/// yet, the keeper has not created that duration this epoch,
/// counts 0. An existing account counts only when it is open
/// and still before close: a resolved market pays from its own
/// recorded outcome, a stuck past close market refunds on
/// cancel, neither is new exposure for this asset.
fn sibling_liabilities(
    account: &AccountInfo,
    expected_pda: &Pubkey,
    clock_unix: i64,
) -> Result<(u64, u64), ProgramError> {
    if account.key != expected_pda {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    if account.lamports() == 0 {
        return Ok((0, 0));
    }
    let market = load_market(account)?;
    if market.status != STATUS_OPEN || clock_unix >= market.close_ts {
        return Ok((0, 0));
    }
    Ok((market.yes_liability(), market.no_liability()))
}

/// Sum the liabilities of the sibling markets of one market,
/// from the trailing sibling accounts, in the order
/// sibling_market_ids returns them. A market with no series
/// siblings takes no accounts and sums 0, so old markets keep
/// pricing from their own book only. The count must match
/// exactly, otherwise the caller passed the wrong accounts.
fn sum_sibling_liabilities(
    program_id: &Pubkey,
    creator: &Pubkey,
    market_id: u64,
    clock_unix: i64,
    siblings: &[AccountInfo],
) -> Result<(u64, u64), ProgramError> {
    let ids = sibling_market_ids(market_id, clock_unix);
    if siblings.len() != ids.len() {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let mut yes = 0u64;
    let mut no = 0u64;
    for (i, id) in ids.iter().enumerate() {
        let expected = market_pda_for(program_id, creator, *id);
        let (y, n) = sibling_liabilities(&siblings[i], &expected, clock_unix)?;
        yes = yes.saturating_add(y);
        no = no.saturating_add(n);
    }
    Ok((yes, no))
}

/// Expected sibling accounts for a multi bet, fix 3, 5 Dec
/// 2026: for each leg market, the sibling ids of its asset
/// that are not themselves a leg market, as PDAs under that
/// leg market's creator, in leg order then duration order,
/// deduped. The caller passes them after the leg markets, in
/// this order. Each entry carries the source id of the asset it
/// belongs to, so the caller can sum the aggregate per asset.
fn multi_expected_siblings(
    program_id: &Pubkey,
    markets: &[Market],
    clock_unix: i64,
) -> Vec<(Pubkey, [u8; 32])> {
    let mut expected: Vec<(Pubkey, [u8; 32])> = Vec::new();
    for market in markets {
        for sid in sibling_market_ids(market.market_id(), clock_unix) {
            if markets.iter().any(|m| m.market_id() == sid) {
                continue;
            }
            let pda = market_pda_for(program_id, &market.creator, sid);
            if expected.iter().any(|(p, _)| *p == pda) {
                continue;
            }
            expected.push((pda, market.source_id));
        }
    }
    expected
}

fn load_market(account: &AccountInfo) -> Result<Market, ProgramError> {
    let data = account.try_borrow_data()?;
    if data.len() < MARKET_LEN {
        return Err(PredictionMarketError::MarketNotOpen.into());
    }
    let market = Market::try_from_slice(&data[..MARKET_LEN])
        .map_err(|_| ProgramError::InvalidAccountData)?;
    if market.discriminator != Market::DISCRIMINATOR {
        return Err(ProgramError::UninitializedAccount);
    }
    Ok(market)
}

fn save_market(account: &AccountInfo, market: &Market) -> ProgramResult {
    let mut data = account.try_borrow_mut_data()?;
    market
        .serialize(&mut &mut data[..MARKET_LEN])
        .map_err(|_| ProgramError::InvalidAccountData)?;
    Ok(())
}

fn load_position(account: &AccountInfo) -> Result<Position, ProgramError> {
    let data = account.try_borrow_data()?;
    if data.len() < POSITION_LEN {
        return Err(ProgramError::InvalidAccountData);
    }
    let position = Position::try_from_slice(&data[..POSITION_LEN])
        .map_err(|_| ProgramError::InvalidAccountData)?;
    if position.discriminator != Position::DISCRIMINATOR {
        return Err(ProgramError::UninitializedAccount);
    }
    Ok(position)
}

fn save_position(account: &AccountInfo, position: &Position) -> ProgramResult {
    let mut data = account.try_borrow_mut_data()?;
    if data.len() < POSITION_LEN {
        return Err(ProgramError::InvalidAccountData);
    }
    position
        .serialize(&mut &mut data[..POSITION_LEN])
        .map_err(|_| ProgramError::InvalidAccountData)?;
    Ok(())
}

fn load_multi(account: &AccountInfo) -> Result<MultiBet, ProgramError> {
    let data = account.try_borrow_data()?;
    if data.len() < MULTI_BET_LEN {
        return Err(ProgramError::InvalidAccountData);
    }
    let multi = MultiBet::try_from_slice(&data[..MULTI_BET_LEN])
        .map_err(|_| ProgramError::InvalidAccountData)?;
    if multi.discriminator != MultiBet::DISCRIMINATOR {
        return Err(ProgramError::UninitializedAccount);
    }
    Ok(multi)
}

fn save_multi(account: &AccountInfo, multi: &MultiBet) -> ProgramResult {
    let mut data = account.try_borrow_mut_data()?;
    multi
        .serialize(&mut &mut data[..MULTI_BET_LEN])
        .map_err(|_| ProgramError::InvalidAccountData)?;
    Ok(())
}

/// House authority PDA, seeds ["house"]. It is also the address of the
/// HousePool token account, and the token account owner.
fn house_pda(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[HOUSE_SEED], program_id)
}

fn house_signer_seeds<'a>(bump: &'a [u8]) -> [&'a [u8]; 2] {
    [HOUSE_SEED, bump]
}

/// USDC balance of a token account, in base units.
fn token_balance(account: &AccountInfo) -> Result<u64, ProgramError> {
    let data = account.try_borrow_data()?;
    let token = spl_token::state::Account::unpack(&data)
        .map_err(|_| ProgramError::InvalidAccountData)?;
    Ok(token.amount)
}

fn create_pda_account<'a>(
    payer: &AccountInfo<'a>,
    new_account: &AccountInfo<'a>,
    system_program: &AccountInfo<'a>,
    program_id: &Pubkey,
    seeds: &[&[u8]],
    space: usize,
) -> ProgramResult {
    let rent = Rent::get()?;
    let lamports = rent.minimum_balance(space);
    invoke_signed(
        &system_instruction::create_account(
            payer.key,
            new_account.key,
            lamports,
            space as u64,
            program_id,
        ),
        &[payer.clone(), new_account.clone(), system_program.clone()],
        &[seeds],
    )
}

/// Build the signer seeds for a market PDA. `id_bytes` must be the
/// little-endian bytes of the market id, kept alive by the caller.
fn market_signer_seeds<'a>(
    creator: &'a Pubkey,
    id_bytes: &'a [u8],
    bump: &'a [u8],
) -> [&'a [u8]; 4] {
    [MARKET_SEED, creator.as_ref(), id_bytes, bump]
}

fn check_token_mint(account: &AccountInfo, expected_mint: &Pubkey) -> ProgramResult {
    let data = account.try_borrow_data()?;
    if data.len() < 32 {
        return Err(PredictionMarketError::InvalidMint.into());
    }
    let mint = Pubkey::new_from_array(data[0..32].try_into().unwrap());
    if &mint != expected_mint {
        return Err(PredictionMarketError::InvalidMint.into());
    }
    Ok(())
}

fn create_market(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    id: u64,
    question: &str,
    threshold_micro_usd: u64,
    close_ts: i64,
    mode: u8,
    sigma_bps: u32,
    source_id: [u8; 32],
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let creator = next_account_info(iter)?;
    let market_account = next_account_info(iter)?;
    let vault_account = next_account_info(iter)?;
    let mint_account = next_account_info(iter)?;
    let _token_program = next_account_info(iter)?;
    let system_program = next_account_info(iter)?;
    let rent_account = next_account_info(iter)?;

    if !creator.is_signer {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    if question.is_empty() || question.len() > MAX_QUESTION_LEN {
        return Err(PredictionMarketError::QuestionTooLong.into());
    }
    if threshold_micro_usd == 0 {
        return Err(PredictionMarketError::InvalidThreshold.into());
    }
    if mode != MODE_HOUSE {
        return Err(PredictionMarketError::InvalidMode.into());
    }
    // Realised vol, Realised vol fix 1, 5 Dec 2026: 0 means unset,
    // fallback to the hardcoded sigma, anything else must be
    // in the clamp range, 50 to 200 bps per hour.
    if sigma_bps != 0
        && !(crate::state::REALISED_VOL_MIN_BPS..=crate::state::REALISED_VOL_MAX_BPS)
            .contains(&sigma_bps)
    {
        return Err(PredictionMarketError::InvalidSigma.into());
    }
    let clock = Clock::get()?;
    if close_ts <= clock.unix_timestamp {
        return Err(PredictionMarketError::InvalidCloseTime.into());
    }
    if *mint_account.key != crate::state::usdc_mint_devnet() {
        return Err(PredictionMarketError::InvalidMint.into());
    }
    if market_account.lamports() != 0 {
        return Err(PredictionMarketError::Unauthorized.into());
    }

    let (market_pda, market_bump) = Pubkey::find_program_address(
        &[MARKET_SEED, creator.key.as_ref(), &id.to_le_bytes()],
        program_id,
    );
    if market_pda != *market_account.key {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let (vault_pda, vault_bump) =
        Pubkey::find_program_address(&[VAULT_SEED, market_pda.as_ref()], program_id);
    if vault_pda != *vault_account.key {
        return Err(PredictionMarketError::Unauthorized.into());
    }

    let id_bytes = id.to_le_bytes();
    let bump = [market_bump];
    create_pda_account(
        creator,
        market_account,
        system_program,
        program_id,
        &market_signer_seeds(creator.key, &id_bytes, &bump),
        MARKET_LEN,
    )?;

    // Vault token account, owned by the market PDA.
    let rent = Rent::get()?;
    let vault_lamports = rent.minimum_balance(spl_token::state::Account::LEN);
    let vault_seeds: [&[u8]; 3] = [VAULT_SEED, market_pda.as_ref(), &[vault_bump]];
    invoke_signed(
        &system_instruction::create_account(
            creator.key,
            vault_account.key,
            vault_lamports,
            spl_token::state::Account::LEN as u64,
            &spl_token::id(),
        ),
        &[
            creator.clone(),
            vault_account.clone(),
            system_program.clone(),
        ],
        &[&vault_seeds[..]],
    )?;
    invoke(
        &spl_token::instruction::initialize_account(
            &spl_token::id(),
            vault_account.key,
            mint_account.key,
            &market_pda,
        )?,
        &[
            vault_account.clone(),
            mint_account.clone(),
            market_account.clone(),
            rent_account.clone(),
        ],
    )?;

    // The source id is passed by the caller, 8 Dec 2026: the
    // program never hardcodes asset names, the Top 20 list
    // changes daily and markets follow it with no code change
    // and no redeploy. All zeros means legacy: derive from the
    // market id, so old SOL, ETH and BTC markets keep working.
    // Anything else must be a non-empty, printable ASCII id,
    // zero padded, with no non-zero byte after the first zero.
    // An invalid id is rejected, never silently stored as SOL.
    // The source id is stored on the market, offset 208, 32
    // bytes, and every price check after creation reads it from
    // there, never a fixed value. No market size change.
    let resolved_source_id = if source_id == [0u8; 32] {
        source_id_for_market_id(id)
    } else {
        let end = source_id.iter().position(|b| *b == 0).unwrap_or(32);
        if end == 0
            || !source_id[..end].iter().all(|b| (0x20..=0x7e).contains(b))
            || source_id[end..].iter().any(|b| *b != 0)
        {
            return Err(PredictionMarketError::InvalidSourceId.into());
        }
        source_id
    };
    let mut market = Market::new(
        *creator.key,
        question,
        threshold_micro_usd,
        close_ts,
        market_bump,
        vault_bump,
        resolved_source_id,
    );
    market.set_id(id);
    market.set_mode(mode);
    market.set_sigma_bps(sigma_bps);
    save_market(market_account, &market)?;
    msg!(
        "Market created: {} closes at {}, threshold {} micro USD, mode {}",
        question,
        close_ts,
        threshold_micro_usd,
        mode
    );
    Ok(())
}

/// A claimed position takes no more bets. Claimed-position fix,
/// 5 Dec 2026: PlaceBet calls this on an existing position, CashOut
/// and Claim already refuse a claimed position with the same error,
/// and PlaceMultiBet needs no equivalent check because it only ever
/// creates a fresh multi account (an existing one fails with
/// Unauthorized), while CashOutMulti and ClaimMulti refuse a settled
/// slip with MultiAlreadySettled, code 28. Reuse AlreadyClaimed,
/// code 5, so clients match on one error for a spent position.
fn reject_claimed_position(position: &Position) -> Result<(), PredictionMarketError> {
    if position.is_claimed() {
        return Err(PredictionMarketError::AlreadyClaimed);
    }
    Ok(())
}

fn place_bet(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    side: u8,
    amount: u64,
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let bettor = next_account_info(iter)?;
    let market_account = next_account_info(iter)?;
    let position_account = next_account_info(iter)?;
    let bettor_token_account = next_account_info(iter)?;
    let vault_account = next_account_info(iter)?;
    let _token_program = next_account_info(iter)?;
    let system_program = next_account_info(iter)?;
    let _rent_account = next_account_info(iter)?;
    // House mode only, trailing accounts: keeper posted price
    // account, HousePool, config, then siblings.
    let price_account = iter.next();
    let house_pool = iter.next();
    let config_account = iter.next();

    if !bettor.is_signer {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    if side != SIDE_YES && side != SIDE_NO {
        return Err(PredictionMarketError::InvalidSide.into());
    }
    if amount == 0 {
        return Err(PredictionMarketError::InvalidAmount.into());
    }
    let mut market = load_market(market_account)?;
    let clock = Clock::get()?;
    if market.status != STATUS_OPEN || clock.unix_timestamp >= market.close_ts {
        return Err(PredictionMarketError::MarketNotOpen.into());
    }
    check_token_mint(bettor_token_account, &crate::state::usdc_mint_devnet())?;
    check_token_mint(vault_account, &crate::state::usdc_mint_devnet())?;

    // Max bet, on chain odds, pool solvency. The only per bet
    // safety is the 1000 USDC payout cap, decided 4 Dec 2026 and
    // raised for Agora: there is no per market net liability cap
    // and no per market total stakes cap. A bet is refused only
    // if the pool cannot cover its capped payout after the stake
    // lands in the pool. Fix 3, 5 Dec 2026, adds the aggregate
    // exposure cap on top: 1500 USDC per asset per direction
    // across all four open markets of that asset, checked below
    // after the odds lock. The caps live in the config account,
    // not in the code, so they can change without a redeploy.
    let time_left = market.close_ts - clock.unix_timestamp;
    let price_account = price_account.ok_or(PredictionMarketError::PostedPriceInvalid)?;
    let pool = house_pool.ok_or(PredictionMarketError::PoolInsufficient)?;
    let config_account = config_account.ok_or(PredictionMarketError::BadConfig)?;
    let mut config = load_config(program_id, config_account)?;
    let max_bet = if time_left < HOUSE_LAST_MIN_SECS {
        HOUSE_MAX_BET_LAST_MIN_BASE
    } else {
        config.max_single_stake_base
    };
    if amount > max_bet {
        return Err(PredictionMarketError::MaxBetExceeded.into());
    }
    let (house_pda, _bump) = house_pda(program_id);
    if *pool.key != house_pda {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    check_token_mint(pool, &crate::state::usdc_mint_devnet())?;
    // Aggregate exposure, fix 3, 5 Dec 2026: the three sibling
    // markets of this asset, same creator, other three
    // durations, are trailing accounts after the pool. The
    // program derives their PDAs from the market creator and
    // the sibling ids, so a caller cannot omit a loaded
    // sibling. The odds skew reads the aggregate book for the
    // asset, and the cap check below reads it too.
    let sibling_accounts: &[AccountInfo] = iter.as_slice();
    let (sib_yes, sib_no) = sum_sibling_liabilities(
        program_id,
        &market.creator,
        market.market_id(),
        clock.unix_timestamp,
        sibling_accounts,
    )?;
    let agg_yes = market.yes_liability().saturating_add(sib_yes);
    let agg_no = market.no_liability().saturating_add(sib_no);
    let (price_pda, _bump) = PostedPriceAccount::posted_price_pda(program_id, &market.source_id);
    if *price_account.key != price_pda {
        return Err(PredictionMarketError::PostedPriceInvalid.into());
    }
    let price_data = price_account.try_borrow_data()?;
    let price = posted_price_from_account(
        &price_data,
        &market.source_id,
        clock.unix_timestamp,
        MAX_POSTED_PRICE_AGE_SECS,
    )?;
    let locked_odds_milli = house_odds_milli_with_sigma_and_skew(
        price.price_micro_usd,
        market.threshold_micro_usd,
        time_left,
        agg_yes,
        agg_no,
        side,
        config.effective_sigma_bps(&market),
        config.skew_max_bps(),
        config.skew_scale_usdc() as u64 * 1_000_000,
    )?;
    // Pool solvency, on the capped payout only: after this stake
    // lands in the pool, the pool must cover the capped payouts
    // owed on the winning side. A 20 USDC bet at 50x owes 1000
    // capped, not more, so that is what the pool must cover.
    let capped_payout = std::cmp::min(
        (amount as u128)
            .saturating_mul(locked_odds_milli as u128)
            .saturating_div(1000) as u64,
        config.max_payout_base,
    );
    // Aggregate exposure cap, fix 3, 5 Dec 2026: this bet is
    // refused when the aggregate liability already owed on its
    // side of its asset plus the capped payout this bet would
    // add goes past 1500 USDC. The market stays open for bets
    // on the other side. Exactly at the cap is allowed.
    let agg_side = if side == SIDE_YES { agg_yes } else { agg_no };
    if agg_side.saturating_add(capped_payout) > config.aggregate_max_liability_base {
        return Err(PredictionMarketError::AggregateExposureCapExceeded.into());
    }
    let new_liability = match side {
        SIDE_YES => market.yes_liability(),
        SIDE_NO => market.no_liability(),
        _ => 0,
    }
    .saturating_add(capped_payout);
    let pool_balance = token_balance(pool)?;
    if new_liability > pool_balance.saturating_add(amount) {
        return Err(PredictionMarketError::PoolInsufficient.into());
    }
    if !book_cap_allows(config.total_liability_base(), capped_payout, pool_balance.saturating_add(amount), config.book_cap_percent()) {
        return Err(PredictionMarketError::BookCapExceeded.into());
    }
    let pool_account = pool;

    let (position_pda, position_bump) = Pubkey::find_program_address(
        &[
            POSITION_SEED,
            market_account.key.as_ref(),
            bettor.key.as_ref(),
        ],
        program_id,
    );
    if position_pda != *position_account.key {
        return Err(PredictionMarketError::Unauthorized.into());
    }

    let is_new = position_account.lamports() == 0;
    let mut position = if is_new {
        let bump = [position_bump];
        let seeds: [&[u8]; 4] = [
            POSITION_SEED,
            market_account.key.as_ref(),
            bettor.key.as_ref(),
            &bump,
        ];
        create_pda_account(
            bettor,
            position_account,
            system_program,
            program_id,
            &seeds,
            POSITION_LEN,
        )?;
        Position::new(*market_account.key, *bettor.key, side)
    } else {
        let p = load_position(position_account)?;
        if p.side != side {
            return Err(PredictionMarketError::InvalidSide.into());
        }
        if p.bettor != *bettor.key || p.market != *market_account.key {
            return Err(PredictionMarketError::Unauthorized.into());
        }
        // Claimed-position fix, 5 Dec 2026: a position that was
        // already claimed, by a cash out or a claim, takes no more
        // bets. Without this a new stake lands in a position that
        // CashOut and Claim both refuse as AlreadyClaimed, so the
        // stake sits in the pool with no way out. Reuse
        // AlreadyClaimed, code 5. Checked here, before any funds
        // move, so a refused bet costs nothing but the fee.
        reject_claimed_position(&p)?;
        p
    };

    // The stake goes to the HousePool. Losing stakes stay in the
    // pool and fund future winner payouts and house profit.
    let stake_destination = pool_account;
    // transfer_checked needs a mint account, which PlaceBet does not pass
    // in, and the old code passed the token program as the authority.
    // Use plain transfer instead. The mint is already checked above
    // with check_token_mint on both token accounts, so this is safe.
    invoke(
        &spl_token::instruction::transfer(
            &spl_token::id(),
            bettor_token_account.key,
            stake_destination.key,
            bettor.key,
            &[],
            amount,
        )?,
        &[
            bettor_token_account.clone(),
            stake_destination.clone(),
            bettor.clone(),
        ],
    )?;

    if side == SIDE_YES {
        market.total_yes = market
            .total_yes
            .checked_add(amount)
            .ok_or(PredictionMarketError::ArithmeticOverflow)?;
        position.amount_yes = position
            .amount_yes
            .checked_add(amount)
            .ok_or(PredictionMarketError::ArithmeticOverflow)?;
        let payout = std::cmp::min(
            (amount as u128)
                .saturating_mul(locked_odds_milli as u128)
                .saturating_div(1000) as u64,
            config.max_payout_base,
        );
        market.set_yes_liability(
            market
                .yes_liability()
                .checked_add(payout)
                .ok_or(PredictionMarketError::ArithmeticOverflow)?,
        );
    } else {
        market.total_no = market
            .total_no
            .checked_add(amount)
            .ok_or(PredictionMarketError::ArithmeticOverflow)?;
        position.amount_no = position
            .amount_no
            .checked_add(amount)
            .ok_or(PredictionMarketError::ArithmeticOverflow)?;
        let payout = std::cmp::min(
            (amount as u128)
                .saturating_mul(locked_odds_milli as u128)
                .saturating_div(1000) as u64,
            config.max_payout_base,
        );
        market.set_no_liability(
            market
                .no_liability()
                .checked_add(payout)
                .ok_or(PredictionMarketError::ArithmeticOverflow)?,
        );
    }
    // Lock the odds, weighted average if adding to an existing
    // position placed at different odds, so the payout is always
    // total stake x average locked odds.
    let old_stake = position.stake().saturating_sub(amount);
    let new_locked = if old_stake == 0 {
        locked_odds_milli
    } else {
        ((old_stake as u128)
            .saturating_mul(position.locked_odds_milli as u128)
            .saturating_add((amount as u128).saturating_mul(locked_odds_milli as u128))
            .saturating_div(position.stake() as u128)) as u32
    };
    position.locked_odds_milli = new_locked;
    save_market(market_account, &market)?;
    save_position(position_account, &position)?;
    add_book_liability(config_account, &mut config, capped_payout)?;
    msg!(
        "Bet placed: side {} amount {} locked odds {} milli",
        side,
        amount,
        position.locked_odds_milli
    );
    Ok(())
}


fn resolve(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let resolver = next_account_info(iter)?;
    let market_account = next_account_info(iter)?;
    let price_account = next_account_info(iter)?;

    if !resolver.is_signer {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    if *resolver.key != crate::state::keeper_pubkey() {
        return Err(PredictionMarketError::BadKeeper.into());
    }
    let mut market = load_market(market_account)?;
    match market.status {
        STATUS_RESOLVED => return Err(PredictionMarketError::AlreadyResolved.into()),
        STATUS_CANCELLED => return Err(PredictionMarketError::MarketNotOpen.into()),
        _ => {}
    }
    let clock = Clock::get()?;
    if clock.unix_timestamp < market.close_ts {
        return Err(PredictionMarketError::TooEarlyToResolve.into());
    }
    // Settlement pinning: only the CoinGecko price at close
    // settles the market, price_ts at or after close and no more
    // than 300 seconds after it. Late settlement, item 3, 9 Dec
    // 2026: the price is judged by price time, not wall clock,
    // so the load here uses the settlement loader with no 600
    // second clock check, a close price posted late still
    // settles. The 600 second check stays on the live price
    // paths, betting and cash out. A price from before close
    // fails PostedPriceTooOld, a later price fails
    // SettlementPriceNotFirst. If the close price is missed,
    // the market stays open until the grace period ends, then
    // it can be cancelled.
    let (price_pda, _bump) = PostedPriceAccount::posted_price_pda(program_id, &market.source_id);
    if *price_account.key != price_pda {
        return Err(PredictionMarketError::PostedPriceInvalid.into());
    }
    let price_data = price_account.try_borrow_data()?;
    let price = posted_price_from_account_for_settlement(
        &price_data,
        &market.source_id,
        clock.unix_timestamp,
    )?;
    validate_settlement_price(&price, market.close_ts, clock.unix_timestamp)?;

    market.winning_side = if price.price_micro_usd > market.threshold_micro_usd as i64 {
        SIDE_YES
    } else {
        SIDE_NO
    };
    market.resolved_price_micro = price.price_micro_usd;
    market.resolved_at = clock.unix_timestamp;
    market.status = STATUS_RESOLVED;
    save_market(market_account, &market)?;
    msg!(
        "Market resolved: price {} micro USD, threshold {}, winner {}",
        price.price_micro_usd,
        market.threshold_micro_usd,
        market.winning_side
    );
    Ok(())
}

/// Resolve on a Pyth price update, first-crossing at close, the
/// Gerda-fast path (Gerda proved it 6 Dec 2026, 7 seconds after
/// close). Any signer may call it: the trust root is the
/// verified Pyth update, not the keeper, so no keeper check
/// here. The keeper fetches the first signed update at or after
/// close from Hermes, posts it through the Pyth receiver
/// program, and passes the posted account here. The feed id is
/// derived from the market's stored source id, so a market whose
/// source id has no feed (32 of 40 assets) is rejected with
/// OracleFeedNotAvailable and settles through the CoinGecko
/// Resolve path. The first-crossing rule is enforced in
/// validate_pyth_settlement_price, so no one can pick a later,
/// more favourable price.
fn resolve_pyth(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let _ = program_id;
    let iter = &mut accounts.iter();
    let resolver = next_account_info(iter)?;
    let market_account = next_account_info(iter)?;
    let price_account = next_account_info(iter)?;

    if !resolver.is_signer {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let mut market = load_market(market_account)?;
    match market.status {
        STATUS_RESOLVED => return Err(PredictionMarketError::AlreadyResolved.into()),
        STATUS_CANCELLED => return Err(PredictionMarketError::MarketNotOpen.into()),
        _ => {}
    }
    let clock = Clock::get()?;
    if clock.unix_timestamp < market.close_ts {
        return Err(PredictionMarketError::TooEarlyToResolve.into());
    }
    let feed_id = feed_id_for_source_id(&market.source_id)
        .ok_or(PredictionMarketError::OracleFeedNotAvailable)?;
    let price_data = price_account.try_borrow_data()?;
    let price = validate_price_update(
        price_account.owner,
        &price_data,
        clock.unix_timestamp,
        &feed_id,
    )?;
    validate_pyth_settlement_price(&price, market.close_ts)?;

    market.winning_side = if price.price_micro_usd > market.threshold_micro_usd as i64 {
        SIDE_YES
    } else {
        SIDE_NO
    };
    market.resolved_price_micro = price.price_micro_usd;
    market.resolved_at = clock.unix_timestamp;
    market.status = STATUS_RESOLVED;
    save_market(market_account, &market)?;
    msg!(
        "Market resolved via Pyth: price {} micro USD, threshold {}, winner {}",
        price.price_micro_usd,
        market.threshold_micro_usd,
        market.winning_side
    );
    Ok(())
}

fn cancel_stale(_program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let caller = next_account_info(iter)?;
    let market_account = next_account_info(iter)?;

    if !caller.is_signer {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let mut market = load_market(market_account)?;
    match market.status {
        STATUS_RESOLVED => return Err(PredictionMarketError::AlreadyResolved.into()),
        STATUS_CANCELLED => return Err(PredictionMarketError::MarketNotOpen.into()),
        _ => {}
    }
    let clock = Clock::get()?;
    if clock.unix_timestamp < market.grace_deadline {
        return Err(PredictionMarketError::TooEarlyToResolve.into());
    }
    market.status = STATUS_CANCELLED;
    save_market(market_account, &market)?;
    msg!("Market cancelled after grace period; bettors can claim refunds");
    Ok(())
}

fn claim(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let bettor = next_account_info(iter)?;
    let market_account = next_account_info(iter)?;
    let position_account = next_account_info(iter)?;
    let vault_account = next_account_info(iter)?;
    let bettor_token_account = next_account_info(iter)?;
    let _token_program = next_account_info(iter)?;
    // House mode only, trailing accounts: the HousePool token
    // account, then the config account, so the claim payout
    // cap is read from the config, not a constant.
    let house_pool = iter.next();
    let config_account = iter.next();

    if !bettor.is_signer {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let mut market = load_market(market_account)?;
    let mut position = load_position(position_account)?;
    if position.bettor != *bettor.key || position.market != *market_account.key {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    if position.is_claimed() {
        return Err(PredictionMarketError::AlreadyClaimed.into());
    }
    check_token_mint(bettor_token_account, &crate::state::usdc_mint_devnet())?;
    check_token_mint(vault_account, &crate::state::usdc_mint_devnet())?;
    let config_account = config_account.ok_or(PredictionMarketError::BadConfig)?;
    let mut config = load_config(program_id, config_account)?;

    // Payout is stake x locked odds from the pool, loser gets 0.
    // Losing stakes stay in the pool, they fund future winner
    // payouts and house profit. A market with no bets on the winning
    // side is a house profit, not a stuck pot: the house pays nobody
    // and keeps every stake already in the pool.
    let payout = house_claim_payout(
        market.status,
        position.side,
        market.winning_side,
        position.stake(),
        position.locked_odds_milli,
        config.max_payout_base,
    )?;
    let pool = house_pool.ok_or(PredictionMarketError::PoolInsufficient)?;
    let (house_pda, house_bump) = house_pda(program_id);
    if *pool.key != house_pda {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    check_token_mint(pool, &crate::state::usdc_mint_devnet())?;
    if payout > token_balance(pool)? {
        return Err(PredictionMarketError::PoolInsufficient.into());
    }

    position.claimed = 1;
    if payout > 0 {
        let bump = [house_bump];
        let seeds = house_signer_seeds(&bump);
        invoke_signed(
            &spl_token::instruction::transfer(
                &spl_token::id(),
                pool.key,
                bettor_token_account.key,
                pool.key,
                &[],
                payout,
            )?,
            &[
                pool.clone(),
                bettor_token_account.clone(),
                pool.clone(),
            ],
            &[&seeds[..]],
        )?;
        market.total_claimed = market
            .total_claimed
            .checked_add(payout)
            .ok_or(PredictionMarketError::ArithmeticOverflow)?;
    }
    save_market(market_account, &market)?;
    save_position(position_account, &position)?;
    let promised = std::cmp::min(position.house_payout(), config.max_payout_base);
    remove_book_liability(config_account, &mut config, promised)?;
    msg!("Claim paid {} base units to {}", payout, bettor.key);
    Ok(())
}

fn cash_out(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let bettor = next_account_info(iter)?;
    let market_account = next_account_info(iter)?;
    let position_account = next_account_info(iter)?;
    let pool_account = next_account_info(iter)?;
    let bettor_token_account = next_account_info(iter)?;
    let _token_program = next_account_info(iter)?;
    let price_account = next_account_info(iter)?;
    // The config account comes after the price account, before
    // the sibling markets, so the cash out payout cap is read
    // from the config, not a constant. The frontend passes it
    // in this order, see frontend/src/lib/solana.ts cashOutIx.
    let config_account = next_account_info(iter)?;

    if !bettor.is_signer {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let mut market = load_market(market_account)?;
    let mut position = load_position(position_account)?;
    if position.bettor != *bettor.key || position.market != *market_account.key {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    if position.is_claimed() {
        return Err(PredictionMarketError::AlreadyClaimed.into());
    }
    let clock = Clock::get()?;
    if market.status != STATUS_OPEN || clock.unix_timestamp >= market.close_ts {
        return Err(PredictionMarketError::MarketNotOpen.into());
    }
    let (house_pda, house_bump) = house_pda(program_id);
    if *pool_account.key != house_pda {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    check_token_mint(bettor_token_account, &crate::state::usdc_mint_devnet())?;
    check_token_mint(pool_account, &crate::state::usdc_mint_devnet())?;
    let mut config = load_config(program_id, config_account)?;

    // Current odds, computed on chain from the live CoinGecko price, time
    // left and liability skew, same formula as PlaceBet. The frontend
    // shows the same number, but the program never trusts it.
    // Cash out v2, 5 Dec 2026: the bettor's own capped payout is
    // excluded from its side liability before pricing. Locked odds were
    // set before that stake landed, so pricing current odds with
    // it in would pay the bettor for moving the market with their
    // own bet. In an empty market that paid 6.17 USDC back on a
    // 5 USDC stake at once, with no price move. Excluded, locked
    // equals current when nothing moved, and immediate cash out
    // is 0.95 x stake, never more.
    // Cash out v3, 5 Dec 2026: the price for a cash out must be
    // at most 300 seconds old, per asset. The 600 second resolve
    // limit is far too lax for a live price trade. A stale price
    // fails here with CashoutPriceStale, cash out is paused,
    // never priced on a stale figure.
    let (price_pda, _bump) = PostedPriceAccount::posted_price_pda(program_id, &market.source_id);
    if *price_account.key != price_pda {
        return Err(PredictionMarketError::PostedPriceInvalid.into());
    }
    let price_data = price_account.try_borrow_data()?;
    let price = posted_price_from_account(
        &price_data,
        &market.source_id,
        clock.unix_timestamp,
        MAX_CASHOUT_PRICE_AGE_SECS,
    )?;
    let time_left = market.close_ts - clock.unix_timestamp;
    // Inventory skew, fix 2, 5 Dec 2026: current odds exclude
    // this position's own capped payout from its side liability,
    // the same exclusion the old code did on stakes. Locked odds
    // were set before this position landed, so pricing with it
    // in would pay the bettor for moving the market with their
    // own bet. Excluded, locked equals current when nothing
    // moved, and immediate cash out is 0.95 x stake, never more.
    // Fix 3, 5 Dec 2026: the odds read the aggregate book for
    // the asset, from the three sibling markets passed as
    // trailing accounts after the price update, same as
    // PlaceBet. The own capped payout is excluded once from
    // the aggregate side, because the aggregate holds it once
    // through this market.
    let gross = std::cmp::min(position.house_payout(), config.max_payout_base);
    let sibling_accounts: &[AccountInfo] = iter.as_slice();
    let (sib_yes, sib_no) = sum_sibling_liabilities(
        program_id,
        &market.creator,
        market.market_id(),
        clock.unix_timestamp,
        sibling_accounts,
    )?;
    let agg_yes = market.yes_liability().saturating_add(sib_yes);
    let agg_no = market.no_liability().saturating_add(sib_no);
    let yes_liability_ex = if position.side == SIDE_YES {
        agg_yes.saturating_sub(gross)
    } else {
        agg_yes
    };
    let no_liability_ex = if position.side == SIDE_NO {
        agg_no.saturating_sub(gross)
    } else {
        agg_no
    };
    let current_odds = house_odds_milli_with_sigma_and_skew(
        price.price_micro_usd,
        market.threshold_micro_usd,
        time_left,
        yes_liability_ex,
        no_liability_ex,
        position.side,
        config.effective_sigma_bps(&market),
        config.skew_max_bps(),
        config.skew_scale_usdc() as u64 * 1_000_000,
    )?;
    // Cash out v3: a single bet has no won legs, so the cash
    // out is capped at 0.95 x stake, won product 1000. A single
    // can never profit from a cash out, the win comes from the
    // claim at resolve.
    let payout = cashout_payout(position.stake(), position.locked_odds_milli, current_odds, 1000, config.max_payout_base)?;
    if payout > token_balance(pool_account)? {
        return Err(PredictionMarketError::PoolInsufficient.into());
    }

    // Remove this position's capped payout and stake from the market,
    // so the pool solvency check for later bets is computed on what
    // is left. There is no liability cap any more. `gross` is the
    // same capped payout computed above for the skew exclusion.
    if position.side == SIDE_YES {
        market.total_yes = market.total_yes.saturating_sub(position.stake());
        market.set_yes_liability(market.yes_liability().saturating_sub(gross));
    } else {
        market.total_no = market.total_no.saturating_sub(position.stake());
        market.set_no_liability(market.no_liability().saturating_sub(gross));
    }
    position.claimed = 1;
    if payout > 0 {
        let bump = [house_bump];
        let seeds = house_signer_seeds(&bump);
        invoke_signed(
            &spl_token::instruction::transfer(
                &spl_token::id(),
                pool_account.key,
                bettor_token_account.key,
                pool_account.key,
                &[],
                payout,
            )?,
            &[
                pool_account.clone(),
                bettor_token_account.clone(),
                pool_account.clone(),
            ],
            &[&seeds[..]],
        )?;
    }
    save_market(market_account, &market)?;
    save_position(position_account, &position)?;
    remove_book_liability(config_account, &mut config, gross)?;
    msg!(
        "Cash out paid {} base units to {} at current odds {} milli",
        payout,
        bettor.key,
        current_odds
    );
    Ok(())
}

fn fund_pool(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let funder = next_account_info(iter)?;
    let pool_account = next_account_info(iter)?;
    let mint_account = next_account_info(iter)?;
    let _token_program = next_account_info(iter)?;
    let system_program = next_account_info(iter)?;
    let rent_account = next_account_info(iter)?;

    if !funder.is_signer {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    if *mint_account.key != crate::state::usdc_mint_devnet() {
        return Err(PredictionMarketError::InvalidMint.into());
    }
    if pool_account.lamports() != 0 {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let (house_pda, house_bump) = house_pda(program_id);
    if *pool_account.key != house_pda {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let bump = [house_bump];
    let seeds: [&[u8]; 2] = [HOUSE_SEED, &bump];
    let rent = Rent::get()?;
    let lamports = rent.minimum_balance(spl_token::state::Account::LEN);
    invoke_signed(
        &system_instruction::create_account(
            funder.key,
            pool_account.key,
            lamports,
            spl_token::state::Account::LEN as u64,
            &spl_token::id(),
        ),
        &[
            funder.clone(),
            pool_account.clone(),
            system_program.clone(),
        ],
        &[&seeds[..]],
    )?;
    invoke(
        &spl_token::instruction::initialize_account(
            &spl_token::id(),
            pool_account.key,
            mint_account.key,
            &house_pda,
        )?,
        &[
            pool_account.clone(),
            mint_account.clone(),
            pool_account.clone(),
            rent_account.clone(),
        ],
    )?;
    msg!("HousePool created at {}", pool_account.key);
    Ok(())
}

/// Withdraw USDC from the HousePool. Only the program upgrade
/// authority can call it. The authority is read from the
/// ProgramData account passed in, never from a caller supplied
/// pubkey, so a leaked deploy key stops working the moment the
/// upgrade authority is transferred to a new wallet. Amount 0
/// means the whole pool balance. The pool token account is the
/// house PDA itself, so the transfer is signed with the house
/// seeds, exactly like a claim payout.
fn withdraw_pool(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    amount: u64,
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let authority = next_account_info(iter)?;
    let pool_account = next_account_info(iter)?;
    let destination = next_account_info(iter)?;
    let _token_program = next_account_info(iter)?;
    let program_data = next_account_info(iter)?;

    if !authority.is_signer {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let (house_pda, house_bump) = house_pda(program_id);
    if *pool_account.key != house_pda {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    check_token_mint(pool_account, &crate::state::usdc_mint_devnet())?;
    check_token_mint(destination, &crate::state::usdc_mint_devnet())?;
    // The ProgramData account for this program is the PDA derived
    // from the program id under the BPF loader upgradeable program.
    // It must be owned by that loader, and its stored upgrade
    // authority (bytes 13..45, option byte 1 at offset 12) must
    // be the signer. Any other account fails here.
    let (expected_pda, _) = Pubkey::find_program_address(
        &[program_id.as_ref()],
        &solana_program::bpf_loader_upgradeable::id(),
    );
    if *program_data.key != expected_pda {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    if *program_data.owner != solana_program::bpf_loader_upgradeable::id() {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let data = program_data.try_borrow_data()?;
    if data.len() < 45 || data[12] != 1 {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let stored = Pubkey::new_from_array(data[13..45].try_into().unwrap());
    if stored != *authority.key {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    drop(data);
    let balance = token_balance(pool_account)?;
    let payout = if amount == 0 { balance } else { amount };
    if payout == 0 || payout > balance {
        return Err(PredictionMarketError::PoolInsufficient.into());
    }
    let bump = [house_bump];
    let seeds = house_signer_seeds(&bump);
    invoke_signed(
        &spl_token::instruction::transfer(
            &spl_token::id(),
            pool_account.key,
            destination.key,
            pool_account.key,
            &[],
            payout,
        )?,
        &[
            pool_account.clone(),
            destination.clone(),
            pool_account.clone(),
        ],
        &[&seeds[..]],
    )?;
    msg!(
        "HousePool withdrew {} base units to {}",
        payout,
        destination.key
    );
    Ok(())
}

/// Release one multi bet's capped payout from a leg market: the stake
/// leaves the market totals and the capped payout leaves the winning
/// side liability. Used when a slip is lost or cashed out, so a dead
/// slip stops counting toward the pool solvency check on markets
/// that are still open. Saturating, so a market that already settled
/// is untouched in practice: its totals are history, no new bets
/// can land on it.
fn release_multi_leg(market: &mut Market, side: u8, stake: u64, capped_payout: u64) {
    if side == SIDE_YES {
        market.total_yes = market.total_yes.saturating_sub(stake);
        market.set_yes_liability(market.yes_liability().saturating_sub(capped_payout));
    } else {
        market.total_no = market.total_no.saturating_sub(stake);
        market.set_no_liability(market.no_liability().saturating_sub(capped_payout));
    }
}

fn place_multi_bet(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    id: u64,
    stake: u64,
    legs: Vec<MultiLegArg>,
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let bettor = next_account_info(iter)?;
    let multi_account = next_account_info(iter)?;
    let bettor_token_account = next_account_info(iter)?;
    let pool_account = next_account_info(iter)?;
    let _token_program = next_account_info(iter)?;
    let system_program = next_account_info(iter)?;
    let _rent_account = next_account_info(iter)?;
    let config_account = next_account_info(iter)?;
    // One keeper posted price account per leg, in leg order, then
    // one market account per leg, in leg order. Each leg is
    // priced against its own asset price, checked against that
    // leg market's stored source id, so a slip can mix SOL and
    // ETH and BTC legs. Two legs on the same asset pass the same price
    // account twice, which is fine, it is read only.
    let rest: &[AccountInfo] = iter.as_slice();
    let price_accounts: &[AccountInfo] = &rest[..legs.len().min(rest.len())];
    let market_accounts: &[AccountInfo] = if rest.len() > legs.len() {
        let end = (legs.len() * 2).min(rest.len());
        &rest[legs.len()..end]
    } else {
        &[]
    };
    // Sibling markets for the aggregate cap, fix 3, 5 Dec
    // 2026: trailing accounts after the leg markets, in the
    // order multi_expected_siblings returns them. Their count
    // is checked after the leg markets load, once the expected
    // list is known.
    let sibling_accounts: &[AccountInfo] = if rest.len() > legs.len() * 2 {
        &rest[legs.len() * 2..]
    } else {
        &[]
    };

    if !bettor.is_signer {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let mut config = load_config(program_id, config_account)?;
    // The leg count limit is config.max_multi_legs, never
    // above the array capacity MULTI_MAX_LEGS, which the
    // UpdateConfig range already enforces. There is no
    // hardcoded leg limit in this check.
    if legs.len() < MULTI_MIN_LEGS || legs.len() > config.max_multi_legs as usize {
        return Err(PredictionMarketError::InvalidLegCount.into());
    }
    if stake < MULTI_MIN_STAKE_BASE || stake > config.max_multi_stake_base {
        return Err(PredictionMarketError::MultiStakeExceeded.into());
    }
    if price_accounts.len() != legs.len() || market_accounts.len() != legs.len() {
        return Err(PredictionMarketError::InvalidLegCount.into());
    }
    for leg in &legs {
        if leg.side != SIDE_YES && leg.side != SIDE_NO {
            return Err(PredictionMarketError::InvalidSide.into());
        }
    }
    // One pick per market: the same market twice, even on opposite
    // sides, is not allowed in one slip.
    for i in 0..legs.len() {
        for j in (i + 1)..legs.len() {
            if legs[i].market == legs[j].market {
                return Err(PredictionMarketError::DuplicateMarket.into());
            }
        }
    }
    let (multi_pda, multi_bump) = Pubkey::find_program_address(
        &[MULTI_SEED, bettor.key.as_ref(), &id.to_le_bytes()],
        program_id,
    );
    if multi_pda != *multi_account.key {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    if multi_account.lamports() != 0 {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let (house_pda_key, _house_bump) = house_pda(program_id);
    if *pool_account.key != house_pda_key {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    check_token_mint(bettor_token_account, &crate::state::usdc_mint_devnet())?;
    check_token_mint(pool_account, &crate::state::usdc_mint_devnet())?;

    let clock = Clock::get()?;

    // Pass 0: load every leg market. All legs must be on open
    // house markets. The price is validated against the leg
    // market's stored feed id before any funds move, so an ETH
    // or BTC leg can never be priced with a SOL price, or the
    // other way round.
    let mut markets: Vec<Market> = Vec::with_capacity(legs.len());
    for (i, leg) in legs.iter().enumerate() {
        if *market_accounts[i].key != leg.market {
            return Err(PredictionMarketError::Unauthorized.into());
        }
        let market = load_market(&market_accounts[i])?;
        if market.status != STATUS_OPEN || clock.unix_timestamp >= market.close_ts {
            return Err(PredictionMarketError::MarketNotOpen.into());
        }
        markets.push(market);
    }

    // Aggregate books, fix 3, 5 Dec 2026: for each leg asset,
    // the aggregate liability is the sum over its leg markets
    // plus its sibling markets, open and before close. The
    // sibling accounts are verified against the expected PDAs
    // in leg order, so a loaded sibling cannot be omitted.
    let expected_siblings = multi_expected_siblings(program_id, &markets, clock.unix_timestamp);
    if sibling_accounts.len() != expected_siblings.len() {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let mut sibling_labs: Vec<([u8; 32], u64, u64)> = Vec::with_capacity(expected_siblings.len());
    for (i, (pda, feed)) in expected_siblings.iter().enumerate() {
        let (y, n) = sibling_liabilities(&sibling_accounts[i], pda, clock.unix_timestamp)?;
        sibling_labs.push((*feed, y, n));
    }
    let aggregate_for_source = |source: &[u8; 32]| -> (u64, u64) {
        let mut yes = 0u64;
        let mut no = 0u64;
        for market in markets.iter() {
            if market.source_id == *source {
                yes = yes.saturating_add(market.yes_liability());
                no = no.saturating_add(market.no_liability());
            }
        }
        for (f, y, n) in sibling_labs.iter() {
            if f == source {
                yes = yes.saturating_add(*y);
                no = no.saturating_add(*n);
            }
        }
        (yes, no)
    };

    // Pass 1: lock every leg's odds on chain, priced from the
    // aggregate book of its asset, not just its own market, so
    // a pile on across durations shortens the odds on every
    // duration of that asset. The odds come from the live price
    // of each leg's own asset, each market's own threshold,
    // time left and the aggregate liability skew, exactly like
    // a single house bet.
    let mut leg_odds: Vec<u32> = Vec::with_capacity(legs.len());
    for (i, leg) in legs.iter().enumerate() {
        let market = &markets[i];
        let price_account = &price_accounts[i];
        let (price_pda, _bump) = PostedPriceAccount::posted_price_pda(program_id, &market.source_id);
        if *price_account.key != price_pda {
            return Err(PredictionMarketError::PostedPriceInvalid.into());
        }
        let price_data = price_account.try_borrow_data()?;
        let price = posted_price_from_account(
            &price_data,
            &market.source_id,
            clock.unix_timestamp,
            MAX_POSTED_PRICE_AGE_SECS,
        )?;
        let time_left = market.close_ts - clock.unix_timestamp;
        let (agg_yes, agg_no) = aggregate_for_source(&market.source_id);
        let odds = house_odds_milli_with_sigma_and_skew(
            price.price_micro_usd,
            market.threshold_micro_usd,
            time_left,
            agg_yes,
            agg_no,
            leg.side,
            config.effective_sigma_bps(market),
            config.skew_max_bps(),
            config.skew_scale_usdc() as u64 * 1_000_000,
        )?;
        leg_odds.push(odds);
    }

    // Combined odds multiply, payout is capped at the max
    // payout in the config account, the only safety. A slip
    // that would pay more pays the config cap, capped.
    let combined = combined_odds_milli(&leg_odds);
    let capped_payout = multi_capped_payout(stake, &leg_odds, config.max_payout_base);

    // Cash out v3, 5 Dec 2026: a slip whose uncapped combined
    // odds are over 1000x has no legal stake, the useful max
    // stake 1000 divided by combined falls below the 1 USDC
    // minimum. The frontend gate used preview odds from when
    // legs were added, the program locks live odds at placement,
    // they diverged, and a 2961x slip placed on 5 Dec 2026
    // after the cap fix was live. This check is on the locked
    // odds, so it cannot be bypassed from the frontend. A
    // combined of exactly 1000x still fits a 1 USDC stake.
    if combined_odds_raw_milli(&leg_odds) > 1_000_000 {
        return Err(PredictionMarketError::MultiCombinedOddsTooHigh.into());
    }

    // Aggregate exposure cap, fix 3, 5 Dec 2026: the slip is
    // refused when it would push any leg asset past 1500 USDC
    // owed on one side. The slip adds its capped payout to
    // every leg market it touches, so the aggregate for an
    // asset grows by the capped payout times the number of
    // legs on that asset and side. That is the same stored
    // aggregate singles read, so a slip cannot push the book
    // over the cap and leave singles blocked behind it.
    for (i, leg) in legs.iter().enumerate() {
        let source = markets[i].source_id;
        let count = legs
            .iter()
            .enumerate()
            .filter(|(j, l)| markets[*j].source_id == source && l.side == leg.side)
            .count() as u64;
        let (agg_yes, agg_no) = aggregate_for_source(&source);
        let agg_side = if leg.side == SIDE_YES { agg_yes } else { agg_no };
        if agg_side.saturating_add(capped_payout.saturating_mul(count)) > config.aggregate_max_liability_base {
            return Err(PredictionMarketError::AggregateExposureCapExceeded.into());
        }
    }

    // The only house check left is pool solvency: the capped payout
    // must fit in the pool after this stake lands in it. There is
    // no per market net liability cap and no per market total
    // stakes cap. A failed check refuses the slip before any funds
    // move.
    let pool_balance = token_balance(pool_account)?;
    if capped_payout > pool_balance.saturating_add(stake) {
        return Err(PredictionMarketError::PoolInsufficient.into());
    }
    if !book_cap_allows(config.total_liability_base(), capped_payout, pool_balance.saturating_add(stake), config.book_cap_percent()) {
        return Err(PredictionMarketError::BookCapExceeded.into());
    }

    // The stake goes to the HousePool once, not once per leg.
    // Losing stakes stay in the pool and fund future payouts.
    invoke(
        &spl_token::instruction::transfer(
            &spl_token::id(),
            bettor_token_account.key,
            pool_account.key,
            bettor.key,
            &[],
            stake,
        )?,
        &[
            bettor_token_account.clone(),
            pool_account.clone(),
            bettor.clone(),
        ],
    )?;

    // Each leg market carries the slip's stake in its totals, and
    // the capped payout in its winning side liability, so later
    // bets see the slip's risk through the inventory skew. A slip that
    // wins pays once, from the pool, not once per leg market.
    for (i, market) in markets.iter_mut().enumerate() {
        if legs[i].side == SIDE_YES {
            market.total_yes = market
                .total_yes
                .checked_add(stake)
                .ok_or(PredictionMarketError::ArithmeticOverflow)?;
            market.set_yes_liability(
                market
                    .yes_liability()
                    .checked_add(capped_payout)
                    .ok_or(PredictionMarketError::ArithmeticOverflow)?,
            );
        } else {
            market.total_no = market
                .total_no
                .checked_add(stake)
                .ok_or(PredictionMarketError::ArithmeticOverflow)?;
            market.set_no_liability(
                market
                    .no_liability()
                    .checked_add(capped_payout)
                    .ok_or(PredictionMarketError::ArithmeticOverflow)?,
            );
        }
        save_market(&market_accounts[i], market)?;
    }

    let id_bytes = id.to_le_bytes();
    let bump = [multi_bump];
    let seeds: [&[u8]; 4] = [MULTI_SEED, bettor.key.as_ref(), &id_bytes, &bump];
    create_pda_account(
        bettor,
        multi_account,
        system_program,
        program_id,
        &seeds,
        MULTI_BET_LEN,
    )?;
    let mut stored_legs = [
        MultiLeg::new(Pubkey::default(), SIDE_YES, 0),
        MultiLeg::new(Pubkey::default(), SIDE_YES, 0),
        MultiLeg::new(Pubkey::default(), SIDE_YES, 0),
        MultiLeg::new(Pubkey::default(), SIDE_YES, 0),
        MultiLeg::new(Pubkey::default(), SIDE_YES, 0),
        MultiLeg::new(Pubkey::default(), SIDE_YES, 0),
        MultiLeg::new(Pubkey::default(), SIDE_YES, 0),
        MultiLeg::new(Pubkey::default(), SIDE_YES, 0),
        MultiLeg::new(Pubkey::default(), SIDE_YES, 0),
        MultiLeg::new(Pubkey::default(), SIDE_YES, 0),
        MultiLeg::new(Pubkey::default(), SIDE_YES, 0),
        MultiLeg::new(Pubkey::default(), SIDE_YES, 0),
    ];
    for (i, leg) in legs.iter().enumerate() {
        stored_legs[i] = MultiLeg::new(leg.market, leg.side, leg_odds[i]);
    }
    let multi = MultiBet::new(
        *bettor.key,
        stake,
        combined,
        capped_payout,
        stored_legs,
        legs.len() as u8,
    );
    save_multi(multi_account, &multi)?;
    add_book_liability(config_account, &mut config, capped_payout)?;
    msg!(
        "Multi bet placed: {} legs stake {} combined odds {} milli capped payout {}",
        legs.len(),
        stake,
        combined,
        capped_payout
    );
    Ok(())
}

fn claim_multi(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let bettor = next_account_info(iter)?;
    let multi_account = next_account_info(iter)?;
    let pool_account = next_account_info(iter)?;
    let bettor_token_account = next_account_info(iter)?;
    let _token_program = next_account_info(iter)?;
    let rest: &[AccountInfo] = iter.as_slice();
    // Optional trailing config account after leg markets, for
    // book liability removal. Old clients without it still
    // claim, liability stays counted until recalibrated.
    let (market_accounts, book_config_account): (&[AccountInfo], Option<&AccountInfo>) =
        if rest.len() > 0 && *rest[rest.len()-1].key == Config::config_pda(program_id).0 {
            (&rest[..rest.len()-1], Some(&rest[rest.len()-1]))
        } else { (rest, None) };

    if !bettor.is_signer {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let mut multi = load_multi(multi_account)?;
    if multi.owner != *bettor.key {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    if multi.status != MULTI_STATUS_OPEN {
        return Err(PredictionMarketError::MultiAlreadySettled.into());
    }
    if market_accounts.len() != multi.leg_count as usize {
        return Err(PredictionMarketError::InvalidLegCount.into());
    }
    let (house_pda_key, house_bump) = house_pda(program_id);
    if *pool_account.key != house_pda_key {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    check_token_mint(bettor_token_account, &crate::state::usdc_mint_devnet())?;
    check_token_mint(pool_account, &crate::state::usdc_mint_devnet())?;

    // Read every leg result from its market. A leg market that is
    // still open means the slip is not ready: resolve only happens
    // when the last leg closes. A cancelled leg market is void.
    let mut markets: Vec<Market> = Vec::with_capacity(multi.leg_count as usize);
    for i in 0..multi.leg_count as usize {
        let leg_market = multi.legs[i].market;
        let leg_side = multi.legs[i].side;
        if *market_accounts[i].key != leg_market {
            return Err(PredictionMarketError::Unauthorized.into());
        }
        let market = load_market(&market_accounts[i])?;
        match market.status {
            STATUS_OPEN => return Err(PredictionMarketError::MultiNotClaimable.into()),
            STATUS_RESOLVED => {
                multi.legs[i].result = if market.winning_side == leg_side {
                    MULTI_LEG_WON
                } else {
                    MULTI_LEG_LOST
                };
            }
            STATUS_CANCELLED => {
                multi.legs[i].result = MULTI_LEG_VOID;
            }
            _ => return Err(PredictionMarketError::MarketNotOpen.into()),
        }
        markets.push(market);
    }
    let leg_states: Vec<(u32, u8)> = multi
        .legs()
        .iter()
        .map(|l| (l.locked_odds_milli, l.result))
        .collect();
    let mut book_config = match book_config_account {
        Some(a) => Some(load_config(program_id, a)?),
        None => None,
    };
    // The claim payout is capped at the slip's stored capped
    // payout, which is the config cap agreed at placement, so
    // a later config change cannot raise a payout that was
    // already agreed, and no hardcoded constant caps it here.
    match multi_claim_outcome(multi.stake, &leg_states, multi.capped_payout) {
        MultiClaimOutcome::NotReady => Err(PredictionMarketError::MultiNotClaimable.into()),
        MultiClaimOutcome::Lost => {
            // First loss ends the slip. No payout, the stake stays
            // in the pool, and the slip's risk is released from
            // every leg market so it stops blocking later bets.
            multi.status = MULTI_STATUS_LOST;
            for (i, market) in markets.iter_mut().enumerate() {
                let leg = &multi.legs[i];
                release_multi_leg(market, leg.side, multi.stake, multi.capped_payout);
                save_market(&market_accounts[i], market)?;
            }
            if let (Some(a), Some(cfg)) = (book_config_account, book_config.as_mut()) { remove_book_liability(a, cfg, multi.capped_payout)?; }
            save_multi(multi_account, &multi)?;
            msg!("Multi bet lost, no payout");
            Ok(())
        }
        MultiClaimOutcome::Won(payout) => {
            if payout > token_balance(pool_account)? {
                return Err(PredictionMarketError::PoolInsufficient.into());
            }
            multi.status = MULTI_STATUS_CLAIMED;
            save_multi(multi_account, &multi)?;
            if payout > 0 {
                let bump = [house_bump];
                let seeds = house_signer_seeds(&bump);
                invoke_signed(
                    &spl_token::instruction::transfer(
                        &spl_token::id(),
                        pool_account.key,
                        bettor_token_account.key,
                        pool_account.key,
                        &[],
                        payout,
                    )?,
                    &[
                        pool_account.clone(),
                        bettor_token_account.clone(),
                        pool_account.clone(),
                    ],
                    &[&seeds[..]],
                )?;
            }
            if let (Some(a), Some(cfg)) = (book_config_account, book_config.as_mut()) { remove_book_liability(a, cfg, multi.capped_payout)?; }
            msg!("Multi bet claimed {} base units", payout);
            Ok(())
        }
        MultiClaimOutcome::Refunded(amount) => {
            // Every leg void: the full stake comes back.
            if amount > token_balance(pool_account)? {
                return Err(PredictionMarketError::PoolInsufficient.into());
            }
            multi.status = MULTI_STATUS_REFUNDED;
            save_multi(multi_account, &multi)?;
            if amount > 0 {
                let bump = [house_bump];
                let seeds = house_signer_seeds(&bump);
                invoke_signed(
                    &spl_token::instruction::transfer(
                        &spl_token::id(),
                        pool_account.key,
                        bettor_token_account.key,
                        pool_account.key,
                        &[],
                        amount,
                    )?,
                    &[
                        pool_account.clone(),
                        bettor_token_account.clone(),
                        pool_account.clone(),
                    ],
                    &[&seeds[..]],
                )?;
            }
            if let (Some(a), Some(cfg)) = (book_config_account, book_config.as_mut()) { remove_book_liability(a, cfg, multi.capped_payout)?; }
            msg!("Multi bet refunded {} base units, all legs void", amount);
            Ok(())
        }
    }
}

fn cash_out_multi(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let bettor = next_account_info(iter)?;
    let multi_account = next_account_info(iter)?;
    let pool_account = next_account_info(iter)?;
    let bettor_token_account = next_account_info(iter)?;
    let _token_program = next_account_info(iter)?;
    // One keeper posted price account per leg, in leg order, then
    // one market account per leg. The split needs the leg count,
    // which is read from the multi account below, before the
    // count check. Each open leg is priced against its own asset
    // price, checked against that leg market's stored source id,
    // so a mixed SOL, ETH and BTC slip cashes out correctly. Two legs
    // on the same asset pass the same price account twice, which
    // is fine, it is read only.
    let rest: &[AccountInfo] = iter.as_slice();

    if !bettor.is_signer {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    let mut multi = load_multi(multi_account)?;
    if multi.owner != *bettor.key {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    if multi.status != MULTI_STATUS_OPEN {
        return Err(PredictionMarketError::MultiAlreadySettled.into());
    }
    let leg_count = multi.leg_count as usize;
    let price_accounts: &[AccountInfo] = &rest[..leg_count.min(rest.len())];
    let market_accounts: &[AccountInfo] = if rest.len() > leg_count {
        let end = (leg_count * 2).min(rest.len());
        &rest[leg_count..end]
    } else {
        &[]
    };
    // Sibling markets for the aggregate book, fix 3, 5 Dec
    // 2026: trailing accounts after the leg markets, in the
    // order multi_expected_siblings returns them. Their count
    // is checked after the leg markets load.
    let sibling_accounts: &[AccountInfo] = if rest.len() > leg_count * 2 {
        &rest[leg_count * 2..]
    } else {
        &[]
    };
    if price_accounts.len() != leg_count || market_accounts.len() != leg_count {
        return Err(PredictionMarketError::InvalidLegCount.into());
    }
    let (house_pda_key, house_bump) = house_pda(program_id);
    if *pool_account.key != house_pda_key {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    check_token_mint(bettor_token_account, &crate::state::usdc_mint_devnet())?;
    check_token_mint(pool_account, &crate::state::usdc_mint_devnet())?;

    let clock = Clock::get()?;

    // Load every leg market first, so the aggregate book for
    // each leg asset is known before any leg is priced. The
    // sibling accounts are verified against the expected PDAs
    // in leg order, same as PlaceMultiBet.
    let mut markets: Vec<Market> = Vec::with_capacity(multi.leg_count as usize);
    for i in 0..multi.leg_count as usize {
        if *market_accounts[i].key != multi.legs[i].market {
            return Err(PredictionMarketError::Unauthorized.into());
        }
        markets.push(load_market(&market_accounts[i])?);
    }
    let expected_siblings = multi_expected_siblings(program_id, &markets, clock.unix_timestamp);
    // Optional trailing config after siblings, book liability removal.
    let (sibling_accounts, book_config_account): (&[AccountInfo], Option<&AccountInfo>) =
        if sibling_accounts.len() == expected_siblings.len() + 1
            && *sibling_accounts[sibling_accounts.len()-1].key == Config::config_pda(program_id).0 {
            (&sibling_accounts[..expected_siblings.len()], Some(&sibling_accounts[sibling_accounts.len()-1]))
        } else { (sibling_accounts, None) };
    if sibling_accounts.len() != expected_siblings.len() {
        return Err(PredictionMarketError::Unauthorized.into());
    }
    // Soft skew params from config when the trailing config
    // account is passed, soft defaults for old clients.
    let (skew_max_bps, skew_scale_base, sigma_config) = match book_config_account {
        Some(a) => {
            let cfg = load_config(program_id, a)?;
            (cfg.skew_max_bps(), cfg.skew_scale_usdc() as u64 * 1_000_000, cfg)
        }
        None => (
            crate::state::DEFAULT_SKEW_MAX_BPS,
            crate::state::DEFAULT_SKEW_SCALE_USDC as u64 * 1_000_000,
            Config::new(crate::state::keeper_pubkey(), crate::state::keeper_pubkey()),
        ),
    };
    let mut sibling_labs: Vec<([u8; 32], u64, u64)> = Vec::with_capacity(expected_siblings.len());
    for (i, (pda, feed)) in expected_siblings.iter().enumerate() {
        let (y, n) = sibling_liabilities(&sibling_accounts[i], pda, clock.unix_timestamp)?;
        sibling_labs.push((*feed, y, n));
    }
    let aggregate_for_source = |source: &[u8; 32]| -> (u64, u64) {
        let mut yes = 0u64;
        let mut no = 0u64;
        for market in markets.iter() {
            if market.source_id == *source {
                yes = yes.saturating_add(market.yes_liability());
                no = no.saturating_add(market.no_liability());
            }
        }
        for (f, y, n) in sibling_labs.iter() {
            if f == source {
                yes = yes.saturating_add(*y);
                no = no.saturating_add(*n);
            }
        }
        (yes, no)
    };

    // Cash out v2, 5 Dec 2026: cash out is allowed after some legs
    // have won, not only while every leg market is still open.
    // A leg whose market resolved and won counts 1.00x in current
    // odds, its win is banked and its locked odds stay in the
    // locked combined product. A leg whose market was cancelled
    // is void and counts 1.00x in both products, it is removed
    // from the payout maths, exactly as in claim_multi. A leg
    // whose market resolved and lost ends the slip, no cash out.
    // Only still open legs are priced live, with the slip's own
    // capped payout excluded from that market's side liability, the
    // same skew exclusion as a single cash out. The program never
    // trusts odds the caller sends.
    let mut current_odds: Vec<u32> = Vec::with_capacity(multi.leg_count as usize);
    let mut locked_cashout_odds: Vec<u32> = Vec::with_capacity(multi.leg_count as usize);
    for i in 0..multi.leg_count as usize {
        // Copy the leg fields first: the loop writes the leg
        // result back into multi, so it cannot also hold a
        // borrow on multi.legs() at the same time.
        let leg_market = multi.legs[i].market;
        let leg_side = multi.legs[i].side;
        let leg_locked_odds_milli = multi.legs[i].locked_odds_milli;
        if *market_accounts[i].key != leg_market {
            return Err(PredictionMarketError::Unauthorized.into());
        }
        let market = markets[i].clone();
        match market.status {
            STATUS_RESOLVED => {
                if market.winning_side == leg_side {
                    multi.legs[i].result = MULTI_LEG_WON;
                    current_odds.push(1000);
                    locked_cashout_odds.push(leg_locked_odds_milli);
                } else {
                    return Err(PredictionMarketError::MultiNotClaimable.into());
                }
            }
            STATUS_CANCELLED => {
                multi.legs[i].result = MULTI_LEG_VOID;
                current_odds.push(1000);
            }
            STATUS_OPEN => {
                if clock.unix_timestamp >= market.close_ts {
                    return Err(PredictionMarketError::MarketNotOpen.into());
                }
                // Each open leg is priced against its own asset:
                // the price account at the same index, validated
                // against this leg market's stored source id.
                // Cash out v3, 5 Dec 2026: the price for a cash
                // out must be at most 300 seconds old, per leg
                // asset. A stale price fails with
                // CashoutPriceStale, the whole slip waits, it is
                // never priced on a stale figure. Resolved legs
                // need no price, they are already settled.
                let price_account = &price_accounts[i];
                let (price_pda, _bump) = PostedPriceAccount::posted_price_pda(program_id, &market.source_id);
                if *price_account.key != price_pda {
                    return Err(PredictionMarketError::PostedPriceInvalid.into());
                }
                let price_data = price_account.try_borrow_data()?;
                let price = posted_price_from_account(
                    &price_data,
                    &market.source_id,
                    clock.unix_timestamp,
                    MAX_CASHOUT_PRICE_AGE_SECS,
                )?;
                let time_left = market.close_ts - clock.unix_timestamp;
                // Inventory skew, fix 2, 5 Dec 2026, read from
                // the aggregate book for the leg asset, fix 3:
                // this leg is priced without the slip's own
                // capped payout in its side aggregate. The slip
                // added its capped payout to every leg market
                // of this asset on its side, so the exclusion
                // is the capped payout times the number of legs
                // on this asset and side, not once. Excluded,
                // locked equals current when nothing moved.
                let (agg_yes, agg_no) = aggregate_for_source(&market.source_id);
                let legs_on_asset_side = multi
                    .legs()
                    .iter()
                    .enumerate()
                    .filter(|(j, l)| {
                        markets[*j].source_id == market.source_id && l.side == leg_side
                    })
                    .count() as u64;
                let own_in_agg = multi
                    .capped_payout
                    .saturating_mul(legs_on_asset_side);
                let yes_liability_ex = if leg_side == SIDE_YES {
                    agg_yes.saturating_sub(own_in_agg)
                } else {
                    agg_yes
                };
                let no_liability_ex = if leg_side == SIDE_NO {
                    agg_no.saturating_sub(own_in_agg)
                } else {
                    agg_no
                };
                let odds = house_odds_milli_with_sigma_and_skew(
                    price.price_micro_usd,
                    market.threshold_micro_usd,
                    time_left,
                    yes_liability_ex,
                    no_liability_ex,
                    leg_side,
                    sigma_config.effective_sigma_bps(&market),
                    skew_max_bps,
                    skew_scale_base,
                )?;
                current_odds.push(odds);
                locked_cashout_odds.push(leg_locked_odds_milli);
            }
            _ => return Err(PredictionMarketError::MarketNotOpen.into()),
        }
    }
    let locked_combined = combined_odds_raw_milli(&locked_cashout_odds);
    let current_combined = combined_odds_raw_milli(&current_odds);
    // The cash out cap is the slip's stored capped payout, the
    // config cap agreed at placement, so no hardcoded constant
    // caps it here either.
    let capped_cashout = multi_capped_payout(multi.stake, &locked_cashout_odds, multi.capped_payout);
    // Cash out v3, 5 Dec 2026: the won product is the raw milli
    // product of the locked odds of the legs that already won,
    // 1000 when none have won. The cash out is capped at 0.95 x
    // stake x the won legs, so with no leg won it pays at most
    // 0.95 x stake, and the open legs cannot lift it past that
    // until they win too. Void legs are already out of both
    // products, they add nothing to the won product.
    let won_odds: Vec<u32> = multi
        .legs()
        .iter()
        .filter(|l| l.result == MULTI_LEG_WON)
        .map(|l| l.locked_odds_milli)
        .collect();
    let won_combined = if won_odds.is_empty() {
        1000
    } else {
        combined_odds_raw_milli(&won_odds)
    };
    let payout = multi_cashout_payout(
        multi.stake,
        locked_combined,
        current_combined,
        capped_cashout,
        won_combined,
    )?;
    if payout > token_balance(pool_account)? {
        return Err(PredictionMarketError::PoolInsufficient.into());
    }

    // The slip is gone: release its stake and its capped payout
    // from every leg market, so later bets price on what is left.
    for (i, market) in markets.iter_mut().enumerate() {
        let leg = &multi.legs[i];
        release_multi_leg(market, leg.side, multi.stake, multi.capped_payout);
        save_market(&market_accounts[i], market)?;
    }
    multi.status = MULTI_STATUS_CASHED_OUT;
    save_multi(multi_account, &multi)?;
    if let Some(a) = book_config_account {
        let mut cfg = load_config(program_id, a)?;
        remove_book_liability(a, &mut cfg, multi.capped_payout)?;
    }
    if payout > 0 {
        let bump = [house_bump];
        let seeds = house_signer_seeds(&bump);
        invoke_signed(
            &spl_token::instruction::transfer(
                &spl_token::id(),
                pool_account.key,
                bettor_token_account.key,
                pool_account.key,
                &[],
                payout,
            )?,
            &[
                pool_account.clone(),
                bettor_token_account.clone(),
                pool_account.clone(),
            ],
            &[&seeds[..]],
        )?;
    }
    msg!("Multi bet cashed out {} base units", payout);
    Ok(())
}


#[cfg(test)]
mod encoding_tests {
    use super::*;
    #[test]
    fn create_market_borsh_discriminant_is_one_byte() {
        let ix = PredictionMarketInstruction::CreateMarket {
            id: 1997988,
            question: "Will SOL close above $68 in 30m?".to_string(),
            threshold_micro_usd: 68000000,
            close_ts: 1796380200,
            mode: 1,
            sigma_bps: 242,
            source_id: crate::state::source_id_from_str("SOL"),
        };
        let b = borsh::to_vec(&ix).unwrap();
        // 1 discriminant + 8 id + 4 + 32 question + 8 threshold
        // + 8 close + 1 mode + 4 sigma + 32 source id = 98.
        assert_eq!(b.len(), 98);
        assert_eq!(b[0], 0);
        assert_eq!(&b[1..9], &1997988u64.to_le_bytes());
        assert_eq!(&b[9..13], &32u32.to_le_bytes());
        assert_eq!(b[61], 1);
        assert_eq!(&b[62..66], &242u32.to_le_bytes());
        assert_eq!(&b[66..69], b"SOL");
        assert!(b[69..98].iter().all(|x| *x == 0));
    }

    #[test]
    fn create_market_with_source_id_round_trips() {
        // Explicit source id, 8 Dec 2026: any asset can be
        // created without the program knowing its name.
        let source_id = crate::state::source_id_from_str("XRP");
        let ix = PredictionMarketInstruction::CreateMarket {
            id: 100_000_000,
            question: "Will XRP close above $2 in 1d?".to_string(),
            threshold_micro_usd: 2_000_000,
            close_ts: 1796380200,
            mode: 1,
            sigma_bps: 0,
            source_id,
        };
        let b = borsh::to_vec(&ix).unwrap();
        // Question here is 30 bytes: 1 + 8 + 4 + 30 + 8 + 8
        // + 1 + 4 + 32 source id = 96.
        assert_eq!(b.len(), 96);
        let back = PredictionMarketInstruction::try_from_slice(&b).unwrap();
        if let PredictionMarketInstruction::CreateMarket {
            id,
            question,
            threshold_micro_usd,
            close_ts,
            mode,
            sigma_bps,
            source_id: back_source,
        } = back
        {
            assert_eq!(id, 100_000_000);
            assert_eq!(question, "Will XRP close above $2 in 1d?");
            assert_eq!(threshold_micro_usd, 2_000_000);
            assert_eq!(close_ts, 1796380200);
            assert_eq!(mode, 1);
            assert_eq!(sigma_bps, 0);
            assert_eq!(back_source, source_id);
            assert_eq!(&back_source[..3], b"XRP");
        } else {
            panic!("round trip decoded the wrong variant");
        }
    }

    #[test]
    fn second_bet_on_claimed_position_fails_first_bet_on_open_position_succeeds() {
        // Claimed-position fix, 5 Dec 2026: a second bet on a
        // position that was already claimed must fail with
        // AlreadyClaimed, code 5, while a first bet on an open
        // position passes the guard. Live proof of the quirk: a
        // 2 USDC bet placed on an already claimed SOL 1d position
        // landed in the pool and could not be cashed out or
        // claimed afterwards.
        let market = Pubkey::new_unique();
        let bettor = Pubkey::new_unique();
        let open = Position::new(market, bettor, SIDE_YES);
        assert!(!open.is_claimed());
        assert!(reject_claimed_position(&open).is_ok());
        let mut claimed = Position::new(market, bettor, SIDE_YES);
        claimed.claimed = 1;
        assert!(claimed.is_claimed());
        assert_eq!(
            reject_claimed_position(&claimed),
            Err(PredictionMarketError::AlreadyClaimed)
        );
    }

    #[test]
    fn place_multi_bet_borsh_layout() {
        // Discriminant 7, id u64, stake u64, vec len u32, then
        // one leg per 33 bytes: market pubkey 32, side 1.
        let market_a = Pubkey::new_unique();
        let market_b = Pubkey::new_unique();
        let ix = PredictionMarketInstruction::PlaceMultiBet {
            id: 1796400000000,
            stake: 5_000_000,
            legs: vec![
                MultiLegArg {
                    market: market_a,
                    side: 1,
                },
                MultiLegArg {
                    market: market_b,
                    side: 2,
                },
            ],
        };
        let b = borsh::to_vec(&ix).unwrap();
        assert_eq!(b.len(), 1 + 8 + 8 + 4 + 2 * 33);
        assert_eq!(b[0], 7);
        assert_eq!(&b[1..9], &1796400000000u64.to_le_bytes());
        assert_eq!(&b[9..17], &5_000_000u64.to_le_bytes());
        assert_eq!(&b[17..21], &2u32.to_le_bytes());
        assert_eq!(&b[21..53], market_a.as_ref());
        assert_eq!(b[53], 1);
        assert_eq!(&b[54..86], market_b.as_ref());
        assert_eq!(b[86], 2);
        let claim = borsh::to_vec(&PredictionMarketInstruction::ClaimMulti).unwrap();
        assert_eq!(claim, vec![8u8]);
        let cashout = borsh::to_vec(&PredictionMarketInstruction::CashOutMulti).unwrap();
        assert_eq!(cashout, vec![9u8]);
        let create_config = borsh::to_vec(&PredictionMarketInstruction::CreateConfig).unwrap();
        assert_eq!(create_config, vec![11u8]);
        let post_price = borsh::to_vec(&PredictionMarketInstruction::PostPrice {
            price_micro_usd: 66_000_000,
            price_ts: 1_796_500_000,
            source_id: [0u8; 32],
        })
        .unwrap();
        assert_eq!(post_price[0], 13);
    }

    #[test]
    fn withdraw_pool_borsh_layout() {
        // Discriminant 10, amount u64. Amount 0 means the whole pool.
        let ix = PredictionMarketInstruction::WithdrawPool { amount: 0 };
        let b = borsh::to_vec(&ix).unwrap();
        assert_eq!(b, vec![10u8, 0, 0, 0, 0, 0, 0, 0, 0]);
        let ix = PredictionMarketInstruction::WithdrawPool {
            amount: 171_759_347,
        };
        let b = borsh::to_vec(&ix).unwrap();
        assert_eq!(b[0], 10);
        assert_eq!(&b[1..9], &171_759_347u64.to_le_bytes());
    }
}
