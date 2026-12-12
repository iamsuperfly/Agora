//! Error codes for the Agora Tier 2 pool market program.
//!
//! Numbered errors, codes 0-33. The numbering is kept stable so
//! clients can match on the codes, same convention as the Tier 1
//! program.

use solana_program::program_error::ProgramError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum Tier2Error {
    /// Bet side is not Yes (1) or No (2).
    InvalidSide = 0,
    /// Signer is not the keeper and house wallet.
    NotKeeper = 1,
    /// Market is not open (already resolved or void).
    MarketNotOpen = 2,
    /// Market is open but past its close time, betting is over.
    MarketClosedForBetting = 3,
    /// Bet is under the 1 USDC minimum.
    BetTooSmall = 4,
    /// Bet is over the 50 USDC maximum.
    BetTooLarge = 5,
    /// The market creator cannot bet on their own market.
    CreatorCannotBet = 6,
    /// Position was already claimed.
    AlreadyClaimed = 7,
    /// Position has nothing to claim (no stake on the winning
    /// side, or an empty position).
    NothingToClaim = 8,
    /// Start price or close price is zero.
    InvalidPrice = 9,
    /// Seed is zero.
    InvalidSeed = 10,
    /// Resolve called before the market close time.
    ResolveTooEarly = 11,
    /// Token mint is not an accepted USDC mint, or a token
    /// account is not a USDC account.
    WrongMint = 12,
    /// An account is not the PDA or wallet the instruction
    /// expects (wrong market, vault, position, destination or
    /// fee account).
    AccountMismatch = 13,
    /// Claim called while the market is still open.
    MarketNotSettled = 14,
    /// Checked arithmetic overflowed.
    ArithmeticOverflow = 15,
    /// A required signer did not sign, or the signer is not the
    /// account owner the instruction expects.
    Unauthorized = 16,
    /// Amount is zero where a positive amount is required.
    InvalidAmount = 17,
    /// Account already exists (seed vault initialised twice, or
    /// a market id reused).
    AlreadyInitialized = 18,
    /// Config account does not exist yet: InitConfig must run
    /// before CreateMarket or UpdateConfig.
    ConfigNotInitialized = 19,
    /// Signer is not the config admin.
    NotAdmin = 20,
    /// A non-keeper tried to void before close plus the grace
    /// window held in config.
    VoidTooEarly = 21,
    /// No recorder is set in config, so no market can be
    /// created until the admin sets one.
    RecorderNotSet = 22,
    /// CreateMarket recorder account is missing, did not sign,
    /// or is not the recorder held in config.
    NotRecorder = 23,
    /// CreateSeriesMarket duration index is outside the four
    /// series durations held in config.
    InvalidDurationIndex = 24,
    /// Series durations are not configured yet (the selected
    /// duration is zero or negative), or a SetSeriesDurations
    /// value is not four positive, strictly increasing
    /// durations.
    InvalidSeriesDurations = 25,
    /// A new market seed would push total outstanding house
    /// seed past the cap percent of seed capital in config.
    SeedCapExceeded = 26,
    /// Seed cap percent is zero (not configured, creation
    /// fails closed) or over 100.
    InvalidSeedCap = 27,
    /// Sell shares sigma is zero in config, selling fails
    /// closed until the admin sets the sell parameters.
    SellNotConfigured = 28,
    /// Sell quote is older than the freshness window, or from
    /// the future, so the attested live price cannot be used.
    QuoteStale = 29,
    /// Sell payout computed on chain is below the minimum
    /// payout the seller accepted in the quote.
    PayoutBelowMinimum = 30,
    /// Sell stake is more than the position holds on that
    /// side.
    InsufficientPosition = 31,
    /// Start price time is outside the window around the
    /// creation chain clock: more than 300 seconds old or
    /// more than 60 seconds ahead.
    InvalidStartPriceTs = 32,
    /// Close price time is before close, more than 300
    /// seconds after close, or more than 60 seconds ahead
    /// of the chain clock.
    InvalidClosePriceTs = 33,
}

impl From<Tier2Error> for ProgramError {
    fn from(e: Tier2Error) -> Self {
        ProgramError::Custom(e as u32)
    }
}

impl std::fmt::Display for Tier2Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:?} ({})", self, *self as u32)
    }
}

impl std::error::Error for Tier2Error {}
