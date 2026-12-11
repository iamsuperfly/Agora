//! Error codes for the Solana prediction market program.
//!
//! Numbered errors, codes 0-36. The names below are this
//! implementation's numbering, kept stable so clients can match
//! on them, and documented in SPEC.md.

use solana_program::program_error::ProgramError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum PredictionMarketError {
    /// Bet side is not Yes (1) or No (2).
    InvalidSide = 0,
    /// Bet amount is zero.
    InvalidAmount = 1,
    /// Market is not open for betting (already resolved, cancelled, or past close).
    MarketNotOpen = 2,
    /// Market is already resolved (resolve called twice, or cancel after resolve).
    AlreadyResolved = 3,
    /// Claim called before the market resolved or was cancelled.
    NotResolved = 4,
    /// Position was already claimed.
    AlreadyClaimed = 5,
    /// Resolve or cancel called too early.
    TooEarlyToResolve = 6,
    /// Resolve called after the 10-minute settlement window (close + 600s).
    /// Retained for compatibility with older clients, the
    /// program no longer returns it.
    SettlementWindowPassed = 7,
    /// Posted price is stale relative to the clock, or from before the market close.
    PostedPriceTooOld = 8,
    /// Posted price failed validation for a reason other than the named ones.
    PostedPriceInvalid = 9,
    /// Posted price is for a different asset than the market being priced.
    PostedPriceSourceMismatch = 10,
    /// The signer posting a price is not the keeper in the config account.
    PostedPriceKeeperMismatch = 11,
    /// Posted price is not fresh enough for the instruction using it.
    PostedPriceNotFresh = 12,
    /// Posted price is zero or negative.
    PostedPriceNonPositive = 13,
    /// Posted price timestamp is outside the supported range.
    PostedPriceTimestampOutOfRange = 14,
    /// Signer is not allowed to do this (wrong creator, wrong bettor, wrong side).
    Unauthorized = 15,
    /// Threshold is zero.
    InvalidThreshold = 16,
    /// Close time is not in the future.
    InvalidCloseTime = 17,
    /// Question is empty or longer than 160 bytes.
    QuestionTooLong = 18,
    /// Checked arithmetic overflowed.
    ArithmeticOverflow = 19,
    /// Token mint is not the devnet USDC mint.
    InvalidMint = 20,
    /// Retained for compatibility with older clients, the program
    /// no longer returns it. The 20 USDC per market net liability
    /// cap was removed 4 Dec 2026: the only safety is the 1000 USDC
    /// payout cap per bet and per slip.
    HouseLiabilityExceeded = 21,
    /// The payout pool cannot cover a payout.
    PoolInsufficient = 22,
    /// Market mode is not house (1). Every market is house odds.
    InvalidMode = 23,
    /// Bet amount is over the max bet for this market and time left.
    MaxBetExceeded = 24,
    /// A multi bet needs 2 to 6 legs.
    InvalidLegCount = 25,
    /// The same market appears twice in one multi bet slip.
    DuplicateMarket = 26,
    /// A multi bet cannot be claimed yet, a leg is still running.
    MultiNotClaimable = 27,
    /// A multi bet is already settled, claimed, cashed out or refunded.
    MultiAlreadySettled = 28,
    /// A multi bet stake is under 1 USDC or over 50 USDC.
    MultiStakeExceeded = 29,
    /// A CoinGecko price used for cash out is older than
    /// MAX_CASHOUT_PRICE_AGE_SECS (300 seconds). Cash out is
    /// paused, not priced on a stale figure.
    CashoutPriceStale = 30,
    /// Cash out v3, 5 Dec 2026: a multi slip whose uncapped
    /// combined odds are over 100x has no legal stake, the
    /// useful max stake 100 divided by combined falls below
    /// the 1 USDC minimum. The frontend gate used preview odds
    /// from when legs were added, the program locks live odds
    /// at placement, they diverged, and a 2961x slip placed
    /// on 5 Dec 2026 after the cap fix was live. This check
    /// is on the locked odds, so it cannot be bypassed.
    MultiCombinedOddsTooHigh = 31,
    /// Realised vol sigma at market creation is outside the
    /// clamp range, 50 to 200 basis points per hour, and is
    /// not 0 (unset, fallback). Realised vol fix 1, 5 Dec 2026.
    InvalidSigma = 32,
    /// Aggregate exposure cap, fix 3, 5 Dec 2026, raised to
    /// 1500 USDC on 8 Dec 2026: a bet that would push the total
    /// capped payout owed on its side of its asset, summed
    /// across all four open markets of that asset, past the
    /// aggregate cap in the config account (1500 USDC default)
    /// is refused. The four markets of one asset are one
    /// directional bet, so the cap is per asset, not per market.
    AggregateExposureCapExceeded = 34,
    /// Settlement pinning: a Resolve price whose price_ts is more
    /// than 300 seconds after close is not the close price, so it
    /// cannot settle the market. Only the CoinGecko price at close
    /// settles, see validate_settlement_price.
    SettlementPriceNotFirst = 33,
    /// The signer is not the keeper in the config account.
    BadKeeper = 35,
    /// The config account is missing, not initialised, or not the
    /// PDA derived from the config seed.
    BadConfig = 36,
    /// CreateMarket, 8 Dec 2026: the caller-supplied source id is
    /// not a non-empty, printable ASCII id, zero padded, with no
    /// non-zero byte after the first zero. Ready to deploy, NOT
    /// live yet: bundle with the next program redeploy, do not
    /// redeploy alone for this. Previously PostedPriceInvalid (9).
    InvalidSourceId = 37,
    /// ResolvePyth, 9 Dec 2026: the price update account is not
    /// a PriceUpdateV2 account, is too short, or its feed id
    /// does not match the feed id derived from the market's
    /// stored source id.
    OracleFeedMismatch = 38,
    /// ResolvePyth: the price update is only partially verified,
    /// settlement needs a fully verified update.
    OracleNotFullyVerified = 39,
    /// ResolvePyth: the price in the update is zero or negative.
    OraclePriceNonPositive = 40,
    /// ResolvePyth: the price exponent is outside [-18, 0].
    OracleExponentOutOfRange = 41,
    /// ResolvePyth: the price confidence is over 1 percent of
    /// the price.
    OracleConfidenceTooHigh = 42,
    /// ResolvePyth: the price update account is not owned by
    /// the Pyth Solana Receiver program.
    OracleOwnerMismatch = 43,
    /// ResolvePyth: the price update is too old versus the
    /// clock, or its publish time is before the market close.
    OraclePriceTooOld = 44,
    /// ResolvePyth: the market's stored source id has no Pyth
    /// feed the Agora trial key can read, so the market cannot
    /// resolve through Pyth. It settles through CoinGecko.
    OracleFeedNotAvailable = 45,
    /// Global book cap: total promised payout would pass the
    /// config percent of the pool balance, or percent not set.
    BookCapExceeded = 46,
}

impl From<PredictionMarketError> for ProgramError {
    fn from(e: PredictionMarketError) -> Self {
        ProgramError::Custom(e as u32)
    }
}

impl std::fmt::Display for PredictionMarketError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:?} ({})", self, *self as u32)
    }
}

impl std::error::Error for PredictionMarketError {}
