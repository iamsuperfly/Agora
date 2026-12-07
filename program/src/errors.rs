//! Error codes for the Solana prediction market program.
//!
//! 21 numbered errors, codes 0-20. The Arc Studio spec (Appendix A) listed
//! 21 numbered error codes; the names below are this implementation's
//! numbering, kept stable so clients can match on them. The spec document
//! itself was not retrievable from the Arc Studio project locally, so the
//! numbering is defined here and documented in SPEC.md, not claimed to
//! match an unseen document byte for byte.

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
    /// program no longer returns it. Settlement pinning used
    /// to reject a price published more than the pin after
    /// close; the pin is gone since the pull route, 6 Dec 2026,
    /// and validate_settlement_price now rejects a price that
    /// is not the first update after close with
    /// SettlementPriceNotFirst instead.
    SettlementWindowPassed = 7,
    /// Oracle price is stale relative to the clock, or from before the market close.
    OraclePriceTooOld = 8,
    /// Oracle confidence interval is more than 1% of the price.
    OracleConfidenceTooHigh = 9,
    /// Price update account is for a different feed than SOL/USD.
    OracleFeedMismatch = 10,
    /// Price update account is not owned by the Pyth receiver program.
    OracleOwnerMismatch = 11,
    /// Price update is not fully verified (Partial verification only).
    OracleNotFullyVerified = 12,
    /// Oracle price is zero or negative.
    OraclePriceNonPositive = 13,
    /// Oracle exponent is outside the supported range [-18, 0].
    OracleExponentOutOfRange = 14,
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
    /// cap was removed 4 Dec 2026: the only safety is the 100 USDC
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
    /// A Pyth price used for cash out is older than
    /// MAX_CASHOUT_PRICE_AGE_SECS (120 seconds). Cash out is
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
    /// Aggregate exposure cap, fix 3, 5 Dec 2026: a bet that
    /// would push the total capped payout owed on its side of
    /// its asset, summed across all four open markets of that
    /// asset, past AGGREGATE_MAX_LIABILITY_BASE (150 USDC) is
    /// refused. The four markets of one asset are one
    /// directional bet, so the cap is per asset, not per market.
    AggregateExposureCapExceeded = 34,
    /// Settlement pinning, first-crossing rule, 6 Dec 2026:
    /// a Resolve price whose prev_publish_time is at or after
    /// close is not the first update after close, so it cannot
    /// settle the market. Only the update with
    /// prev_publish_time below close and publish_time at or
    /// after close settles, see validate_settlement_price.
    /// This error was retained, unused, from 5 Dec to 6 Dec
    /// 2026, when the time-bound pin replaced the crossing
    /// rule; the pull route brought the crossing rule back,
    /// because the keeper now posts the exact first update
    /// after close instead of reading a stale push account.
    SettlementPriceNotFirst = 33,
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
