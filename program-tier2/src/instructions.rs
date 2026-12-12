//! Instruction handlers (native Solana program, no Anchor).
//!
//! Fifteen instructions: InitVault, FundVault, CreateMarket,
//! PlaceBet, Resolve, Claim, Void, InitConfig, UpdateConfig,
//! SetRecorderGrace, CreateSeriesMarket, SetSeriesDurations,
//! SetSeedCap, SellShares, SetSellParams.
//! Borsh enum, one byte discriminant in declaration order:
//! InitVault 0, FundVault 1, CreateMarket 2, PlaceBet 3,
//! Resolve 4, Claim 5, Void 6, InitConfig 7, UpdateConfig 8,
//! SetRecorderGrace 9, CreateSeriesMarket 10,
//! SetSeriesDurations 11, SetSeedCap 12, SellShares 13,
//! SetSellParams 14.
//! The config and series instructions were appended so the
//! original discriminants never move.
//! Account order for each instruction is documented on the enum
//! below; the frontend and keeper build the same order.
//!
//! Money flow: the creator pays the SOL creator fee held in
//! the config account to the house wallet at creation, and the
//! house seeds the pool with the config seed amount in USDC
//! from a pre-funded seed vault, half Yes, half No, recorded
//! as a house position so it settles through the same claim maths as any
//! bettor. Bettors add USDC to either side. At resolve the
//! keeper signs with the CoinGecko close price, fees come out
//! of the actual vault balance (1.5 percent house, 0.5
//! percent creator), and winners claim their share of the
//! rest by remaining stake weight. A void market refunds
//! non-house stakes in full from the vault, the house seed
//! takes the residual, and no fee is taken. Sell payouts are
//! capped by the seed buffer so a void refund is never
//! funded by other bettors.
//!
//! Authorities: a market vault's authority is the market PDA.
//! The seed vault token account is its own authority. Both are
//! signed for by this program with their PDA seeds.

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

use crate::errors::Tier2Error;
use crate::state::{
    aligned_close_ts, is_accepted_usdc_mint, keeper_pubkey, outstanding_seed_base,
    recorder_authorized, resolve_fees, seed_cap_allows, seed_cap_percent, sell_fee_bps,
    sell_payout, sell_payout_cap, sell_sigma_bps, set_seed_cap, set_sell_params,
    seed_vault_pda,
    series_creator_fee_lamports, series_duration, split_seed,
    valid_close_price_ts, valid_series_durations, valid_start_price_ts,
    void_allowed, void_payout, void_refund, winner_payout,
    winning_side, Config, Market, Position, CONFIG_LEN, CONFIG_LEN_V1,
    CONFIG_LEN_V2, CONFIG_SEED, MARKET_LEN, MARKET_SEED, MAX_BET_BASE,
    MIN_BET_BASE, POSITION_LEN, SEED_VAULT_SEED, SIDE_NO, SIDE_YES, STATUS_OPEN,
    STATUS_RESOLVED, STATUS_VOID, VAULT_SEED,
};

/// Freshness window for a sell quote: the recorder attests
/// the live price and the quote time in the instruction, and
/// the program refuses a quote older than this, so a seller
/// cannot hold a stale price and sell into a moved market.
pub const SELL_QUOTE_MAX_AGE_SECS: i64 = 120;
/// Smallest stake that can be sold in one sell, USDC base
/// units: 0.01 USDC, so partial sells can be small without
/// dust sells spamming the pool.
pub const MIN_SELL_BASE: u64 = 10_000;

#[derive(BorshSerialize, BorshDeserialize, Debug)]
pub enum Tier2Instruction {
    /// Create the seed vault token account. Keeper only, once.
    /// The mint picks which USDC the vault holds (devnet or
    /// mainnet mint, both accepted).
    /// Accounts: keeper (signer, payer), seed vault PDA, mint,
    /// token program, system program, rent.
    InitVault,
    /// Top up the seed vault from the keeper token account.
    /// Keeper only. Args: amount in USDC base units.
    /// Accounts: keeper (signer), keeper token account, seed
    /// vault PDA, token program.
    FundVault { amount: u64 },
    /// Create a market. Creator signs and pays rent plus the
    /// creator fee. Args: market id (u64, unique, chosen by the
    /// app), token mint (the memecoin), CoinGecko id zero padded
    /// to 32 bytes, start price in micro USD (live price at
    /// creation, from Agora), start price time in unix seconds.
    /// The start price time is appended after the original
    /// args and is attested by the recorder co-signature with
    /// the price itself. The program accepts it only within
    /// 300 seconds before to 60 seconds after the creation
    /// chain clock, and stores it in market reserved [0..8].
    /// The creator fee and the house seed
    /// are NOT arguments: both are read from the config account,
    /// so the caller cannot influence either amount. The fee in
    /// lamports goes to the house wallet, the seed in USDC base
    /// units moves from the seed vault into the pool, half Yes
    /// half No. close_ts is computed on chain: the next UTC
    /// epoch boundary for the duration held in the config
    /// account, rolled one whole duration when under 300
    /// seconds would remain.
    /// Accounts: creator (signer, payer), house wallet (fee
    /// destination), config PDA, market PDA, market vault PDA,
    /// house position PDA, seed vault PDA, USDC mint, token
    /// program, system program, rent, recorder (signer). The
    /// recorder held in config must co-sign: the API signs
    /// only after the token checks pass, so a market created
    /// by calling the program directly cannot exist and can
    /// never lock bettor funds unsettled.
    CreateMarket {
        market_id: u64,
        token_mint: Pubkey,
        coingecko_id: [u8; 32],
        start_price_micro_usd: u64,
        start_price_ts: i64,
    },
    /// Bet on a side. Args: side (1 Yes, 2 No), amount in USDC
    /// base units, 1 to 50 USDC. Repeat bets and both sides
    /// allowed. The creator cannot bet on their own market.
    /// Accounts: bettor (signer, payer for a new position),
    /// market PDA, position PDA, bettor token account, market
    /// vault PDA, token program, system program, rent.
    PlaceBet { side: u8, amount: u64 },
    /// Resolve on the CoinGecko close price. Keeper only, at or
    /// after close. Args: close price in micro USD, close price
    /// time in unix seconds, appended after the original arg.
    /// The price time must sit in [close_ts, close_ts + 300]
    /// and no more than 60 seconds ahead of the chain clock,
    /// so the settled price is the first chart point at or
    /// after close, never a later live price. It is stored in
    /// market reserved [8..16]. Close above
    /// start means Yes wins, close at or below start means No
    /// wins. Fees are paid out of the vault here: 1.5 percent
    /// of the pool to the house token account, 0.5 percent to
    /// the creator token account.
    /// Accounts: keeper (signer), market PDA, market vault PDA,
    /// house token account, creator token account, token
    /// program.
    Resolve {
        close_price_micro_usd: u64,
        price_ts: i64,
    },
    /// Claim a payout (resolved) or a full refund (void). The
    /// house claims its seed share the same way, keeper signing,
    /// and its payout destination must be the seed vault so the
    /// seed recycles. No args.
    /// Accounts: bettor (signer), market PDA, position PDA,
    /// market vault PDA, destination token account, token
    /// program.
    Claim,
    /// Void an open market: token rugged, liquidity collapsed
    /// or price feed dead. Keeper may void at any time. Anyone
    /// else may void once the market is past close plus the
    /// grace window held in config, so a market the keeper
    /// never settles can never lock bettor funds. No fee.
    /// The actual vault balance is recorded as the void pool:
    /// non-house stakes refund in full while it covers them,
    /// the house seed takes the residual. No args.
    /// Accounts: signer, market PDA, config PDA, market
    /// vault PDA.
    Void,
    /// Create the config account holding the creator fee,
    /// house seed amount and market duration. Keeper only,
    /// once. All three values must be positive. They live on
    /// chain, set by the admin, instead of being hardcoded
    /// constants. Args: creator fee in lamports, seed in USDC
    /// base units, duration in seconds.
    /// Accounts: keeper (signer, payer), config PDA, system
    /// program, rent.
    InitConfig {
        creator_fee_lamports: u64,
        seed_base: u64,
        duration_secs: i64,
    },
    /// Update the creator fee, house seed amount and market
    /// duration. Admin only (the config admin, set to the
    /// keeper at init). A value of 0 keeps the current value,
    /// same convention as the Tier 1 config. Args: creator fee
    /// in lamports, seed in USDC base units, duration in
    /// seconds.
    /// Accounts: admin (signer), config PDA.
    UpdateConfig {
        creator_fee_lamports: u64,
        seed_base: u64,
        duration_secs: i64,
    },
    /// Set the recorder pubkey and permissionless void grace
    /// window. Admin only. A default recorder keeps the
    /// current recorder, a grace of 0 keeps the current
    /// grace, same convention as UpdateConfig. Migrates a
    /// 97 or 121 byte config account to 153 bytes, admin pays
    /// the extra rent. Args: recorder pubkey, grace in
    /// seconds.
    /// Accounts: admin (signer, payer), config PDA, system
    /// program.
    SetRecorderGrace {
        recorder: Pubkey,
        void_grace_secs: i64,
    },
    /// Create one leg of a series: the same market as
    /// CreateMarket, except the length comes from the series
    /// durations held in config, picked by duration_index
    /// (0 is the shortest leg), instead of the single config
    /// duration. The house seed is the full config seed on
    /// every leg. The creator fee is charged on the first
    /// leg only (duration_index 0); the other legs move no
    /// fee, so a series is paid for once. The recorder gate
    /// is the same as CreateMarket. An index outside the
    /// four legs, or a selected duration that is not
    /// positive because the admin has not set the durations
    /// yet, fails closed before anything is created.
    /// Args: market id, token mint, CoinGecko id zero padded
    /// to 32 bytes, start price in micro USD, duration index,
    /// start price time in unix seconds, appended after the
    /// duration index and attested by the recorder
    /// co-signature, same window and storage as CreateMarket.
    /// The leg close is the next UTC epoch boundary for the
    /// selected nominal duration, rolled one whole duration
    /// when under 300 seconds would remain, so legs close on
    /// the half hour, hour, four hour and midnight boundaries
    /// for the configured durations.
    /// Accounts: same order as CreateMarket: creator
    /// (signer, payer), house wallet (fee destination),
    /// config PDA, market PDA, market vault PDA, house
    /// position PDA, seed vault PDA, USDC mint, token
    /// program, system program, rent, recorder (signer).
    CreateSeriesMarket {
        market_id: u64,
        token_mint: Pubkey,
        coingecko_id: [u8; 32],
        start_price_micro_usd: u64,
        duration_index: u8,
        start_price_ts: i64,
    },
    /// Set the four series durations, shortest first. Admin
    /// only. All four must be positive and strictly
    /// increasing. Migrates a 97 or 121 byte config account
    /// to 153 bytes, admin pays the extra rent. Args: the
    /// four durations in seconds.
    /// Accounts: admin (signer, payer), config PDA, system
    /// program.
    SetSeriesDurations { durations: [i64; 4] },
    /// Set the global seed cap: percent of total seed capital
    /// (seed vault balance plus outstanding seed) that may be
    /// outstanding in open markets, and recalibrate the
    /// outstanding total from measured open markets. Admin
    /// only. Creation refuses on chain past the cap.
    /// Accounts: admin (signer, payer), config PDA, system
    /// program.
    SetSeedCap { percent: u8, outstanding_base: u64 },
    /// Sell part or all of a position back to the pool before
    /// close. Args: side (1 Yes, 2 No), stake amount in USDC
    /// base units to burn from that side, live price in micro
    /// USD attested by the recorder co-signature, quote time
    /// in unix seconds, minimum payout in USDC base units the
    /// seller accepts. The program prices the sell itself
    /// from the attested live price against the start price,
    /// the time left and the sigma and sell fee held in
    /// config, so the caller cannot name their own price: the
    /// recorder signs only a quote the API priced from the
    /// live CoinGecko price, and the quote dies after the
    /// freshness window. The burned stake leaves the position
    /// and the side total, the payout leaves the vault, and
    /// the sell fee stays in the pool for the remaining
    /// bettors. The creator has no position and cannot sell,
    /// and the house seed position can never sell, so the
    /// seed stays in every pool until resolve or void.
    /// Accounts: bettor (signer), market PDA, position PDA,
    /// market vault PDA, bettor token account, config PDA,
    /// recorder (signer), token program.
    SellShares {
        side: u8,
        stake_amount: u64,
        live_price_micro_usd: u64,
        quote_ts: i64,
        min_payout_base: u64,
    },
    /// Set the sell shares parameters held in config: sell
    /// fee in basis points of the sell value and hourly
    /// volatility sigma in basis points for sell pricing.
    /// Admin only. Sigma must be positive, the fee must be
    /// under 100 percent. Selling fails closed while sigma
    /// is zero. Args: sell fee bps, sigma bps per hour.
    /// Accounts: admin (signer), config PDA.
    SetSellParams { sell_fee_bps: u16, sigma_bps: u16 },
}

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    let instruction = Tier2Instruction::try_from_slice(data)
        .map_err(|_| ProgramError::InvalidInstructionData)?;
    match instruction {
        Tier2Instruction::InitVault => init_vault(program_id, accounts),
        Tier2Instruction::FundVault { amount } => fund_vault(program_id, accounts, amount),
        Tier2Instruction::CreateMarket {
            market_id,
            token_mint,
            coingecko_id,
            start_price_micro_usd,
            start_price_ts,
        } => create_market(
            program_id,
            accounts,
            market_id,
            token_mint,
            coingecko_id,
            start_price_micro_usd,
            start_price_ts,
        ),
        Tier2Instruction::PlaceBet { side, amount } => {
            place_bet(program_id, accounts, side, amount)
        }
        Tier2Instruction::Resolve {
            close_price_micro_usd,
            price_ts,
        } => resolve(program_id, accounts, close_price_micro_usd, price_ts),
        Tier2Instruction::Claim => claim(program_id, accounts),
        Tier2Instruction::Void => void_market(program_id, accounts),
        Tier2Instruction::InitConfig {
            creator_fee_lamports,
            seed_base,
            duration_secs,
        } => init_config(
            program_id,
            accounts,
            creator_fee_lamports,
            seed_base,
            duration_secs,
        ),
        Tier2Instruction::UpdateConfig {
            creator_fee_lamports,
            seed_base,
            duration_secs,
        } => update_config(
            program_id,
            accounts,
            creator_fee_lamports,
            seed_base,
            duration_secs,
        ),
        Tier2Instruction::SetRecorderGrace {
            recorder,
            void_grace_secs,
        } => set_recorder_grace(program_id, accounts, recorder, void_grace_secs),
        Tier2Instruction::CreateSeriesMarket {
            market_id,
            token_mint,
            coingecko_id,
            start_price_micro_usd,
            duration_index,
            start_price_ts,
        } => create_series_market(
            program_id,
            accounts,
            market_id,
            token_mint,
            coingecko_id,
            start_price_micro_usd,
            duration_index,
            start_price_ts,
        ),
        Tier2Instruction::SetSeriesDurations { durations } => {
            set_series_durations(program_id, accounts, durations)
        }
        Tier2Instruction::SetSeedCap {
            percent,
            outstanding_base,
        } => set_seed_cap_instruction(program_id, accounts, percent, outstanding_base),
        Tier2Instruction::SellShares {
            side,
            stake_amount,
            live_price_micro_usd,
            quote_ts,
            min_payout_base,
        } => sell_shares(
            program_id,
            accounts,
            side,
            stake_amount,
            live_price_micro_usd,
            quote_ts,
            min_payout_base,
        ),
        Tier2Instruction::SetSellParams {
            sell_fee_bps,
            sigma_bps,
        } => set_sell_params_instruction(program_id, accounts, sell_fee_bps, sigma_bps),
    }
}

// Account load and save helpers.

fn load_market(account: &AccountInfo) -> Result<Market, ProgramError> {
    let data = account.try_borrow_data()?;
    if data.len() < MARKET_LEN {
        return Err(Tier2Error::AccountMismatch.into());
    }
    let market = Market::try_from_slice(&data[..MARKET_LEN])
        .map_err(|_| ProgramError::InvalidAccountData)?;
    if market.discriminator != Market::DISCRIMINATOR {
        return Err(Tier2Error::AccountMismatch.into());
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
        return Err(Tier2Error::AccountMismatch.into());
    }
    let position = Position::try_from_slice(&data[..POSITION_LEN])
        .map_err(|_| ProgramError::InvalidAccountData)?;
    if position.discriminator != Position::DISCRIMINATOR {
        return Err(Tier2Error::AccountMismatch.into());
    }
    Ok(position)
}

fn save_position(account: &AccountInfo, position: &Position) -> ProgramResult {
    let mut data = account.try_borrow_mut_data()?;
    position
        .serialize(&mut &mut data[..POSITION_LEN])
        .map_err(|_| ProgramError::InvalidAccountData)?;
    Ok(())
}

fn load_config(
    program_id: &Pubkey,
    account: &AccountInfo,
) -> Result<Config, ProgramError> {
    let (config_pda, _bump) = Config::config_pda(program_id);
    if config_pda != *account.key {
        return Err(Tier2Error::AccountMismatch.into());
    }
    if account.owner != program_id {
        return Err(Tier2Error::ConfigNotInitialized.into());
    }
    let data = account.try_borrow_data()?;
    if data.len() < CONFIG_LEN_V1 {
        return Err(Tier2Error::ConfigNotInitialized.into());
    }
    if data[0..8] != Config::DISCRIMINATOR {
        return Err(Tier2Error::ConfigNotInitialized.into());
    }
    if data.len() >= CONFIG_LEN {
        let config = Config::try_from_slice(&data[..CONFIG_LEN])
            .map_err(|_| ProgramError::InvalidAccountData)?;
        return Ok(config);
    }
    // Older account: 121 bytes has recorder and grace but no
    // series durations, 97 bytes has neither. Parse what is
    // there and leave the rest unset, so creation and series
    // creation fail closed until SetRecorderGrace or
    // SetSeriesDurations migrates the account to 153 bytes.
    let admin = Pubkey::try_from(&data[8..40])
        .map_err(|_| ProgramError::InvalidAccountData)?;
    let creator_fee_lamports =
        u64::from_le_bytes(data[40..48].try_into().unwrap());
    let seed_base = u64::from_le_bytes(data[48..56].try_into().unwrap());
    let duration_secs =
        i64::from_le_bytes(data[56..64].try_into().unwrap());
    let (void_grace_secs, recorder) = if data.len() >= CONFIG_LEN_V2 {
        let grace = i64::from_le_bytes(data[65..73].try_into().unwrap());
        let recorder = Pubkey::try_from(&data[73..105])
            .map_err(|_| ProgramError::InvalidAccountData)?;
        (grace, recorder)
    } else {
        (0, Pubkey::default())
    };
    let mut config = Config::new(
        admin,
        creator_fee_lamports,
        seed_base,
        duration_secs,
        data[64],
        void_grace_secs,
        recorder,
        [0; 4],
    );
    if data.len() >= CONFIG_LEN_V2 {
        config.reserved.copy_from_slice(&data[105..121]);
    }
    Ok(config)
}

fn save_config(account: &AccountInfo, config: &Config) -> ProgramResult {
    if account.data_len() < CONFIG_LEN {
        // Older account not migrated yet. Refuse rather than
        // truncate recorder, grace or series durations away.
        // SetRecorderGrace and SetSeriesDurations realloc to
        // the full size first.
        return Err(Tier2Error::ConfigNotInitialized.into());
    }
    let mut data = account.try_borrow_mut_data()?;
    config
        .serialize(&mut &mut data[..CONFIG_LEN])
        .map_err(|_| ProgramError::InvalidAccountData)?;
    Ok(())
}

fn check_keeper(signer: &AccountInfo) -> ProgramResult {
    if !signer.is_signer {
        return Err(Tier2Error::Unauthorized.into());
    }
    if *signer.key != keeper_pubkey() {
        return Err(Tier2Error::NotKeeper.into());
    }
    Ok(())
}

/// Read a token account's mint and owner, checking the mint is
/// an accepted USDC mint. Returns (mint, owner).
fn token_account_mint_owner(
    account: &AccountInfo,
) -> Result<(Pubkey, Pubkey), ProgramError> {
    let data = account.try_borrow_data()?;
    let token = spl_token::state::Account::unpack(&data)
        .map_err(|_| ProgramError::InvalidAccountData)?;
    if !is_accepted_usdc_mint(&token.mint) {
        return Err(Tier2Error::WrongMint.into());
    }
    Ok((token.mint, token.owner))
}

fn token_account_amount(account: &AccountInfo) -> Result<u64, ProgramError> {
    let data = account.try_borrow_data()?;
    if data.len() < 72 {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(u64::from_le_bytes(data[64..72].try_into().unwrap()))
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

/// Create an SPL token account at a PDA and initialise it with
/// the given authority.
#[allow(clippy::too_many_arguments)]
fn create_token_account_pda<'a>(
    payer: &AccountInfo<'a>,
    token_account: &AccountInfo<'a>,
    mint_account: &AccountInfo<'a>,
    authority: &Pubkey,
    token_program: &AccountInfo<'a>,
    system_program: &AccountInfo<'a>,
    seeds: &[&[u8]],
) -> ProgramResult {
    let rent = Rent::get()?;
    let lamports = rent.minimum_balance(spl_token::state::Account::LEN);
    invoke_signed(
        &system_instruction::create_account(
            payer.key,
            token_account.key,
            lamports,
            spl_token::state::Account::LEN as u64,
            &spl_token::id(),
        ),
        &[
            payer.clone(),
            token_account.clone(),
            system_program.clone(),
        ],
        &[seeds],
    )?;
    invoke(
        &spl_token::instruction::initialize_account3(
            &spl_token::id(),
            token_account.key,
            mint_account.key,
            authority,
        )?,
        &[
            token_account.clone(),
            mint_account.clone(),
            token_program.clone(),
        ],
    )
}

fn transfer_tokens<'a>(
    from: &AccountInfo<'a>,
    to: &AccountInfo<'a>,
    authority: &AccountInfo<'a>,
    token_program: &AccountInfo<'a>,
    amount: u64,
) -> ProgramResult {
    invoke(
        &spl_token::instruction::transfer(
            &spl_token::id(),
            from.key,
            to.key,
            authority.key,
            &[],
            amount,
        )?,
        &[
            from.clone(),
            to.clone(),
            authority.clone(),
            token_program.clone(),
        ],
    )
}

fn transfer_tokens_signed<'a>(
    from: &AccountInfo<'a>,
    to: &AccountInfo<'a>,
    authority: &AccountInfo<'a>,
    token_program: &AccountInfo<'a>,
    amount: u64,
    signer_seeds: &[&[u8]],
) -> ProgramResult {
    invoke_signed(
        &spl_token::instruction::transfer(
            &spl_token::id(),
            from.key,
            to.key,
            authority.key,
            &[],
            amount,
        )?,
        &[
            from.clone(),
            to.clone(),
            authority.clone(),
            token_program.clone(),
        ],
        &[signer_seeds],
    )
}

fn init_vault(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let keeper = next_account_info(iter)?;
    let seed_vault_account = next_account_info(iter)?;
    let mint_account = next_account_info(iter)?;
    let token_program = next_account_info(iter)?;
    let system_program = next_account_info(iter)?;
    let _rent_account = next_account_info(iter)?;

    check_keeper(keeper)?;
    if !is_accepted_usdc_mint(mint_account.key) {
        return Err(Tier2Error::WrongMint.into());
    }
    let (seed_vault_pda, bump) = seed_vault_pda(program_id);
    if seed_vault_pda != *seed_vault_account.key {
        return Err(Tier2Error::AccountMismatch.into());
    }
    if seed_vault_account.lamports() != 0 {
        return Err(Tier2Error::AlreadyInitialized.into());
    }
    let bump_arr = [bump];
    let seeds: [&[u8]; 2] = [SEED_VAULT_SEED, &bump_arr];
    // The seed vault is its own authority.
    create_token_account_pda(
        keeper,
        seed_vault_account,
        mint_account,
        &seed_vault_pda,
        token_program,
        system_program,
        &seeds,
    )?;
    msg!("Tier 2 seed vault created: {}", seed_vault_pda);
    Ok(())
}

fn fund_vault(program_id: &Pubkey, accounts: &[AccountInfo], amount: u64) -> ProgramResult {
    let iter = &mut accounts.iter();
    let keeper = next_account_info(iter)?;
    let keeper_token_account = next_account_info(iter)?;
    let seed_vault_account = next_account_info(iter)?;
    let token_program = next_account_info(iter)?;

    check_keeper(keeper)?;
    if amount == 0 {
        return Err(Tier2Error::InvalidAmount.into());
    }
    let (seed_vault_pda, _bump) = seed_vault_pda(program_id);
    if seed_vault_pda != *seed_vault_account.key {
        return Err(Tier2Error::AccountMismatch.into());
    }
    let (keeper_mint, keeper_owner) = token_account_mint_owner(keeper_token_account)?;
    if keeper_owner != *keeper.key {
        return Err(Tier2Error::AccountMismatch.into());
    }
    let (vault_mint, _vault_owner) = token_account_mint_owner(seed_vault_account)?;
    if vault_mint != keeper_mint {
        return Err(Tier2Error::WrongMint.into());
    }
    transfer_tokens(
        keeper_token_account,
        seed_vault_account,
        keeper,
        token_program,
        amount,
    )?;
    msg!("Tier 2 seed vault funded: {} base units", amount);
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn create_market(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    market_id: u64,
    token_mint: Pubkey,
    coingecko_id: [u8; 32],
    start_price_micro_usd: u64,
    start_price_ts: i64,
) -> ProgramResult {
    // Legacy single market: config duration, full creator fee,
    // same aligned close rule as a series leg.
    create_market_internal(
        program_id,
        accounts,
        market_id,
        token_mint,
        coingecko_id,
        start_price_micro_usd,
        None,
        start_price_ts,
    )
}

#[allow(clippy::too_many_arguments)]
fn create_series_market(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    market_id: u64,
    token_mint: Pubkey,
    coingecko_id: [u8; 32],
    start_price_micro_usd: u64,
    duration_index: u8,
    start_price_ts: i64,
) -> ProgramResult {
    create_market_internal(
        program_id,
        accounts,
        market_id,
        token_mint,
        coingecko_id,
        start_price_micro_usd,
        Some(duration_index),
        start_price_ts,
    )
}

/// Shared market creation. A duration index of None is the
/// legacy CreateMarket: nominal length is the single config
/// duration and the full creator fee is charged. Some(index)
/// is one series leg: nominal length is that entry of the
/// config series durations, the creator fee is charged on
/// leg 0 only, and the house seed is the full config seed
/// either way. Both paths close on the next UTC epoch
/// boundary for the nominal duration, rolled one duration
/// when under 300 seconds would remain, and both store the
/// recorder attested start price time in reserved [0..8].
#[allow(clippy::too_many_arguments)]
fn create_market_internal(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    market_id: u64,
    token_mint: Pubkey,
    coingecko_id: [u8; 32],
    start_price_micro_usd: u64,
    duration_index: Option<u8>,
    start_price_ts: i64,
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let creator = next_account_info(iter)?;
    let house_wallet = next_account_info(iter)?;
    let config_account = next_account_info(iter)?;
    let market_account = next_account_info(iter)?;
    let vault_account = next_account_info(iter)?;
    let house_position_account = next_account_info(iter)?;
    let seed_vault_account = next_account_info(iter)?;
    let mint_account = next_account_info(iter)?;
    let token_program = next_account_info(iter)?;
    let system_program = next_account_info(iter)?;
    let _rent_account = next_account_info(iter)?;
    // Recorder gate: trailing signer account, required. A
    // direct caller with no recorder signature is refused
    // here, before any account is created or fee moves.
    let recorder_account = next_account_info(iter)
        .map_err(|_| ProgramError::from(Tier2Error::NotRecorder))?;

    if !creator.is_signer {
        return Err(Tier2Error::Unauthorized.into());
    }
    if *house_wallet.key != keeper_pubkey() {
        return Err(Tier2Error::AccountMismatch.into());
    }
    if start_price_micro_usd == 0 {
        return Err(Tier2Error::InvalidPrice.into());
    }
    // The fee, seed and duration come from config, never from
    // the caller. InitConfig and UpdateConfig keep all three
    // positive, so a market can never draw seed for a token
    // fee or close before it opens.
    let mut config = load_config(program_id, config_account)?;
    if config.recorder == Pubkey::default() {
        return Err(Tier2Error::RecorderNotSet.into());
    }
    if !recorder_authorized(&config.recorder, recorder_account.key, recorder_account.is_signer) {
        return Err(Tier2Error::NotRecorder.into());
    }
    let seed_base = config.seed_base;
    let (creator_fee_lamports, duration_secs) = match duration_index {
        None => (config.creator_fee_lamports, config.duration_secs),
        Some(index) => {
            if index as usize >= config.series_durations.len() {
                return Err(Tier2Error::InvalidDurationIndex.into());
            }
            let duration = series_duration(&config.series_durations, index)
                .ok_or(Tier2Error::InvalidSeriesDurations)?;
            (
                series_creator_fee_lamports(config.creator_fee_lamports, index),
                duration,
            )
        }
    };
    if seed_base == 0 {
        return Err(Tier2Error::InvalidSeed.into());
    }
    // A charged fee must be positive. Series legs after the
    // first carry a fee of zero on purpose and move no fee.
    let fee_charged = duration_index.map_or(true, |index| index == 0);
    if fee_charged && creator_fee_lamports == 0 {
        return Err(Tier2Error::InvalidAmount.into());
    }
    if duration_secs <= 0 {
        return Err(Tier2Error::InvalidAmount.into());
    }
    // Creation time and aligned close, fixed before any
    // account is created or fee moves. The start price time
    // rides in the recorder co-signed instruction, so the
    // recorder attests price and time together, and the
    // program bounds that time against the chain clock that
    // becomes created_ts.
    let clock = Clock::get()?;
    let created_ts = clock.unix_timestamp;
    if !valid_start_price_ts(start_price_ts, created_ts) {
        return Err(Tier2Error::InvalidStartPriceTs.into());
    }
    let close_ts = aligned_close_ts(created_ts, duration_secs)
        .ok_or(Tier2Error::ArithmeticOverflow)?;
    if !is_accepted_usdc_mint(mint_account.key) {
        return Err(Tier2Error::WrongMint.into());
    }
    let (market_pda, market_bump) = Market::market_pda(program_id, market_id);
    if market_pda != *market_account.key {
        return Err(Tier2Error::AccountMismatch.into());
    }
    let (vault_pda, vault_bump) = Market::vault_pda(program_id, &market_pda);
    if vault_pda != *vault_account.key {
        return Err(Tier2Error::AccountMismatch.into());
    }
    let (house_position_pda, house_position_bump) =
        Position::position_pda(program_id, &market_pda, house_wallet.key);
    if house_position_pda != *house_position_account.key {
        return Err(Tier2Error::AccountMismatch.into());
    }
    let (seed_vault_pda, seed_vault_bump) = seed_vault_pda(program_id);
    if seed_vault_pda != *seed_vault_account.key {
        return Err(Tier2Error::AccountMismatch.into());
    }
    let (vault_mint, _vault_owner) = token_account_mint_owner(seed_vault_account)?;
    if vault_mint != *mint_account.key {
        return Err(Tier2Error::WrongMint.into());
    }
    if market_account.lamports() != 0 {
        return Err(Tier2Error::AlreadyInitialized.into());
    }
    // Global seed cap, refused on chain before any account is
    // created or fee moves. Percent and outstanding live in
    // config, vault balance is read live, nothing hardcoded.
    let vault_balance = token_account_amount(seed_vault_account)?;
    if !seed_cap_allows(
        seed_cap_percent(&config),
        outstanding_seed_base(&config),
        seed_base,
        vault_balance,
    ) {
        return Err(Tier2Error::SeedCapExceeded.into());
    }

    // Market account.
    let id_bytes = market_id.to_le_bytes();
    let market_bump_arr = [market_bump];
    let market_seeds: [&[u8]; 3] = [MARKET_SEED, &id_bytes, &market_bump_arr];
    create_pda_account(
        creator,
        market_account,
        system_program,
        program_id,
        &market_seeds,
        MARKET_LEN,
    )?;

    // Market vault token account, authority is the market PDA.
    let vault_bump_arr = [vault_bump];
    let vault_seeds: [&[u8]; 3] = [VAULT_SEED, market_pda.as_ref(), &vault_bump_arr];
    create_token_account_pda(
        creator,
        vault_account,
        mint_account,
        &market_pda,
        token_program,
        system_program,
        &vault_seeds,
    )?;

    // House seed position account, creator pays the rent.
    let house_position_bump_arr = [house_position_bump];
    let house_position_seeds: [&[u8]; 4] = [
        crate::state::POSITION_SEED,
        market_pda.as_ref(),
        house_wallet.key.as_ref(),
        &house_position_bump_arr,
    ];
    create_pda_account(
        creator,
        house_position_account,
        system_program,
        program_id,
        &house_position_seeds,
        POSITION_LEN,
    )?;

    // Creator fee in SOL to the house wallet. Series legs
    // after the first charge no fee, so no transfer runs.
    if creator_fee_lamports > 0 {
        invoke(
            &system_instruction::transfer(
                creator.key,
                house_wallet.key,
                creator_fee_lamports,
            ),
            &[
                creator.clone(),
                house_wallet.clone(),
                system_program.clone(),
            ],
        )?;
    }

    // Seed USDC from the seed vault into the market vault. The
    // seed vault is its own authority, signed with its seeds.
    // If the vault is underfunded this fails and the whole
    // creation rolls back.
    let seed_vault_bump_arr = [seed_vault_bump];
    let seed_vault_seeds: [&[u8]; 2] = [SEED_VAULT_SEED, &seed_vault_bump_arr];
    transfer_tokens_signed(
        seed_vault_account,
        vault_account,
        seed_vault_account,
        token_program,
        seed_base,
        &seed_vault_seeds,
    )?;

    let (yes_half, no_half) = split_seed(seed_base);
    let mut market = Market {
        discriminator: Market::DISCRIMINATOR,
        creator: *creator.key,
        token_mint,
        coingecko_id,
        start_price_micro_usd,
        close_price_micro_usd: 0,
        created_ts,
        close_ts,
        seed_base,
        yes_total: yes_half,
        no_total: no_half,
        distributable_base: 0,
        resolved_ts: 0,
        market_id,
        status: STATUS_OPEN,
        winning_side: 0,
        bump: market_bump,
        vault_bump,
        reserved: [0u8; 32],
    };
    market.set_start_price_ts(start_price_ts);
    save_market(market_account, &market)?;

    let mut house_position =
        Position::new(*house_wallet.key, market_pda, house_position_bump);
    house_position.yes_amount = yes_half;
    house_position.no_amount = no_half;
    save_position(house_position_account, &house_position)?;
    let new_outstanding = outstanding_seed_base(&config)
        .checked_add(seed_base)
        .ok_or(Tier2Error::ArithmeticOverflow)?;
    let percent = seed_cap_percent(&config);
    set_seed_cap(&mut config, percent, new_outstanding);
    save_config(config_account, &config)?;

    msg!(
        "Tier 2 market {} created by {}, seed {} base units, start price ts {}, closes at {}",
        market_id,
        creator.key,
        seed_base,
        start_price_ts,
        close_ts
    );
    Ok(())
}

fn init_config(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    creator_fee_lamports: u64,
    seed_base: u64,
    duration_secs: i64,
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let keeper = next_account_info(iter)?;
    let config_account = next_account_info(iter)?;
    let system_program = next_account_info(iter)?;
    let _rent_account = next_account_info(iter)?;

    check_keeper(keeper)?;
    if creator_fee_lamports == 0 {
        return Err(Tier2Error::InvalidAmount.into());
    }
    if seed_base == 0 {
        return Err(Tier2Error::InvalidSeed.into());
    }
    if duration_secs <= 0 {
        return Err(Tier2Error::InvalidAmount.into());
    }
    let (config_pda, bump) = Config::config_pda(program_id);
    if config_pda != *config_account.key {
        return Err(Tier2Error::AccountMismatch.into());
    }
    if config_account.lamports() != 0 {
        return Err(Tier2Error::AlreadyInitialized.into());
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
    // Series durations start at zero: series creation fails
    // closed until the admin sets them.
    let config = Config::new(
        *keeper.key,
        creator_fee_lamports,
        seed_base,
        duration_secs,
        bump,
        0,
        Pubkey::default(),
        [0; 4],
    );
    save_config(config_account, &config)?;
    msg!(
        "Tier 2 config created: creator fee {} lamports, seed {} base units, duration {} seconds",
        creator_fee_lamports,
        seed_base,
        duration_secs
    );
    Ok(())
}

fn update_config(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    creator_fee_lamports: u64,
    seed_base: u64,
    duration_secs: i64,
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let admin = next_account_info(iter)?;
    let config_account = next_account_info(iter)?;

    if !admin.is_signer {
        return Err(Tier2Error::Unauthorized.into());
    }
    let mut config = load_config(program_id, config_account)?;
    if *admin.key != config.admin {
        return Err(Tier2Error::NotAdmin.into());
    }
    config.apply_update(creator_fee_lamports, seed_base, duration_secs);
    save_config(config_account, &config)?;
    msg!(
        "Tier 2 config updated: creator fee {} lamports, seed {} base units, duration {} seconds",
        config.creator_fee_lamports,
        config.seed_base,
        config.duration_secs
    );
    Ok(())
}

/// Grow an older config account to the full size, admin
/// paying any extra rent, so save_config can write every
/// field. A no-op once the account is already full size.
fn ensure_config_space<'a>(
    admin: &AccountInfo<'a>,
    config_account: &AccountInfo<'a>,
    system_program: &AccountInfo<'a>,
) -> ProgramResult {
    if config_account.data_len() < CONFIG_LEN {
        let rent = Rent::get()?;
        let needed = rent.minimum_balance(CONFIG_LEN);
        if config_account.lamports() < needed {
            invoke(
                &system_instruction::transfer(
                    admin.key,
                    config_account.key,
                    needed - config_account.lamports(),
                ),
                &[
                    admin.clone(),
                    config_account.clone(),
                    system_program.clone(),
                ],
            )?;
        }
        config_account.realloc(CONFIG_LEN, false)?;
    }
    Ok(())
}

fn set_recorder_grace(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    recorder: Pubkey,
    void_grace_secs: i64,
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let admin = next_account_info(iter)?;
    let config_account = next_account_info(iter)?;
    let system_program = next_account_info(iter)?;

    if !admin.is_signer {
        return Err(Tier2Error::Unauthorized.into());
    }
    if void_grace_secs < 0 {
        return Err(Tier2Error::InvalidAmount.into());
    }
    let mut config = load_config(program_id, config_account)?;
    if *admin.key != config.admin {
        return Err(Tier2Error::NotAdmin.into());
    }
    if recorder != Pubkey::default() {
        config.recorder = recorder;
    }
    if void_grace_secs != 0 {
        config.void_grace_secs = void_grace_secs;
    }
    ensure_config_space(admin, config_account, system_program)?;
    save_config(config_account, &config)?;
    msg!(
        "Tier 2 recorder and grace set: recorder {}, void grace {} seconds",
        config.recorder,
        config.void_grace_secs
    );
    Ok(())
}

fn set_series_durations(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    durations: [i64; 4],
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let admin = next_account_info(iter)?;
    let config_account = next_account_info(iter)?;
    let system_program = next_account_info(iter)?;

    if !admin.is_signer {
        return Err(Tier2Error::Unauthorized.into());
    }
    let mut config = load_config(program_id, config_account)?;
    if *admin.key != config.admin {
        return Err(Tier2Error::NotAdmin.into());
    }
    if !valid_series_durations(&durations) {
        return Err(Tier2Error::InvalidSeriesDurations.into());
    }
    config.series_durations = durations;
    ensure_config_space(admin, config_account, system_program)?;
    save_config(config_account, &config)?;
    msg!(
        "Tier 2 series durations set: {} {} {} {} seconds",
        durations[0],
        durations[1],
        durations[2],
        durations[3]
    );
    Ok(())
}

fn set_seed_cap_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    percent: u8,
    outstanding_base: u64,
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let admin = next_account_info(iter)?;
    let config_account = next_account_info(iter)?;
    let system_program = next_account_info(iter)?;
    if !admin.is_signer {
        return Err(Tier2Error::Unauthorized.into());
    }
    if percent == 0 || percent > 100 {
        return Err(Tier2Error::InvalidSeedCap.into());
    }
    let mut config = load_config(program_id, config_account)?;
    if *admin.key != config.admin {
        return Err(Tier2Error::NotAdmin.into());
    }
    set_seed_cap(&mut config, percent, outstanding_base);
    ensure_config_space(admin, config_account, system_program)?;
    save_config(config_account, &config)?;
    msg!(
        "Tier 2 seed cap set: {} percent, outstanding {} base units",
        percent,
        outstanding_base
    );
    Ok(())
}

/// Release a settled or voided market seed from the
/// outstanding total. Optional trailing config account: old
/// clients without it leave the seed counted, conservative,
/// until admin recalibrates with SetSeedCap.
fn release_outstanding_seed(
    program_id: &Pubkey,
    config_account: Option<&AccountInfo>,
    seed_base: u64,
) -> ProgramResult {
    if let Some(config_account) = config_account {
        let mut config = load_config(program_id, config_account)?;
        let outstanding = outstanding_seed_base(&config).saturating_sub(seed_base);
        let percent = seed_cap_percent(&config);
        set_seed_cap(&mut config, percent, outstanding);
        save_config(config_account, &config)?;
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
    let token_program = next_account_info(iter)?;
    let system_program = next_account_info(iter)?;
    let _rent_account = next_account_info(iter)?;

    if !bettor.is_signer {
        return Err(Tier2Error::Unauthorized.into());
    }
    if side != SIDE_YES && side != SIDE_NO {
        return Err(Tier2Error::InvalidSide.into());
    }
    if amount < MIN_BET_BASE {
        return Err(Tier2Error::BetTooSmall.into());
    }
    if amount > MAX_BET_BASE {
        return Err(Tier2Error::BetTooLarge.into());
    }
    let mut market = load_market(market_account)?;
    let (market_pda, _bump) = Market::market_pda(program_id, market.market_id);
    if market_pda != *market_account.key {
        return Err(Tier2Error::AccountMismatch.into());
    }
    if market.status != STATUS_OPEN {
        return Err(Tier2Error::MarketNotOpen.into());
    }
    let clock = Clock::get()?;
    if clock.unix_timestamp >= market.close_ts {
        return Err(Tier2Error::MarketClosedForBetting.into());
    }
    if *bettor.key == market.creator {
        return Err(Tier2Error::CreatorCannotBet.into());
    }
    // The house position is the seed alone. Void accounting
    // treats totals minus seed as non-house stakes, so the
    // keeper can never add a bet on top of the seed.
    if *bettor.key == keeper_pubkey() {
        return Err(Tier2Error::Unauthorized.into());
    }
    let (vault_pda, _vault_bump) = Market::vault_pda(program_id, &market_pda);
    if vault_pda != *vault_account.key {
        return Err(Tier2Error::AccountMismatch.into());
    }
    let (position_pda, position_bump) =
        Position::position_pda(program_id, &market_pda, bettor.key);
    if position_pda != *position_account.key {
        return Err(Tier2Error::AccountMismatch.into());
    }
    let (bettor_mint, token_owner) = token_account_mint_owner(bettor_token_account)?;
    if token_owner != *bettor.key {
        return Err(Tier2Error::AccountMismatch.into());
    }
    // The bet must land in a vault holding the same mint the
    // bettor pays with, so devnet and mainnet USDC never mix.
    let (vault_mint, _vault_owner) = token_account_mint_owner(vault_account)?;
    if vault_mint != bettor_mint {
        return Err(Tier2Error::WrongMint.into());
    }

    let mut position = if position_account.lamports() == 0 {
        let bump_arr = [position_bump];
        let seeds: [&[u8]; 4] = [
            crate::state::POSITION_SEED,
            market_pda.as_ref(),
            bettor.key.as_ref(),
            &bump_arr,
        ];
        create_pda_account(
            bettor,
            position_account,
            system_program,
            program_id,
            &seeds,
            POSITION_LEN,
        )?;
        Position::new(*bettor.key, market_pda, position_bump)
    } else {
        let position = load_position(position_account)?;
        if position.bettor != *bettor.key || position.market != market_pda {
            return Err(Tier2Error::AccountMismatch.into());
        }
        if position.claimed != 0 {
            return Err(Tier2Error::AlreadyClaimed.into());
        }
        position
    };

    transfer_tokens(
        bettor_token_account,
        vault_account,
        bettor,
        token_program,
        amount,
    )?;

    if side == SIDE_YES {
        position.yes_amount = position
            .yes_amount
            .checked_add(amount)
            .ok_or(Tier2Error::ArithmeticOverflow)?;
        market.yes_total = market
            .yes_total
            .checked_add(amount)
            .ok_or(Tier2Error::ArithmeticOverflow)?;
    } else {
        position.no_amount = position
            .no_amount
            .checked_add(amount)
            .ok_or(Tier2Error::ArithmeticOverflow)?;
        market.no_total = market
            .no_total
            .checked_add(amount)
            .ok_or(Tier2Error::ArithmeticOverflow)?;
    }
    save_position(position_account, &position)?;
    save_market(market_account, &market)?;
    msg!(
        "Tier 2 bet: market {} side {} amount {} base units",
        market.market_id,
        side,
        amount
    );
    Ok(())
}

fn resolve(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    close_price_micro_usd: u64,
    price_ts: i64,
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let keeper = next_account_info(iter)?;
    let market_account = next_account_info(iter)?;
    let vault_account = next_account_info(iter)?;
    let house_token_account = next_account_info(iter)?;
    let creator_token_account = next_account_info(iter)?;
    let token_program = next_account_info(iter)?;
    let config_account = next_account_info(iter).ok();

    check_keeper(keeper)?;
    if close_price_micro_usd == 0 {
        return Err(Tier2Error::InvalidPrice.into());
    }
    let mut market = load_market(market_account)?;
    let (market_pda, market_bump) = Market::market_pda(program_id, market.market_id);
    if market_pda != *market_account.key {
        return Err(Tier2Error::AccountMismatch.into());
    }
    if market.status != STATUS_OPEN {
        return Err(Tier2Error::MarketNotOpen.into());
    }
    let clock = Clock::get()?;
    if clock.unix_timestamp < market.close_ts {
        return Err(Tier2Error::ResolveTooEarly.into());
    }
    // The price must be timed inside the close window, so a
    // keeper that arrives late settles on the chart point at
    // close, never on the live price at submission. Checked
    // before any fee moves.
    if !valid_close_price_ts(price_ts, market.close_ts, clock.unix_timestamp) {
        return Err(Tier2Error::InvalidClosePriceTs.into());
    }
    let (vault_pda, _vault_bump) = Market::vault_pda(program_id, &market_pda);
    if vault_pda != *vault_account.key {
        return Err(Tier2Error::AccountMismatch.into());
    }
    let (_house_mint, house_owner) = token_account_mint_owner(house_token_account)?;
    if house_owner != keeper_pubkey() {
        return Err(Tier2Error::AccountMismatch.into());
    }
    let (creator_mint, creator_owner) =
        token_account_mint_owner(creator_token_account)?;
    if creator_owner != market.creator {
        return Err(Tier2Error::AccountMismatch.into());
    }
    let (vault_mint, _vault_owner) = token_account_mint_owner(vault_account)?;
    if vault_mint != _house_mint || vault_mint != creator_mint {
        return Err(Tier2Error::WrongMint.into());
    }

    // Settle from money actually held. Earlier sells burn
    // stake s and pay q, so the vault can sit above totals
    // after a discount sell or below totals after a premium
    // sell. Fees and the distributable come from the vault,
    // so fee plus winner claims equal the vault: no stranded
    // residual, no shortfall. Legacy sells are captured the
    // same way because the vault is read here, not inferred.
    let pool = token_account_amount(vault_account)?;
    let residual = pool as i128 - market.pool_base() as i128;
    if residual < i64::MIN as i128 || residual > i64::MAX as i128 {
        return Err(Tier2Error::ArithmeticOverflow.into());
    }
    market.set_sell_residual_base(residual as i64);
    let (house_fee, creator_fee, distributable) = resolve_fees(market.pool_base(), pool);

    let id_bytes = market.market_id.to_le_bytes();
    let bump_arr = [market_bump];
    let market_seeds: [&[u8]; 3] = [MARKET_SEED, &id_bytes, &bump_arr];
    if house_fee > 0 {
        transfer_tokens_signed(
            vault_account,
            house_token_account,
            market_account,
            token_program,
            house_fee,
            &market_seeds,
        )?;
    }
    if creator_fee > 0 {
        transfer_tokens_signed(
            vault_account,
            creator_token_account,
            market_account,
            token_program,
            creator_fee,
            &market_seeds,
        )?;
    }

    market.winning_side = winning_side(market.start_price_micro_usd, close_price_micro_usd);
    market.close_price_micro_usd = close_price_micro_usd;
    market.set_close_price_ts(price_ts);
    market.distributable_base = distributable;
    market.resolved_ts = clock.unix_timestamp;
    market.status = STATUS_RESOLVED;
    save_market(market_account, &market)?;
    release_outstanding_seed(program_id, config_account, market.seed_base)?;
    msg!(
        "Tier 2 market {} resolved: winning side {}, pool {}, house fee {}, creator fee {}, distributable {}, close price ts {}",
        market.market_id,
        market.winning_side,
        pool,
        house_fee,
        creator_fee,
        distributable,
        price_ts
    );
    Ok(())
}

fn claim(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let bettor = next_account_info(iter)?;
    let market_account = next_account_info(iter)?;
    let position_account = next_account_info(iter)?;
    let vault_account = next_account_info(iter)?;
    let destination_token_account = next_account_info(iter)?;
    let token_program = next_account_info(iter)?;

    if !bettor.is_signer {
        return Err(Tier2Error::Unauthorized.into());
    }
    let market = load_market(market_account)?;
    let (market_pda, market_bump) = Market::market_pda(program_id, market.market_id);
    if market_pda != *market_account.key {
        return Err(Tier2Error::AccountMismatch.into());
    }
    if market.status == STATUS_OPEN {
        return Err(Tier2Error::MarketNotSettled.into());
    }
    let (vault_pda, _vault_bump) = Market::vault_pda(program_id, &market_pda);
    if vault_pda != *vault_account.key {
        return Err(Tier2Error::AccountMismatch.into());
    }
    let (position_pda, _position_bump) =
        Position::position_pda(program_id, &market_pda, bettor.key);
    if position_pda != *position_account.key {
        return Err(Tier2Error::AccountMismatch.into());
    }
    let mut position = load_position(position_account)?;
    if position.bettor != *bettor.key || position.market != market_pda {
        return Err(Tier2Error::AccountMismatch.into());
    }
    if position.claimed != 0 {
        return Err(Tier2Error::AlreadyClaimed.into());
    }
    let (_dest_mint, dest_owner) = token_account_mint_owner(destination_token_account)?;
    if *bettor.key == keeper_pubkey() {
        // The house seed recycles into the seed vault, nowhere
        // else.
        let (seed_vault_pda, _bump) = seed_vault_pda(program_id);
        if *destination_token_account.key != seed_vault_pda {
            return Err(Tier2Error::AccountMismatch.into());
        }
    } else if dest_owner != *bettor.key {
        return Err(Tier2Error::AccountMismatch.into());
    }

    let payout = if market.status == STATUS_RESOLVED {
        winner_payout(
            position.amount_on(market.winning_side),
            market.winning_total(),
            market.distributable_base,
        )
    } else if market.void_pool_recorded() {
        // Void with the actual vault recorded at void:
        // non-house stakes refund in full while the vault
        // covers them, the house seed takes the residual,
        // and a legacy shortfall splits pro rata. Claims
        // sum to the recorded vault, never past it.
        void_payout(
            void_refund(position.yes_amount, position.no_amount)
                .ok_or(Tier2Error::ArithmeticOverflow)?,
            *bettor.key == keeper_pubkey(),
            market.pool_base(),
            market.seed_base,
            market.distributable_base,
        )
    } else {
        // Legacy void recorded before the vault pool was
        // stored: full stake back, both sides, no fee.
        void_refund(position.yes_amount, position.no_amount)
            .ok_or(Tier2Error::ArithmeticOverflow)?
    };
    if payout == 0 {
        return Err(Tier2Error::NothingToClaim.into());
    }

    let id_bytes = market.market_id.to_le_bytes();
    let bump_arr = [market_bump];
    let market_seeds: [&[u8]; 3] = [MARKET_SEED, &id_bytes, &bump_arr];
    transfer_tokens_signed(
        vault_account,
        destination_token_account,
        market_account,
        token_program,
        payout,
        &market_seeds,
    )?;

    position.claimed = 1;
    save_position(position_account, &position)?;
    msg!(
        "Tier 2 claim: market {} bettor {} payout {} base units",
        market.market_id,
        bettor.key,
        payout
    );
    Ok(())
}

fn set_sell_params_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    sell_fee_bps_arg: u16,
    sigma_bps_arg: u16,
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let admin = next_account_info(iter)?;
    let config_account = next_account_info(iter)?;
    if !admin.is_signer {
        return Err(Tier2Error::Unauthorized.into());
    }
    if sigma_bps_arg == 0 || sell_fee_bps_arg as u64 >= crate::state::BPS_DENOMINATOR {
        return Err(Tier2Error::SellNotConfigured.into());
    }
    let mut config = load_config(program_id, config_account)?;
    if *admin.key != config.admin {
        return Err(Tier2Error::NotAdmin.into());
    }
    set_sell_params(&mut config, sell_fee_bps_arg, sigma_bps_arg);
    save_config(config_account, &config)?;
    msg!(
        "Tier 2 sell params set: fee {} bps, sigma {} bps per hour",
        sell_fee_bps_arg,
        sigma_bps_arg
    );
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn sell_shares(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    side: u8,
    stake_amount: u64,
    live_price_micro_usd: u64,
    quote_ts: i64,
    min_payout_base: u64,
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let bettor = next_account_info(iter)?;
    let market_account = next_account_info(iter)?;
    let position_account = next_account_info(iter)?;
    let vault_account = next_account_info(iter)?;
    let bettor_token_account = next_account_info(iter)?;
    let config_account = next_account_info(iter)?;
    let recorder = next_account_info(iter)?;
    let token_program = next_account_info(iter)?;

    if !bettor.is_signer {
        return Err(Tier2Error::Unauthorized.into());
    }
    if side != SIDE_YES && side != SIDE_NO {
        return Err(Tier2Error::InvalidSide.into());
    }
    if stake_amount < MIN_SELL_BASE {
        return Err(Tier2Error::InvalidAmount.into());
    }
    if live_price_micro_usd == 0 {
        return Err(Tier2Error::InvalidPrice.into());
    }
    // The house seed position can never sell: the seed stays
    // in the pool until resolve or void, so outstanding seed
    // accounting and pool depth never move under a sell.
    if *bettor.key == keeper_pubkey() {
        return Err(Tier2Error::Unauthorized.into());
    }
    let config = load_config(program_id, config_account)?;
    let sigma_bps = sell_sigma_bps(&config);
    if sigma_bps == 0 {
        return Err(Tier2Error::SellNotConfigured.into());
    }
    // The recorder attests the live price by co-signing, the
    // same gate as creation: a sell priced by the caller
    // alone cannot exist.
    if !recorder_authorized(&config.recorder, recorder.key, recorder.is_signer) {
        return Err(Tier2Error::NotRecorder.into());
    }
    let mut market = load_market(market_account)?;
    let (market_pda, market_bump) = Market::market_pda(program_id, market.market_id);
    if market_pda != *market_account.key {
        return Err(Tier2Error::AccountMismatch.into());
    }
    if market.status != STATUS_OPEN {
        return Err(Tier2Error::MarketNotOpen.into());
    }
    if *bettor.key == market.creator {
        return Err(Tier2Error::CreatorCannotBet.into());
    }
    let clock = Clock::get()?;
    let now = clock.unix_timestamp;
    if now >= market.close_ts {
        return Err(Tier2Error::MarketClosedForBetting.into());
    }
    // The chain clock is a stake weighted estimate and can sit
    // behind wall time, so a quote stamped slightly ahead of it
    // is still fresh. A quote far in the future is refused the
    // same as a stale one.
    if quote_ts > now + 60 || now - quote_ts > SELL_QUOTE_MAX_AGE_SECS {
        return Err(Tier2Error::QuoteStale.into());
    }
    let (vault_pda, _vault_bump) = Market::vault_pda(program_id, &market_pda);
    if vault_pda != *vault_account.key {
        return Err(Tier2Error::AccountMismatch.into());
    }
    let (position_pda, _position_bump) =
        Position::position_pda(program_id, &market_pda, bettor.key);
    if position_pda != *position_account.key {
        return Err(Tier2Error::AccountMismatch.into());
    }
    let mut position = load_position(position_account)?;
    if position.bettor != *bettor.key || position.market != market_pda {
        return Err(Tier2Error::AccountMismatch.into());
    }
    if position.claimed != 0 {
        return Err(Tier2Error::AlreadyClaimed.into());
    }
    if position.amount_on(side) < stake_amount {
        return Err(Tier2Error::InsufficientPosition.into());
    }
    let (bettor_mint, token_owner) = token_account_mint_owner(bettor_token_account)?;
    if token_owner != *bettor.key {
        return Err(Tier2Error::AccountMismatch.into());
    }
    let (vault_mint, _vault_owner) = token_account_mint_owner(vault_account)?;
    if vault_mint != bettor_mint {
        return Err(Tier2Error::WrongMint.into());
    }
    // The vault is the money pool. It can sit below stake
    // totals after an earlier premium sell or above them
    // after a discount sell, so there is no totals equality
    // check here: pricing and the payout cap below read the
    // actual balance.
    let vault_balance = token_account_amount(vault_account)?;

    let side_total = if side == SIDE_YES {
        market.yes_total
    } else {
        market.no_total
    };
    // Cap the payout by the seed buffer so the vault keeps
    // enough to refund every remaining non-house stake in
    // full on a void. Sell profit above stake comes from
    // the house seed, never from other bettors.
    // Tracked residual, adopted from the actual vault on a
    // legacy market. Effective pool is totals plus residual:
    // earlier sell surplus or shortfall prices into this
    // sell, donations after tracking do not.
    let residual_before = if market.sell_accounting_tracked() {
        market.sell_residual_base() as i128
    } else {
        vault_balance as i128 - market.pool_base() as i128
    };
    let effective_pool = market.pool_base() as i128 + residual_before;
    if effective_pool <= 0 || effective_pool > u64::MAX as i128 {
        return Err(Tier2Error::InvalidAmount.into());
    }
    let max_payout = sell_payout_cap(
        stake_amount,
        market.seed_base,
        residual_before
            .try_into()
            .map_err(|_| Tier2Error::ArithmeticOverflow)?,
    )
    .min(vault_balance);
    let payout = sell_payout(
        stake_amount,
        side,
        side_total,
        effective_pool as u64,
        market.pool_base(),
        max_payout,
        market.start_price_micro_usd,
        live_price_micro_usd,
        market.close_ts - now,
        sigma_bps,
        sell_fee_bps(&config),
    )
    .ok_or(Tier2Error::InvalidAmount)?;
    if payout < min_payout_base {
        return Err(Tier2Error::PayoutBelowMinimum.into());
    }

    let id_bytes = market.market_id.to_le_bytes();
    let bump_arr = [market_bump];
    let market_seeds: [&[u8]; 3] = [MARKET_SEED, &id_bytes, &bump_arr];
    transfer_tokens_signed(
        vault_account,
        bettor_token_account,
        market_account,
        token_program,
        payout,
        &market_seeds,
    )?;

    if side == SIDE_YES {
        position.yes_amount -= stake_amount;
        market.yes_total -= stake_amount;
    } else {
        position.no_amount -= stake_amount;
        market.no_total -= stake_amount;
    }
    // Record the tracked residual after this sell. Screens
    // use totals plus residual to show the real pool.
    let residual = residual_before + stake_amount as i128 - payout as i128;
    if residual < i64::MIN as i128 || residual > i64::MAX as i128 {
        return Err(Tier2Error::ArithmeticOverflow.into());
    }
    market.set_sell_residual_base(residual as i64);
    market.set_sell_accounting_tracked();
    save_position(position_account, &position)?;
    save_market(market_account, &market)?;
    msg!(
        "Tier 2 sell: market {} side {} stake {} payout {} base units",
        market.market_id,
        side,
        stake_amount,
        payout
    );
    Ok(())
}

fn void_market(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let signer = next_account_info(iter)?;
    let market_account = next_account_info(iter)?;
    let config_account = next_account_info(iter).ok();
    let vault_account = next_account_info(iter).ok();

    if !signer.is_signer {
        return Err(Tier2Error::Unauthorized.into());
    }
    let mut market = load_market(market_account)?;
    let (market_pda, _bump) = Market::market_pda(program_id, market.market_id);
    if market_pda != *market_account.key {
        return Err(Tier2Error::AccountMismatch.into());
    }
    if market.status != STATUS_OPEN {
        return Err(Tier2Error::MarketNotOpen.into());
    }
    let is_keeper = *signer.key == keeper_pubkey();
    if !is_keeper {
        // Permissionless path: config holds the grace window,
        // never a hardcoded number. Before close plus grace
        // a stranger is refused, keeper rules unchanged.
        let config_account = config_account.ok_or(Tier2Error::VoidTooEarly)?;
        let config = load_config(program_id, config_account)?;
        let clock = Clock::get()?;
        if !void_allowed(
            clock.unix_timestamp,
            market.close_ts,
            config.void_grace_secs,
            false,
        ) {
            return Err(Tier2Error::VoidTooEarly.into());
        }
    }
    // Record the actual vault as the void pool. Required,
    // so a void after sells can never promise refunds from
    // stake totals the vault no longer holds, or strand a
    // discount residual the totals do not show.
    let vault_account = vault_account.ok_or(Tier2Error::AccountMismatch)?;
    let (vault_pda, _vault_bump) = Market::vault_pda(program_id, &market_pda);
    if vault_pda != *vault_account.key {
        return Err(Tier2Error::AccountMismatch.into());
    }
    let vault_balance = token_account_amount(vault_account)?;
    let residual = vault_balance as i128 - market.pool_base() as i128;
    if residual < i64::MIN as i128 || residual > i64::MAX as i128 {
        return Err(Tier2Error::ArithmeticOverflow.into());
    }
    market.set_sell_residual_base(residual as i64);
    market.set_sell_accounting_tracked();
    market.distributable_base = vault_balance;
    market.set_void_pool_recorded();
    let clock = Clock::get()?;
    market.status = STATUS_VOID;
    market.resolved_ts = clock.unix_timestamp;
    save_market(market_account, &market)?;
    release_outstanding_seed(program_id, config_account, market.seed_base)?;
    msg!(
        "Tier 2 market {} voided, void pool {} base units, refunds open",
        market.market_id,
        vault_balance
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn instruction_discriminants_are_one_byte_in_order() {
        let cases: Vec<(Tier2Instruction, u8)> = vec![
            (Tier2Instruction::InitVault, 0),
            (Tier2Instruction::FundVault { amount: 1 }, 1),
            (
                Tier2Instruction::CreateMarket {
                    market_id: 1,
                    token_mint: Pubkey::default(),
                    coingecko_id: [0u8; 32],
                    start_price_micro_usd: 1,
                    start_price_ts: 1_728_000_000,
                },
                2,
            ),
            (
                Tier2Instruction::PlaceBet {
                    side: SIDE_YES,
                    amount: MIN_BET_BASE,
                },
                3,
            ),
            (
                Tier2Instruction::Resolve {
                    close_price_micro_usd: 1,
                    price_ts: 1_728_000_000,
                },
                4,
            ),
            (Tier2Instruction::Claim, 5),
            (Tier2Instruction::Void, 6),
            (
                Tier2Instruction::InitConfig {
                    creator_fee_lamports: 1,
                    seed_base: 1,
                    duration_secs: 86_400,
                },
                7,
            ),
            (
                Tier2Instruction::UpdateConfig {
                    creator_fee_lamports: 0,
                    seed_base: 0,
                    duration_secs: 0,
                },
                8,
            ),
            (
                Tier2Instruction::SetRecorderGrace {
                    recorder: Pubkey::default(),
                    void_grace_secs: 3_600,
                },
                9,
            ),
            (
                Tier2Instruction::CreateSeriesMarket {
                    market_id: 1,
                    token_mint: Pubkey::default(),
                    coingecko_id: [0u8; 32],
                    start_price_micro_usd: 1,
                    duration_index: 0,
                    start_price_ts: 1_728_000_000,
                },
                10,
            ),
            (
                Tier2Instruction::SetSeriesDurations {
                    durations: [111, 222, 333, 444],
                },
                11,
            ),
            (
                Tier2Instruction::SetSeedCap {
                    percent: 70,
                    outstanding_base: 1,
                },
                12,
            ),
            (
                Tier2Instruction::SellShares {
                    side: SIDE_NO,
                    stake_amount: 1_000_000,
                    live_price_micro_usd: 55_982,
                    quote_ts: 1_700_000_000,
                    min_payout_base: 1,
                },
                13,
            ),
            (
                Tier2Instruction::SetSellParams {
                    sell_fee_bps: 200,
                    sigma_bps: 300,
                },
                14,
            ),
        ];
        for (instruction, expected) in cases {
            let bytes = borsh::to_vec(&instruction).unwrap();
            assert_eq!(bytes[0], expected);
        }
    }

    #[test]
    fn create_market_carries_no_amounts() {
        // Discriminant 1 + market id 8 + token mint 32 +
        // coingecko id 32 + start price 8 + start price ts 8
        // = 89 bytes, the price time appended after the
        // original args. No seed and no creator fee field
        // exists for a caller to set: both amounts are read
        // from the config account.
        let instruction = Tier2Instruction::CreateMarket {
            market_id: 7,
            token_mint: Pubkey::default(),
            coingecko_id: [0u8; 32],
            start_price_micro_usd: 17_200,
            start_price_ts: 1_728_000_000,
        };
        let bytes = borsh::to_vec(&instruction).unwrap();
        assert_eq!(bytes.len(), 89);
        assert_eq!(
            i64::from_le_bytes(bytes[81..89].try_into().unwrap()),
            1_728_000_000
        );
    }

    #[test]
    fn resolve_appends_price_ts() {
        // Discriminant 1 + close price 8 + price ts 8 = 17
        // bytes, the price time appended after the original
        // close price arg.
        let instruction = Tier2Instruction::Resolve {
            close_price_micro_usd: 17_200,
            price_ts: 1_728_000_000,
        };
        let bytes = borsh::to_vec(&instruction).unwrap();
        assert_eq!(bytes.len(), 17);
        assert_eq!(bytes[0], 4);
        assert_eq!(
            u64::from_le_bytes(bytes[1..9].try_into().unwrap()),
            17_200
        );
        assert_eq!(
            i64::from_le_bytes(bytes[9..17].try_into().unwrap()),
            1_728_000_000
        );
    }

    #[test]
    fn series_instruction_sizes() {
        // Original CreateMarket layout plus the one byte
        // duration index plus the appended start price ts:
        // 90 bytes, duration index at 81 and the price time
        // after it. Still no seed and no creator fee field
        // for a caller to set.
        let instruction = Tier2Instruction::CreateSeriesMarket {
            market_id: 7,
            token_mint: Pubkey::default(),
            coingecko_id: [0u8; 32],
            start_price_micro_usd: 17_200,
            duration_index: 2,
            start_price_ts: 1_728_000_000,
        };
        let bytes = borsh::to_vec(&instruction).unwrap();
        assert_eq!(bytes.len(), 90);
        assert_eq!(bytes[81], 2);
        assert_eq!(
            i64::from_le_bytes(bytes[82..90].try_into().unwrap()),
            1_728_000_000
        );
        // Discriminant 1 + four i64 durations = 33 bytes.
        let instruction = Tier2Instruction::SetSeriesDurations {
            durations: [111, 222, 333, 444],
        };
        let bytes = borsh::to_vec(&instruction).unwrap();
        assert_eq!(bytes.len(), 33);
    }
}
