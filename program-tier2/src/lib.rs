//! Agora Tier 2 pool market program.
//!
//! User-created winner-takes-all markets on Solana devnet. A
//! creator pastes a token contract address in the app, signs, and
//! pays a fixed SOL creator fee to the house. The house seeds the
//! pool half Yes, half No from a pre-funded seed vault, bettors
//! add USDC to either side, and at close the keeper settles on
//! the CoinGecko price: above the start price Yes wins, otherwise
//! No wins. Winners split the pool after a 2 percent fee (1.5
//! percent to the house, 0.5 percent to the creator). A rugged
//! token or dead price feed voids the market and everyone is
//! refunded in full.
//!
//! This is a separate program from Tier 1 on purpose: Tier 1 is
//! live and settling, and Tier 2 changes must never put it at
//! risk. The house wallet connects the two.
//!
//! Program ID (devnet, generated for this project; the deploy
//! keypair is `hidden_files/tier2-program-keypair.json`, local
//! only, never in the repo):
//! AupCJcRQi26yVHebP2HnMxWxoyRMrvhuhUedRW4md3nL
//!
//! Fifteen instructions: InitVault, FundVault, CreateMarket,
//! PlaceBet, Resolve, Claim, Void, InitConfig, UpdateConfig,
//! SetRecorderGrace, CreateSeriesMarket, SetSeriesDurations,
//! SetSeedCap, SellShares, SetSellParams. SellShares lets a
//! bettor sell part or all of a position back to the pool
//! before close at a live value priced on chain from the
//! recorder-attested live price, the time left and the sigma
//! and sell fee held in config.
//! The creator fee, house seed amount, market duration,
//! recorder pubkey, permissionless void grace window and the
//! four series durations live in the config account, set by
//! the admin, so they are enforced by the program without
//! being hardcoded. A series opens one market per duration,
//! each with the full house seed, and the creator fee is
//! charged on the first leg only. Every leg closes on the
//! next UTC epoch boundary for its nominal duration, rolled
//! one duration when under 300 seconds would remain, and the
//! legacy single market follows the same aligned rule. The
//! start price time is attested by the recorder co-signature
//! at creation and the close price time is checked against
//! the close window at resolve, both stored in the market
//! reserved bytes. Creation requires the
//! recorder co-signature, given by the API only after the
//! token checks pass, and anyone can void an unresolved
//! market after close plus the grace window, so
//! bettor funds can never lock in an unsettled market. Account order for each is
//! documented on the instruction enum in instructions.rs, and
//! account layouts with byte offsets are in state.rs.

#![allow(unexpected_cfgs)]

pub mod errors;
pub mod instructions;
pub mod state;

use solana_program::{
    account_info::AccountInfo, entrypoint, entrypoint::ProgramResult, pubkey::Pubkey,
};

solana_program::declare_id!("AupCJcRQi26yVHebP2HnMxWxoyRMrvhuhUedRW4md3nL");

entrypoint!(process_instruction);

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    instruction_data: &[u8],
) -> ProgramResult {
    instructions::process_instruction(program_id, accounts, instruction_data)
}
