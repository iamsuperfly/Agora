# Agora baseline spec

Copied from the Gerda spec in the clean rebuild, then updated for the posted CoinGecko close price: no on-chain oracle account any more, the keeper posts CoinGecko prices on chain and the program reads them from posted price accounts. Limits in this spec are the Agora limits: a 1000 USDC payout cap per slip, a 20 USDC single max stake, and a 12 leg multi.

# Agora, spec

Yes/no USDC prediction market on **Solana devnet only**. No real funds.
Resolution is automatic from the CoinGecko price at close, posted
on chain by the keeper. No human resolver, nobody reports the
result by hand, and no on-chain oracle account.

## Where this spec came from

Agora was built in code here, not in Arc Studio. This document
reconstructs the spec from the constants and rules in the task brief, and
every constant below was verified against official docs or live on devnet
on 4 Dec 2026. Anything not verified is marked as such.

## Constants, verified

| Item | Value | Verified how |
|---|---|---|
| Network | Solana devnet only | Task brief |
| Devnet USDC mint | `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` (6 decimals) | Read live on devnet: mint exists, owner is the SPL Token program, decimals 6. Circle docs agree. |
| Mainnet USDC mint | `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` | Listed only as a guard: the program refuses any mint that is not the devnet mint. |
| Keeper wallet (posts prices, creates config) | `H9WXQz3gKVg2SPWRvyHYtwogVSRRh3tVvFkvLDey78J9` | Agora wallet, keypair local only, never in the repo. |
| Config account | PDA seeds `["config"]`, 121 bytes | Holds the limits: max payout 1000 USDC, max single stake 20 USDC, max multi legs 12, max multi stake 50 USDC, aggregate max liability 1500 USDC. Created once by the keeper, updated with UpdateConfig. Every bet, cash out and multi path reads these limits from the config account, not from constants in the program code. |
| Posted price account | PDA seeds `["price", source_id]`, 64 bytes | One per asset, written only by the keeper with PostPrice. Fields: discriminator, source id (32 bytes), price in micro USD, price timestamp, posted at. |
| Price source | CoinGecko | Live prices from the CoinGecko API, close price from the market chart range. The CoinGecko key is server side only, env var COINGECKO_API_KEY, never in the browser or the repo. |

## Market

- First market: **"Will SOL close above $70 by Friday?"**
- Threshold: 70 USD, in micro USD `70_000_000`. **Above means strictly
  greater**: price > $70.00 wins Yes, price <= $70.00 wins No.
- Collateral: devnet USDC only. Bets move USDC from the bettor's token
  account into the market vault (a token account owned by the market PDA).
- One position per bettor per market, one side only. A bettor cannot bet
  both Yes and No in the same market.

## Rules

  - **Settlement: CoinGecko price at close, posted by the keeper.** Resolve is only allowed after close, and only with the CoinGecko price whose price_ts is at close and no more than 300 seconds after it. The keeper fetches that close price from the CoinGecko market chart range, posts it on chain with PostPrice, then sends Resolve, and the first Resolve sent wins, a later Resolve fails AlreadyResolved. That is what pins the settlement to the price at close: only the close price can pass, a later price fails SettlementPriceNotFirst, so no one can pick a favourable price. Only the keeper can post a price, the program checks the keeper signature, the market source id, and the freshness window. If the close price cannot be fetched, the market stays open until the grace period ends.
- **Grace period: 7 days.** After `close + 7 days`, if the market is still
  unresolved, anyone may cancel it. Every bettor can then claim a full
  refund of their stake.
  - **Keeper signature:** only the keeper wallet can post a price or
  create the config. The program checks the signer against the
  keeper public key and the config account.
- **Freshness:** the price must also be no older than 600 seconds versus
  the on-chain clock, and not from the future. A cash out price must
  be no older than 300 seconds.
- **Upgradeable:** the program is deployed upgradeable; the upgrade
  authority stays with the deployer wallet (standard `solana program
  deploy` behaviour).

## Instructions (14)

| # | Name | Who | What it does |
|---|---|---|---|
| 0 | CreateMarket | creator (signer) | Creates the market PDA and its USDC vault. Args: id (u64), question (max 160 bytes), threshold in micro USD, close unix time, mode, sigma in bps, source id (32 bytes, the CoinGecko id of the asset, zero padded). All zeros means legacy: the source id is derived from the market id. Close must be in the future, threshold > 0. |
| 1 | PlaceBet | bettor (signer) | Bets devnet USDC on Yes (1) or No (2). Creates the position PDA on first bet. Fails after close or if the market is not open. Odds are priced from the aggregate book of the asset, and the bet is refused when it would push the aggregate past 1500 USDC on its side (fix 3, raised 8 Dec 2026). |
| 2 | Resolve | keeper (signer) | Reads the keeper posted price account for the market asset, checks the source id, that the price_ts is at close and no more than 300 seconds after it, and freshness, sets the winning side from price vs threshold. |
| 3 | CancelStale | anyone (signer) | After the 7-day grace period, cancels an unresolved market. Bettors claim refunds. |
| 4 | Claim | bettor (signer) | Resolved: winners are paid stake times locked odds from the HousePool, capped at the max payout in the config account (1000 USDC default); losers get 0. If nobody bet on the winning side, the house pays nobody and keeps every stake. Cancelled: full stake refund from the HousePool. Marks the position claimed first, then pays. |
| 5 | CashOut | bettor (signer) | House mode only. Sells a position back to the house before close, at the current odds, minus a 5 percent cut. Takes the config account after the price account, so the payout cap is read from the config. Current odds are priced from the aggregate book of the asset with the bettor's own capped payout excluded. Marks the position claimed, pays from the HousePool. |
| 6 | FundPool | funder (signer) | Creates the HousePool token account, owned by the house PDA. |
| 7 | PlaceMultiBet | bettor (signer) | Places a multi bet (accumulator). Args: slip id (u64), stake, legs as a list of (market, side). One slip, one stake, combined odds multiply, max payout 1000 USDC, max 12 legs. Each leg is priced from the aggregate book of its asset, and the slip is refused when it would push any leg asset past 1500 USDC owed on one side (fix 3, raised 8 Dec 2026). |
| 8 | ClaimMulti | bettor (signer) | Claims a multi bet. Pays the capped payout from the pool only if every leg won. A lost leg marks the slip lost and pays nothing. All legs void refunds the stake. |
| 9 | CashOutMulti | bettor (signer) | Cashes out a multi bet early, while every leg market is still open. The house buys the whole slip back at the current combined odds, minus a 5 percent cut. Each open leg is priced from the aggregate book of its asset with the slip's own capped payout excluded. |
| 10 | WithdrawPool | upgrade authority (signer) | Emergency evacuation only. Withdraws USDC from the HousePool to a destination token account. Args: amount (u64), 0 means the whole pool balance. Only the program upgrade authority can call it, verified against the ProgramData account. Never a payout path, never touches market totals. |
| 11 | CreateConfig | keeper (signer) | Creates the config account holding the limits, once. No args. |
| 12 | UpdateConfig | config admin (signer) | Updates the limits in the config account. A value of 0 keeps the current value. Args: max payout, max single stake, max multi legs, max multi stake, aggregate max liability. |
| 13 | PostPrice | keeper (signer) | Posts a CoinGecko price on chain. Args: price in micro USD, unix time the price is for, source id (32 bytes). |

### Account order

- CreateMarket: creator (signer, writable), market PDA (writable), vault
  token account PDA (writable), USDC mint, token program, system program,
  rent sysvar.
  - PlaceBet: bettor (signer, writable), market (writable), position PDA
  (writable), bettor token account (writable), vault (writable), token
  program, system program, rent sysvar, keeper posted price account
  (readonly), HousePool (writable), config account (readonly), then
  the three sibling market accounts (readonly) for the aggregate
  book, fix 3, in sibling id order. A market with no series siblings
  takes none.
- Resolve: resolver (signer, the keeper), market (writable), keeper
  posted price account (readonly).
- CancelStale: caller (signer), market (writable).
- Claim: bettor (signer, writable), market (writable), position (writable),
  vault (writable), bettor token account (writable), token program,
  HousePool (writable), config account (readonly, trailing).
  - CashOut: bettor (signer, writable), market (writable), position
  (writable), HousePool (writable), bettor token account (writable),
  token program, keeper posted price account (readonly), config
  account (readonly), then the three sibling market accounts
  (readonly) for the aggregate book, fix 3, in sibling id order.
- PlaceMultiBet: bettor (signer, writable), multi PDA (writable), bettor
  token account (writable), HousePool (writable), token program, system
  program, rent sysvar, config account (readonly), then one keeper
  posted price account per leg (readonly), in leg order, then one
  market account per leg (writable), in leg order, then the sibling
  market accounts (readonly) for the aggregate book, fix 3, in the
  order multi_expected_siblings returns them.
- ClaimMulti: bettor (signer, writable), multi PDA (writable), HousePool
  (writable), bettor token account (writable), token program, then one
  market account per leg (writable), in leg order.
  - CashOutMulti: bettor (signer, writable), multi PDA (writable), HousePool
  (writable), bettor token account (writable), token program, then one
  keeper posted price account per leg (readonly), in leg order, then
  one market account per leg (writable), in leg order, then the
  sibling market accounts (readonly) for the aggregate book, fix 3,
  in the order multi_expected_siblings returns them.
- CreateConfig: keeper (signer, writable), config PDA (writable), system program, rent sysvar.
- UpdateConfig: admin (signer), config PDA (writable).
- PostPrice: keeper (signer, writable), config account (readonly), posted price PDA (writable), system program, rent sysvar.
- WithdrawPool: authority (signer, writable), HousePool (writable),
  destination token account (writable), token program, ProgramData account
  (readonly). Args: amount (u64), 0 means the whole pool balance.

## Seeds (PDAs)

  - Market: `["market", creator_pubkey, market_id_le_u64]`
- Vault (token account): `["vault", market_pubkey]`, owner is the market PDA.
- Position: `["position", market_pubkey, bettor_pubkey]`
- Config: `["config"]`
- Posted price: `["price", source_id]`

## Account layouts

### Market, 343 bytes (Borsh, fixed size, no padding)

| Field | Type | Bytes | Offset |
|---|---|---|---|
| discriminator | [u8; 8] | 8 | 0 |
| creator | Pubkey | 32 | 8 |
| question | [u8; 160] | 160 | 40 |
| threshold_micro_usd | u64 | 8 | 200 |
| source_id | [u8; 32] | 32 | 208 |
| close_ts | i64 | 8 | 240 |
| settle_deadline | i64 | 8 | 248 |
| grace_deadline | i64 | 8 | 256 |
| total_yes | u64 | 8 | 264 |
| total_no | u64 | 8 | 272 |
| total_claimed | u64 | 8 | 280 |
| status | u8 | 1 | 288 |
| winning_side | u8 | 1 | 289 |
| resolved_price_micro | i64 | 8 | 290 |
| resolved_at | i64 | 8 | 298 |
| market_bump | u8 | 1 | 306 |
| vault_bump | u8 | 1 | 307 |
| reserved | [u8; 35] | 35 | 308 |

Total: 343. The market id is stored in `reserved[0..8]` so the program
can re-derive the market PDA seeds when it signs for the vault on claim.
Status: 0 Open, 1 Resolved, 2 Cancelled. Side: 0 none, 1 Yes, 2 No.

### Position, 90 bytes (Borsh)

| Field | Type | Bytes | Offset |
|---|---|---|---|
| discriminator | [u8; 8] | 8 | 0 |
| market | Pubkey | 32 | 8 |
| bettor | Pubkey | 32 | 40 |
| side | u8 | 1 | 72 |
| claimed | u8 | 1 | 73 |
| amount_yes | u64 | 8 | 74 |
| amount_no | u64 | 8 | 82 |

Total: 90. Only one of amount_yes / amount_no is non-zero.

### MultiBet, 518 bytes (Borsh)

One record per multi bet slip, not one position per market.

| Field | Type | Bytes | Offset |
|---|---|---|---|
| discriminator | [u8; 8] | 8 | 0 |
| owner | Pubkey | 32 | 8 |
| stake | u64 | 8 | 40 |
| combined_odds_milli | u32 | 4 | 48 |
| capped_payout | u64 | 8 | 52 |
| leg_count | u8 | 1 | 60 |
| status | u8 | 1 | 61 |
| legs | [MultiLeg; 12] | 456 | 62 |

Total: 518. Each leg is 38 bytes: market Pubkey 32, side 1,
locked_odds_milli 4, result 1. Status: 0 Open, 1 Lost,
2 Claimed, 3 CashedOut, 4 Refunded. Leg result: 0 pending,
1 won, 2 lost, 3 void. Seeds: `["multi", bettor_pubkey, slip_id_le_u64]`.

## Payout math

House mode, single bet: payout = min(stake x locked odds, 1000 USDC).
The 1000 USDC payout cap is the only safety, decided 4 Dec 2026 at
Superfly's say so and raised for Agora, no matter the stake and the
odds, like Sporty. 1 USDC at 50x pays 50, 20 USDC at 50x would pay
1000 so it pays 1000 capped, 20 USDC at 60x would pay 1200 so it
pays 1000 capped. The cap lives in the config account, so it can
change without a redeploy. The UI shows "Payout capped at 1000
USDC" with the raw payout when the cap binds, before the bettor
confirms. Cash out is capped at the capped full payout too. There
is no per market net liability cap and no per market total stakes
cap any more, removed the same day. The pool must still cover the
capped payout, that is the only other check.

Aggregate exposure cap, fix 3, 5 Dec 2026: total capped payout
owed on one side of one asset, summed across all four open markets
of that asset (30m, 1h, 4h, 1d), at most 1500 USDC. The four markets
of one asset are one directional bet, so the cap is per asset, not
per market. The inventory skew also reads the aggregate book, same
formula, same weight 0.35, same scale 50 USDC, so a pile on across
durations shortens the odds on every duration of that asset. When
the cap binds the bet is refused, error
AggregateExposureCapExceeded (34), and the page shows the house
limit message before the bettor sends anything. The market stays
open for bets on the other side. Exactly at the cap is allowed.
PlaceBet, CashOut, PlaceMultiBet and CashOutMulti take the sibling
market accounts as trailing accounts, derived from the market
creator and the sibling ids, id = base + floor(now / duration), so
a loaded sibling cannot be omitted. No market size change, no new
instruction, no keeper or Supabase change. 1500 USDC is about 25
percent of the payout pool, 6006 USDC at 8 Dec 2026, so the worst
case across all three assets is 4500 USDC. The old 150 USDC cap
was about 11 percent of the 1357.84 USDC Gerda pool at 22:05 WAT
5 Dec 2026. The frontend also makes a side unpickable once it
is 95 percent full, so a bettor rarely reaches the on chain refusal.

House odds: winner's payout = `stake * locked_odds`, capped at
1000 USDC, paid from the HousePool. Losers claim 0 (their position is
still marked claimed so it cannot be replayed). If nobody bet on the
winning side, the house pays nobody and keeps every stake, that is
house profit, not a stuck pot.

## Multi bets

One slip, several picks, one stake, combined odds multiply, max
payout 1000 USDC per slip. House mode only, all legs must be on
open house markets.

- Legs: minimum 2, maximum 12 per slip. One pick per market, the
  same market twice is rejected, even on opposite sides.
- Stake: minimum 1 USDC, maximum 50 USDC per slip.
  - Combined odds: product of the leg odds, locked on chain at
  placement from the keeper posted CoinGecko price, each leg market's own
  threshold, time left and the aggregate liability skew for its
  asset, exactly like a single house bet. 1.19 x 1.44 x 2.81 = 4.82x, 5 USDC pays 24.08 USDC.
  - Payout cap: payout = min(stake x combined odds, 1000 USDC).
  The cap is per slip, it is not the pool target: the payout pool
  has no target. When the cap binds, the effective odds fall with
  it, and the slip shows this before the bettor confirms.
- House checks, for the pool only: the capped payout must fit in the
  pool after the stake lands in it. There is no per market net
  liability cap and no per market total stakes cap, removed 4 Dec
  2026 at Superfly's say so. The only safety is the 100 USDC payout
  cap per bet and per slip, no matter the stake and the odds, like
  Sporty. A failed check refuses the slip before any funds move. The
  aggregate exposure cap, fix 3, 5 Dec 2026, also applies: the slip
  is refused when it would push any leg asset past 1500 USDC owed on
  one side, the slip adds its capped payout to every leg market it
  touches, so the aggregate grows by the capped payout times the
  number of legs on that asset and side. The stake goes to the HousePool once, not once
  per leg. Each leg market carries the stake in its totals, and
  the capped payout in its winning side liability, for the inventory skew.
- Settlement: resolve only happens when the last leg closes. A
  slip is claimable only when every leg has won. One loss ends
  the slip, the stake stays in the pool, and the slip's risk is
  released from every leg market. A leg on a cancelled market is
  void and removed from the maths, the payout is worked out on
  the legs that are left, and if only one leg is left the slip
  pays as a single bet on that leg. All legs void refunds the
  full stake.
- Cash out: the house buys the whole slip back before any leg
  closes, at the current combined odds, with a 5 percent cut.
  cashout = stake x locked combined odds / current combined odds
  x 0.95, capped at the capped payout, floor 0. The slip is
  marked cashed out and its risk is released from every leg market.
- Share codes: a multi bet can be shared with one code, same as
  a single bet, link /bet/<code>. Copy this slip fills the whole
  slip. No referral recording from a share code copy, and no
  incentive: no payout, no 0.5 percent, that idea is on hold.
  If an incentive ever comes back, it will only ever be on the
  shared bet code, never on the sign-up referral code.

## Error codes (37, codes 0-36)

| Code | Name | Meaning |
|---|---|---|
| 0 | InvalidSide | Side is not Yes (1) or No (2), or bettor tries the other side on an existing position. |
| 1 | InvalidAmount | Bet amount is zero. |
| 2 | MarketNotOpen | Betting on a market that is resolved, cancelled, or past close; resolving a cancelled market. |
| 3 | AlreadyResolved | Resolving or cancelling a market that is already resolved. |
| 4 | NotResolved | Claiming before the market resolved or was cancelled. |
| 5 | AlreadyClaimed | Position was already claimed. |
| 6 | TooEarlyToResolve | Resolve before close, or cancel before the grace deadline. |
| 7 | SettlementWindowPassed | Resolve with a price published after close + 600s. |
| 8 | PostedPriceTooOld | Posted price is stale vs the clock, from before close, or from the future. |
| 9 | PostedPriceInvalid | Posted price failed validation for a reason other than the named ones. |
| 10 | PostedPriceSourceMismatch | Posted price is for a different asset than the market being priced. |
| 11 | PostedPriceKeeperMismatch | The signer posting a price is not the keeper in the config account. |
| 12 | PostedPriceNotFresh | Posted price is not fresh enough for the instruction using it. |
| 13 | PostedPriceNonPositive | Posted price is zero or negative. |
| 14 | PostedPriceTimestampOutOfRange | Posted price timestamp is outside the supported range. |
| 15 | Unauthorized | Wrong signer, wrong PDA, wrong bettor, or market already exists. |
| 16 | InvalidThreshold | Threshold is zero. |
| 17 | InvalidCloseTime | Close time is not in the future. |
| 18 | QuestionTooLong | Question is empty or longer than 160 bytes. |
| 19 | ArithmeticOverflow | Checked arithmetic overflowed. |
| 20 | InvalidMint | Token mint is not the devnet USDC mint. |
| 21 | HouseLiabilityExceeded | Retained for compatibility, no longer returned. The 20 USDC per market net liability cap was removed 4 Dec 2026. |
| 22 | PoolInsufficient | The payout pool cannot cover a payout. |
| 23 | InvalidMode | Market mode is not house (1). Every market is house odds. |
| 24 | MaxBetExceeded | Bet amount is over the max bet for this market and time left. |
| 25 | InvalidLegCount | A multi bet needs 2 to 12 legs. |
| 26 | DuplicateMarket | The same market appears twice in one multi bet slip. |
| 27 | MultiNotClaimable | A multi bet cannot be claimed yet, a leg is still running. |
| 28 | MultiAlreadySettled | A multi bet is already settled, claimed, cashed out or refunded. |
| 29 | MultiStakeExceeded | A multi bet stake is under 1 USDC or over 50 USDC. |
| 30 | CashoutPriceStale | A CoinGecko price used for cash out is older than 300 seconds. |
| 31 | MultiCombinedOddsTooHigh | A multi slip whose locked combined odds are over 1000x has no legal stake. |
| 32 | InvalidSigma | Realised vol sigma at market creation is outside 50 to 200 basis points per hour and is not 0. |
| 33 | SettlementPriceNotFirst | A Resolve price whose price_ts is more than 300 seconds after close, meaning it is not the CoinGecko price at close, is rejected with this error. |
| 34 | AggregateExposureCapExceeded | A bet or multi slip would push the aggregate liability owed on one side of one asset, summed across all four open markets of that asset, past 1500 USDC. Fix 3, 5 Dec 2026, raised 8 Dec 2026. |
| 35 | BadKeeper | The signer is not the keeper in the config account. |
| 36 | BadConfig | The config account is missing, not initialised, or not the PDA derived from the config seed. |

## Posted price account layout (64 bytes, Borsh)

| Field | Type | Bytes | Offset |
|---|---|---|---|
| discriminator | [u8; 8] | 8 | 0 |
| source_id | [u8; 32] | 32 | 8 |
| price_micro_usd | i64 | 8 | 40 |
| price_ts | i64 | 8 | 48 |
| posted_at | i64 | 8 | 56 |

Total: 64. One account per asset, seeds `["price", source_id]`,
written only by the keeper with PostPrice. The program checks the
discriminator, the source id against the market, the price is
positive, the price_ts is fresh against the clock, and for
settlement that price_ts is at close and no more than 300 seconds
after it.

## Config account layout (121 bytes, Borsh)

| Field | Type | Bytes | Offset |
|---|---|---|---|
| discriminator | [u8; 8] | 8 | 0 |
| admin | Pubkey | 32 | 8 |
| keeper | Pubkey | 32 | 40 |
| max_payout_base | u64 | 8 | 72 |
| max_single_stake_base | u64 | 8 | 80 |
| max_multi_legs | u8 | 1 | 88 |
| max_multi_stake_base | u64 | 8 | 89 |
| aggregate_max_liability_base | u64 | 8 | 97 |
| reserved | [u8; 16] | 16 | 105 |

Total: 121. Seeds `["config"]`, created once by the keeper with
CreateConfig, updated with UpdateConfig. Defaults: max payout
1000 USDC, max single stake 20 USDC, max multi legs 12, max
multi stake 50 USDC, aggregate max liability 1500 USDC.

## Not verified / open items

- The field layout above was reconstructed to the stated sizes (343 /
  90 bytes) and the stated rules. This document and
  the code are the source of truth.
- No live on-chain test has been run: the program has not been deployed
  yet (Superfly deploys it himself). End-to-end flow on devnet is the
  next step after deploy; see README.md.
  - The CoinGecko key is server side only, env var COINGECKO_API_KEY.
  The frontend reads live prices through /api/coingecko, which adds
  the key server side, and reads the keeper posted price account
  from the chain for the cash out age gate, because that is the
  price the program uses.
