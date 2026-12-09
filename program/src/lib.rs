//! Solana prediction market program.
//!
//! Yes/no USDC prediction market on Solana devnet, settled on the
//! CoinGecko price at close, posted on chain by the keeper. No
//! human resolver, no on-chain oracle account.
//!
//! Program ID (devnet, generated for this project; the deploy keypair is
//! `hidden_files/program-keypair.json`, local only, never in the repo):
//! 8zZ8mgcMB2dQt4dJPBxRNEoFxk9pCByC4vvjaDhQM1A2
//!
//! Fourteen instructions: CreateMarket, PlaceBet, Resolve, CancelStale,
//! Claim, CashOut, FundPool, PlaceMultiBet, ClaimMulti, CashOutMulti,
//! WithdrawPool, CreateConfig, UpdateConfig, plus ResolvePyth, the
//! Pyth first-crossing settle path, 9 Dec 2026.
//! Full spec, account layouts, seeds and deploy steps: SPEC.md and README.md.

#![allow(unexpected_cfgs)]

pub mod errors;
pub mod instructions;
pub mod oracle;
pub mod pyth;
pub mod state;

use solana_program::{
    account_info::AccountInfo, entrypoint, entrypoint::ProgramResult, pubkey::Pubkey,
};

solana_program::declare_id!("8zZ8mgcMB2dQt4dJPBxRNEoFxk9pCByC4vvjaDhQM1A2");

entrypoint!(process_instruction);

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    instruction_data: &[u8],
) -> ProgramResult {
    instructions::process_instruction(program_id, accounts, instruction_data)
}
