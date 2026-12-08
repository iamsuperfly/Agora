# Agora house odds, v2 design

Status: built 4 Dec 2026, deployed and live. Parimutuel was fully
removed 5 Dec 2026 at Superfly's say so: no parimutuel code is left
in the program, keeper, frontend or APIs, and no parimutuel market
is created any more. Every market is house odds, mode 1. This doc
is the v2 design record; the passages below that describe
parimutuel as the live behaviour are the migration plan as it was
written on 4 Dec, before the removal. Max bet is 5 USDC, revised
4 Dec 2026, down from 10 USDC at Superfly's say so, because we are
on devnet and the liquidity pool is small.

## 1. What changes, in one paragraph

Agora stops being parimutuel and becomes a bookmaker, SportyBet style.
Odds are fixed at bet time, locked in, payout = stake x odds, no matter
who else bets or how big the pot gets. The house is the deploy wallet.
The house takes the other side of every bet, keeps the losing stakes,
pays the winning payouts out of its pool, and keeps a 5 percent margin
(the overround) so that, over many markets, a balanced book pays the
house even when it loses individual markets.

This was the migration plan as written on 4 Dec: every v2 change
was additive, and each market carried a mode flag, 0 parimutuel,
1 house, so old markets settled the old way. On 5 Dec 2026
parimutuel was fully removed instead: the mode flag is always 1,
no parimutuel market is created, and there is no revert to
parimutuel series ids.

## 2. The odds formula

Inputs at bet time, all of which the program can verify on chain:

- P, live SOL price in USD, from the keeper posted CoinGecko price account.
- T, market threshold in USD, two decimals, set at market creation.
- tau, seconds left until close, closeTs minus now.
- totalYes, totalNo, USDC staked on each side so far, in base units.

### 2.1 Base probability, from price distance and time left

The close price is modelled as lognormal around the live price.
The volatility used is per asset: SOL sigma_hour = 0.030, that
is 3.0 percent per hour, revised 5 Dec 2026 in cash out v2, up
from 0.015. ETH sigma_hour = 0.010, 1.0 percent per hour, added
5 Dec 2026 with ETH markets, step 6, ETH first. BTC sigma_hour =
0.008, 0.8 percent per hour, added 5 Dec 2026 with BTC markets,
step 6, BTC after ETH. BTC usually moves less per hour than ETH,
so it gets the narrowest range of the three. That is a design
constant,
not a market fact. Realised vol, Realised vol fix 1, 5 Dec 2026, see
section 5.7e: the keeper now computes sigma from the last 60
one minute Binance candles at market creation and stores it
on the market, and these hardcoded values are only the
fallback when a market has no stored sigma. SOL hourly moves
are typically about 1 to 2
percent. It must be calibrated from recent realised volatility
before mainnet, and it is the single most important tuning knob
in the whole model. If sigma is too small, odds get extreme too
fast and the house gives away juicy odds it should not. If sigma
is too big, odds stay near even and the house never offers a price
anyone wants. The old 0.015 made cash out swing by half a stake on a
0.5 percent price move, which is noise, so sigma was doubled.

```
sigma_tau = sigma_hour * sqrt(max(tau, 30) / 3600)
z = ln(P / T) / sigma_tau
p_yes = Phi(z)
p_no = 1 - p_yes
```

Phi is the standard normal CDF. tau is floored at 30 seconds so the
last half minute does not divide by zero. z is the distance to the
threshold measured in standard deviations of price movement left.
The program picks sigma from the market source id,
sigma_hourly_bps_for_source in state.rs, and the frontend passes the
same value as sigmaUsd in houseOdds, so the preview and the locked
odds agree. A SOL, an ETH and a BTC market price the same relative
move differently, as they should: price 1 percent below threshold,
30m left, empty pot, ETH Yes is about 12.11x, SOL Yes is about
2.99x, BTC Yes is about 25.11x. At the threshold all three are
1.90x.

Worked examples, pot empty, no liability yet, cash out v2 numbers:

| Live P | Threshold T | Time left | p Yes | Fair Yes | Offered Yes | Offered No |
|---|---|---|---|---|---|---|
| $65.71 | $66.00 | 30m | 0.418 | 2.39 | 2.28 | 1.64 |
| $64.68 | $66.00 | 12m 30s | 0.070 | 14.27 | 13.60 | 1.02 |
| $67.00 | $66.00 | 30m | 0.761 | 1.31 | 1.25 | 3.98 |
| $66.00 | $66.00 | 30m | 0.500 | 2.00 | 1.90 | 1.90 |
| $65.71 | $66.00 | 60s | 0.128 | 7.83 | 7.45 | 1.09 |

Read the second row as the SportyBet late match case Superfly
described. Twelve minutes left, price $64.68, threshold $66.00, the
price is 2 percent below the line with almost no time to get back.
Yes is unlikely, so Yes gets 13.60 odds, and No is
shrunk to 1.02. That is the point. The unlikely side pays a lot,
because it almost never happens, and the likely side pays almost
nothing, because it almost always happens. At the old sigma 0.015
this row was 50.00 and 1.01, which priced a 2 percent gap as nearly
impossible with 12 minutes left, and made cash out jump on noise.

### 2.2 Time decay, why odds explode late

Time decay is already inside sigma_tau. As tau shrinks, sigma_tau
shrinks with the square root of time left, so the same price distance
is more standard deviations away, z grows in magnitude, and p_yes
runs to 0 or 1. That is exactly SportyBet late in a match: with 90
minutes left a 1 goal lead is not safe, with 2 minutes left it is.
No separate time decay factor is needed, and none is added, because
adding one would double count time. The floor at tau = 30 seconds
stops the last seconds going to infinity, and the odds cap below
does the rest.

### 2.3 Inventory skew, the book balancing

If money piles onto one side, the house shortens that side and
lengthens the other, to attract money to the other side and balance
the book. This is the second reason odds move on SportyBet, after
new information, which in our case is the live price moving.

The skew is priced from liability, not from stakes. Liability is
the capped payout the house owes if a side wins, already stored
on the market: yesLiability at reserved[9..17], noLiability at
reserved[17..25], in base units. A 5 USDC bet at 50x owes 100
USDC capped, a 5 USDC bet at 1.01x owes 5.05 USDC. Stakes count
those two bets equal, liability counts the real risk, so the
side the house owes most on is the side that shortens.

```
total = yesLiability + noLiability
net_share = (yesLiability - noLiability) / total, in [-1, 1], 0 when total is 0
scale = total / (total + 50 USDC), 0 when total is 0, 0.5 at 50 USDC, near 1 when large
shift = 0.35 * net_share * scale, in [-0.35, 0.35]
p_adj_yes = clamp(p_yes + shift, 0.01, 0.99)
p_adj_no = 1 - p_adj_yes
```

Why the scale: a 1 USDC liability must not swing the odds, so
the shift grows with the size of the book and only reaches the
full 0.35 weight when the book is large. Why 0.35: at p_yes 0.5
a fully one sided large book prices Yes 1.12x and No 6.35x, a
real move that still never reaches the 1.01 floor from skew
alone, and a first 5 USDC bet at 1.90x moves the odds about as
much as the old stake flow term did, shift 0.056 against 0.05.
The old term, 0.05 * (totalYes - totalNo) / pot, is gone: it
capped the shift at 0.05 no matter how much money piled on, so
12 bettors all buying Yes on the same window still got 1.73x
after the first, and the house owed 104.76 USDC on 60 USDC
staked. Under the skew the 12th bettor gets 1.33x, the house
owes 89.46 USDC, and the loss if Yes wins falls from 44.76
USDC to 29.46 USDC. Stakes no longer price odds at all.

Worked example, same market as row 1 above, p_yes = 0.418, but
Yes liability is 160 USDC and No liability is 40 USDC, about
80 USDC of Yes stakes and 20 USDC of No stakes at 2x.
Net share 0.6, total 200, scale 200/250 = 0.8, shift
0.35 x 0.6 x 0.8 = 0.168:

```
p_adj_yes = 0.418 + 0.168 = 0.586
offered Yes = 1.63 (was 2.28), offered No = 2.30 (was 1.64)
```

Yes got shorter because the house owes most if Yes wins, No
got longer to pull money the other way. If the book reverses,
the odds reverse. Balanced books, Yes liability equal to No
liability, give no shift at all, whatever the size of the book.

Fix 3, 5 Dec 2026, changes this: the skew now reads the
aggregate book for the asset, summed across all four open
markets of that asset, not just this market's two numbers.
A pile on in the SOL 30m market now moves the SOL 1h, 4h
and 1d markets too, because the four markets are one
directional bet. When a market has no series siblings the
aggregate is its own two numbers, so the old per market
vectors are unchanged. See section 2.7.

Trade off, decided with this fix: a multi slip adds its full
capped payout to the liability of every leg market, although
the slip only pays if every leg wins. That overstates each leg
market on its own, so a multi moves the odds on its legs a
little more than its true standalone risk. It is accepted
because it needs no new market field, it keeps the program
and the frontend on the same stored numbers, and it errs in
the safe direction, shorter odds on the loaded side. Cash out
excludes the bettor's own liability before pricing, single
bets their own capped payout, multi slips the slip capped
payout per leg, so locked odds equal current odds when
nothing else moved and an immediate cash out is still
0.95 x stake.

### 2.4 Overround, 5 percent

```
offered_odds = clamp(fair_odds / 1.05, 1.01, 50.00)
fair_odds = 1 / p_adj
```

Dividing by 1.05 makes the implied probabilities sum to about 1.05,
that is the 5 percent overround, the house margin. When one side is
floored at 1.01 or capped at 50.00, the effective overround is less
than 5 percent on that market. That is accepted, and it is realistic:
no book offers odds below 1.01, and the house edge shrinks on
near certain outcomes. The house still never offers a price below
1.01, and never above 50.00.

Effective overround for the worked rows, pot empty:

| Row | Offered Yes | Offered No | Implied sum |
|---|---|---|---|
| $65.71, 30m | 2.28 | 1.64 | 1.05 |
| $64.68, 12m 30s | 13.60 | 1.02 | 1.05 |
| $67.00, 30m | 1.25 | 3.98 | 1.05 |
| $66.00, 30m | 1.90 | 1.90 | 1.05 |

### 2.6 Sentiment shift, the crowd moving the odds

Note, 6 Dec 2026: the preview stopped applying this shift. The
formula below still exists in `houseOdds`, but no caller passes a
sentiment delta any more, so the preview odds are exactly the
price, time and skew odds. The program never took sentiment, and
a preview that shifted with it showed odds the program would never
lock. Fear and Greed is still shown on the page, and samples are
still recorded, in case sentiment is wired into the program later.

Sentiment is part of what moves the odds, Superfly confirmed 4 Dec
2026. It is NOT a static card. It is a shift, per timeframe: Fear
and Greed now minus Fear and Greed at market open, for the same
30m, 1h, 4h or 1d window as the market. The frontend tracks it in
`frontend/src/lib/sentiment.ts`, from the CoinMarketCap keyless
public API, Fear and Greed latest, with samples recorded per fetch
and a baseline at market open. The shift row says, for example,
"Sentiment in this 30m: Extreme fear 4, down 6 from Extreme fear 10
at open, SOL $64.68, down 1.20% in the same window."

Definition:

```
delta = FearGreed(now) - FearGreed(market open), in points, -100 to +100
p_adj_yes = clamp(p_yes + 0.10 * delta / 100, 0.01, 0.99)
p_adj_no = 1 - p_adj_yes
```

The weight 0.10 is a tuning knob, starting small on purpose. A
10 point sentiment move shifts p_yes by 0.01. Sentiment is market
wide, not SOL specific, and it is a slow signal, the Fear and Greed
index updates far less often than the price, so it must never
dominate the price based probability in section 2.1. If it ever
does, lower the weight, do not raise sigma.

Direction, in plain words:

- Sentiment rising, greed rising, delta positive: the crowd is
  getting more bullish, so Yes gets more likely. p_yes goes up,
  Yes odds shorten, No odds lengthen. A 6 point rise on the worked
  market below takes Yes from 2.28 to 2.25 and No from 1.64 to 1.65.
- Sentiment falling, fear deepening, delta negative: the crowd is
  getting more fearful, so Yes gets less likely. p_yes goes down,
  Yes odds lengthen, No odds shorten. Extreme fear falling further
  is exactly this case. A 6 point fall takes Yes from 2.28 to 2.31
  and No from 1.64 to 1.62. The move is small, because the weight
  is small and the price is still the main driver.
- A 20 point fall, a real panic in one window, takes Yes from
  2.28 to 2.39 and No from 1.64 to 1.58. A 50 point swing, the
  largest possible in one window, takes Yes to 2.59 or 2.04.
  Sentiment moves odds, it does not set them.

Order of adjustments: base probability from price and time (2.1),
then inventory skew (2.3), then sentiment (this section), then the
5 percent overround and the 1.01 to 50.00 caps (2.4, 2.5). Each
step clamps p_yes to [0.01, 0.99]. The clamp matters late in a
market: with 12m 30s left, $64.68 against $66.00, p_yes is 0.070
at the new sigma, so a further 6 point sentiment fall takes it
to 0.064 and the odds move a little, they are no longer pinned
at the 50.00 and 1.01 caps. Sentiment cannot break the floor.

Worked examples, base market $65.71 against $66.00, 30m left,
pot empty, p_yes 0.418, offered Yes 2.28, No 1.64:

| Sentiment delta | p Yes | Offered Yes | Offered No |
|---|---|---|---|
| 0 | 0.418 | 2.28 | 1.64 |
| -6, fear deepening | 0.412 | 2.31 | 1.62 |
| +6, greed rising | 0.424 | 2.25 | 1.65 |
| +10 | 0.428 | 2.23 | 1.66 |
| -20, panic in the window | 0.398 | 2.39 | 1.58 |
| -50, largest possible swing | 0.368 | 2.59 | 1.51 |
| +50, largest possible swing | 0.468 | 2.04 | 1.79 |

With inventory skew on top, Yes liability 160 USDC and No liability
40 USDC, p_yes 0.586, offered Yes 1.63, No 2.30: a 6 point sentiment
fall takes p_yes to 0.580, Yes 1.64, No 2.27.

What sentiment is not: it is not a second market, it is not a
sentiment bet, and it is not the resolution input. Resolution is
still the CoinGecko price at close against the threshold, section 5.6.
Sentiment only moves the price of a bet, never the outcome of one.
The frontend shows a note under the house odds when the delta is
non zero, "Odds move with sentiment: down 6 in this 30m", so the
bettor can see why the odds moved. When the delta is 0, or no
sentiment reading exists yet, no note is shown and the odds are
exactly the price, time and skew odds, unchanged.

Honest limit, verified live 4 Dec 2026: CoinMarketCap Fear and
Greed is a daily index, one value per day, and its historical
endpoint returns daily points too. Inside a 30m, 1h or 4h window
the delta is usually 0, because the index has not updated yet,
and the odds do not move on sentiment at all in that window. The
shift only really moves across days, in the 1d window, or when a
new daily value lands mid window. The live reaction inside a
short window is the SOL price shift, which updates every 10
seconds, not the Fear and Greed shift. That is why the weight
in this section is small, and why the odds formula must work
with delta 0, which it does, as the default. A real intraday
sentiment feed, per coin social volume or trending, would need a
different source, for example CMC community trending, which is
not in the keyless set, or a separate sentiment provider. Until
then, sentiment is a slow daily input to the odds, not a live
one, and the doc must not claim otherwise.

### 2.5 Caps and floors, the guardrails

- Min odds 1.01, max odds 50.00, both hard caps in the program, not
  just the frontend. A bettor can never be offered less than 1.01 or
  more than 50.00.
- Max bet, 5 USDC, see section 4. A 50.00 winner on a 5 USDC
  bet pays 250 USDC gross, which is why the liability cap below matters
  more than the odds cap.
- Odds are computed at bet time and locked into the position. Later
  odds moves do not change a bet already placed. That is the whole
  point of fixed odds, and it is what the frontend preview must say.

### 2.7 Aggregate exposure cap, fix 3, 5 Dec 2026

The four markets of one asset are one directional bet. SOL
30m, 1h, 4h and 1d all pay on the same SOL price move, same
for ETH and BTC, so a pile on across durations must be
capped as one book, not four separate ones. Fix 2 inventory
skew is per market only, this is the separate aggregate
layer on top of it.

The cap: total capped payout owed on one side of one asset,
summed across all four open markets of that asset, at most
1500 USDC (raised 8 Dec 2026 from 150 USDC). The sum counts only markets still open and before
close. A resolved market pays from its own recorded outcome,
a stuck past close market refunds on cancel, neither is new
exposure. The cap is a fixed USDC number, not a fraction of
the pool balance, so the program and the frontend agree on
it exactly with no pool read race.

Why 1500: the payout pool is 6006 USDC at 8 Dec 2026, so
1500 is about 25 percent of the pool per asset per
direction, and the worst case, all three assets paying the
cap on the winning side at once, is 4500 USDC, leaving
about 1506 USDC after it. The old 150 USDC cap was about
11 percent of the 1357.84 USDC Gerda pool at 22:05 WAT
5 Dec 2026, and it bound too often and confused bettors.
A side is also made unpickable in the UI once it is 95
percent full, 1425 USDC at the 1500 cap, computed from the
config value, so the on chain cap at 100 percent is a
backstop, not the first thing a bettor hits. The
recorded pile on, 12 bettors on one market, owed 89.46 USDC
on that market and lost 29.46 USDC if Yes won, so the same
pile on across four durations would owe 357.84 USDC and lose
117.84 USDC per asset: the cap binds well before that pile
on completes. The live SOL book already owes 84 USDC on Yes,
so a 100 USDC cap would block normal betting at once, and a
200 USDC cap would let the worst case reach 600 USDC, 44
percent of the pool. 150 sits between them. Trend stress,
SOL plus 5 percent, loses 4.50 USDC per market, 18 USDC per
asset, far under the cap.

What happens when it binds: the bet is refused, with the
program error AggregateExposureCapExceeded, and the page
shows "Too many bets already on Yes for SOL. Try the
other side, or a smaller stake." No owed or left USDC
numbers are shown, Superfly rejected those as dev lines. The market stays open for
bets on the other side, and a smaller stake on the same side
still fits when its capped payout fits under the cap.
Exactly at the cap is allowed, past it is refused. Odds also
shorten before the cap binds, because the skew in section
2.3 now reads the aggregate book: a loaded asset shortens
that side on every duration of the asset. Live example,
22:32 WAT 5 Dec 2026: aggregate SOL Yes 84 USDC, No 18 USDC,
all of it on the 1d market. A 30m bet at the threshold with
sigma 122 bps prices Yes 1.46x and No 2.74x from the
aggregate, where its own empty book would price 1.90x both
sides.

How the program reads the other three markets: PlaceBet,
CashOut, PlaceMultiBet and CashOutMulti all take the sibling
market accounts as trailing accounts after their usual
accounts, in the order sibling_market_ids returns them, 30m,
1h, 4h, 1d, derived from the market creator and the sibling
ids, id = base + floor(now / duration). The program checks
each passed account key against the PDA it derives, so a
loaded sibling cannot be omitted by passing a different
address, and a sibling the keeper has not created yet counts
0. No market size change, no new instruction, no new account
type: the liabilities are already stored on each market at
reserved[9..17] and reserved[17..25], and the program sums
them. Old markets still read, their liabilities are stored
the same way, and a market outside the house series has no
siblings and prices from its own book only. The keeper and
Supabase do not change: the keeper creates markets, it never
places bets, and Supabase never prices odds.

Multi bets: each leg is priced from the aggregate book of
its asset, and the slip is refused when it would push any
leg asset past the cap. The slip adds its capped payout to
every leg market it touches, so the aggregate for an asset
grows by the capped payout times the number of legs on that
asset and side. Cash out prices the same way, with the
bettor's own capped payout excluded once per leg on that
asset and side, so locked equals current when nothing moved
and an immediate cash out is still 0.95x stake.

Unchanged in this fix: overround 5 percent, clamp 1.01 to
50.00, locked at bet time, sigma blend 25 percent 60m plus
75 percent 7d clamped 0.5 to 2.0 percent per hour, inventory
skew weight 0.35 scale 50 USDC, sentiment 0.10 frontend
only, 100 USDC payout cap per bet and per slip, max bet 5
USDC, 1 USDC in the last 60 seconds, settlement pin 90
seconds.

Tests: cargo test 37 passed, 3 new, sibling ids from the
live keeper epochs, the cap binding at exactly 150 USDC,
and the aggregate skew on the live SOL book, Yes 1.46x and
No 2.74x at the threshold. Frontend tsc clean, vite build
clean, bundle index-zj_Z5aDs.js 800.28 kB. API tsc clean.
Keeper node check clean.

## 3. The payout pool, and the SOL problem

### 3.1 The flag, read this first

The house wallet is the deploy wallet,
11.87 SOL, 0 USDC. Payouts are in devnet USDC. SOL alone cannot pay
USDC winners. A pool of 11.87 SOL is not a USDC pool. Until USDC is
put in the pool, the house version cannot pay anyone, no matter how
good the odds are.

### 3.2 Funding step, exact, not done yet

Do NOT move funds until Superfly approves the amount and the limits
in section 4. The step, when approved, is:

1. Claim devnet USDC from the Circle faucet, faucet.circle.com,
   token USDC, chain Solana Devnet, to the house wallet address
2. The faucet gave 20 USDC per claim earlier today, to the bettor
   wallet. To fund a 100 USDC pool, that is 5 claims of 20 USDC.
   If the faucet caps claims per day, fund what it allows and scale
   the limits in section 4 down in proportion, do not run a 100 USDC
   limit book on a 20 USDC pool.
3. The bettor wallet still holds 10 USDC, Ak1xi5xqaEA6XKad1tujvqZEPF2A7MZ7a4LsWdBvE4pD.
   That is not house money unless Superfly says so, do not move it
   without his say so.
4. In the full v2 program, the pool lives in a HousePool token
   account, a PDA owned by the program, funded once from the house
   wallet by a FundPool instruction, or by a plain USDC transfer to
   the pool ATA. The pool ATA address must be published in the README
   so anyone can verify the pool balance on chain. The house wallet
   itself must never be the pool, because the program cannot spend
   from a wallet it does not own.

Proposed pool size: 100 USDC. That is the number the limits in
section 4 are sized against. Smaller pool, smaller limits, same
ratios.

### 3.3 SOL pool variant, not recommended

Paying winners in SOL instead would let the 11.87 SOL be the pool
with no faucet step. It is not recommended. Bets are in USDC, odds
are in USDC, the market question is in USD, and paying in SOL adds
a second price, SOL per USDC, at claim time, which changes the payout
after the bet is locked. It also splits the product in two currencies
for no benefit on a devnet demo. Keep USDC, fund the pool with the
faucet, it is free testnet money.

### 3.4 Pool accounting

- Stakes go into the pool. Payouts come out of the pool.
- House profit or loss per market, if Yes wins:
  net = (totalYes + totalNo) - totalYes * oddsYes_locked_per_bettor,
  summed over Yes bettors, each at their own locked odds.
  If No wins, the same with No.
- The pool grows when the book is balanced and the overround does
  its work, and shrinks when a one sided market goes the wrong way.
  That is the house risk, and it is real, see section 4.
- The pool balance must be shown on the site, live, from the chain,
  so bettors can see the house can pay. A house that hides its pool
  is not trusted.

### 3.5 Where the money goes if the person loses, house mode

This is the question Superfly asked, and the answer is explicit:
losing stakes stay in the HousePool. They are not sent anywhere,
not burned, not paid to the creator, not paid to the deploy wallet.
They sit in the pool and fund future winner payouts and house profit.

- You bet 5 USDC on Yes, Yes loses: your 5 USDC stays in the pool.
  The No winners are paid out of the pool, your 5 is part of what
  pays them. Whatever is left after the winners are paid is house
  profit, still in the pool, and it funds the next market.
- Nobody bet the winning side and that side wins: the house pays
  nobody and keeps every stake. That is a house profit, not a stuck
  pot, because the house is the counterparty, not the pot.
- You cash out early: the house pays you the cash out value from
  the pool, and the rest of your stake, the part you did not get
  back, stays in the pool.
- Market cancelled: full stake refund from the pool, losers and
  winners alike, nobody loses on a cancelled market.

## 4. Risk limits, revised 4 Dec 2026, max bet 5 USDC

These numbers are proposed, not set. Superfly must approve them
before the program is written, because they are the difference
between a fun demo and a drained pool.

| Limit | Proposed value | Why |
|---|---|---|
| Payout pool, initial | 100 USDC | 5 faucet claims of 20 USDC |
| Max bet, per bet | 5 USDC | Revised 4 Dec 2026, devnet, pool is small, down from 10 USDC at Superfly's say so. A 5 USDC bet at 50.00x pays 250 USDC gross, so the liability cap below is what actually binds |
| Max liability, per market, worst case net loss | 20 USDC | One bad market costs at most 20 percent of the pool. Unchanged, even though max bet doubled, because the cap is on net loss, not on stake |
| Max total stakes, per market | 100 USDC | Raised from 50, to match the 100 USDC pool. Stops a market growing past the liability cap |
| Max open markets | 4, one per series | 4 x 20 USDC worst case = 80 USDC, still under the 100 USDC pool |
| Max odds | 50.00 | A 5 USDC bet at 50.00 pays 250 USDC gross, so the liability cap, not the odds cap, is what actually binds |
| Min odds | 1.01 | No book offers less |
| Overround | 5 percent | Target, effective overround is lower when floored or capped |
| Bets in the last 60 seconds | Allowed, max bet 1 USDC | Odds are extreme late, so shrink the stake, do not ban the bet. A 1 USDC bet at 50.00x still pays 50 USDC gross, so the liability cap still binds and will reject it unless the market already has enough stakes on the other side to cover it |

How the liability cap is enforced, on chain, in PlaceBet: before
accepting a bet, the program computes the worst case net loss if
the bettor's side wins, using every locked odds in that market
plus this bet, and rejects the bet if that loss would exceed
20 USDC. The frontend must show the same check before the bettor
signs, so a rejected bet is never a surprise. A bet on the other
side, which reduces the worst case loss, is always allowed, up to
the max bet.

Attack to design against: a bettor who knows the close price early,
or a whale who bets 5 USDC at 50.00 on the nearly dead side in the
last minute. If that side wins, the house pays 250 USDC gross on
5 USDC staked. The liability cap stops this, because that single
bet already creates a worst case loss far over 20 USDC, so the
program rejects it, or accepts it only for a tiny stake. Worked out:
a bet at 50.00x fits the 20 USDC net loss cap only if the stake is
about 0.40 USDC or less on an empty pot, because 0.40 x 50 = 20 gross,
net about 19.60 after the stake. In practice the cap means juicy
50.00 odds are mostly display only, unless the pool is large. That
is honest, and it must be said on the site: high odds, small max stake.

Revised liability maths, max bet 5 USDC, pool 100 USDC:
- One bet, empty pot, Yes at 2.81x, 5 USDC: gross payout 14.05,
  net loss if Yes wins 14.05 - 5 = 9.05 USDC, under the 20 cap, allowed.
- One bet, empty pot, Yes at 3.00x, 5 USDC: gross 15.00, net 10.00,
  under the cap, allowed.
- One bet, empty pot, Yes at 5.00x, 5 USDC: gross 25.00, net 20.00,
  exactly at the cap, allowed.
- One bet, empty pot, Yes at 5.10x, 5 USDC: gross 25.50, net 20.50,
  over the cap, rejected. The bettor must stake less, about 4.90 USDC
  or less at 5.10x, to fit.
- One bet, empty pot, Yes at 50.00x, 5 USDC: gross 250.00, net
  245.00, rejected. At 50.00x the biggest stake that fits is about
  0.40 USDC.
- Four open markets, each at the 20 USDC worst case, total worst
  case 80 USDC, still under the 100 USDC pool, so the house can pay
  even if it loses every open market at once.

## 5. Program changes needed, not implemented yet

Do not implement these until Superfly approves the limits in
section 4 and the funding in section 3.2.

### 5.1 New account: HousePool

- PDA seeds: ["house", program_id], token account, owner is the
  program, mint is devnet USDC only.
- Funded once from the house wallet. Balance is public, shown live.
- All stakes go in, all payouts and refunds come out.

### 5.2 Market layout change, mode flag

Market is 343 bytes with 35 reserved bytes. Reserved[8] is the mode
byte: it is always 1, house odds. No mode 0 market is created any
more, and the program rejects any other mode at creation. The mode
byte stays in the instruction data and on the account so the wire
format does not change. Use reserved[9..13] for house odds at
creation if needed, or compute odds at bet time and do not store
them in the market at all.

### 5.3 Position layout change, locked odds

Position is 90 bytes with no reserved space. Add locked_odds_milli,
u32, odds x 1000, for example 2810 for 2.81, at the end, making the
position 94 bytes. Old 90 byte positions will not deserialize into
the new struct, so v2 markets must be new markets, created after the
redeploy, with new series base ids, proposed 5000000 for 30m, 6000000
for 1h, 7000000 for 4h, 8000000 for 1d. The old parimutuel series
wound down and settled first, and parimutuel was then fully removed
on 5 Dec 2026. Do not mix modes in one series.

### 5.4 PlaceBet, v2

  - Takes the keeper posted price account as an extra account, so the
  program can read the live price at bet time and compute the odds
  itself. The frontend must never be trusted to report the odds.
- Program computes p_yes from ln(P/T), sigma_tau, tau, applies the
  inventory skew from yesLiability and noLiability, applies the
  5 percent overround, clamps to 1.01 to 50.00, and locks the result
  into the position.
- Program runs the liability check, section 4, and rejects the bet
  if worst case net loss would exceed 20 USDC.
- Stake moves bettor token account to HousePool, not to the market
  vault. Market totalYes and totalNo are still updated, for display,
  and yesLiability and noLiability are updated with the capped
  payout, for the skew and for pool solvency.
- The same Rust formula must be used in the frontend, same
  constants, and the two must be tested against the same vectors,
  section 7.

### 5.5 Claim, v2

- Resolved, house mode: payout = stake x locked_odds, paid from
  HousePool, not from the market vault. Losers get 0.
- Resolved, house mode: there is no no-winner refund, because
  the house pays, not the pot. If nobody bet Yes and Yes wins,
  the house pays nobody and keeps every stake. That is the house
  edge case, and it is a profit, not a stuck pot.
- Cancelled: full stake refund from HousePool.
- If HousePool cannot cover a payout, Claim must fail loudly, never
  partially pay. The liability cap in PlaceBet is what prevents this
  from ever happening.

### 5.6 Resolve and CancelStale

Resolve reads the CoinGecko price at close, sets the winning side, strictly greater wins Yes. Settlement, CoinGecko price at close, posted by the keeper: only the price whose price_ts is at close and no more than 300 seconds after it settles the market. The keeper fetches that close price from CoinGecko and posts it on chain, then sends Resolve, and the first Resolve sent wins, a later Resolve fails AlreadyResolved. A later price is rejected with SettlementPriceNotFirst, so no one can pick a favourable price, and if the close price cannot be fetched the market stays open until CancelStale. CancelStale still cancels after 7 days, refunds follow from HousePool in house mode.

### 5.7 Cash out, early withdraw, implemented

New instruction CashOut, discriminant 5. A bettor can sell their
position back to the house any time before close, while the market
is still Open. The house buys the bet back, SportyBet style, at the
current odds, with a 5 percent house cut.

Formula, computed on chain from the live CoinGecko price at cash out time,
same odds formula as PlaceBet, the frontend shows the same number
but the program never trusts it:

```
cashout = stake x locked_odds / current_odds x 0.95
capped at stake x locked_odds, floor 0
```

Worked examples, 5 USDC bet at 2.28x locked, the cash out v2
market $65.71 against $66.00, 30m left:
- Price moves your way, current Yes odds 1.64x: cash out
  5 x 2.28 / 1.64 x 0.95 = 6.60 USDC. You lock in a profit
  before close, the house keeps the rest of the upside.
- Price moves against you, current Yes odds 5.00x: cash out
  5 x 2.28 / 5.00 x 0.95 = 2.17 USDC. You cut your loss, you get
  back about half your stake instead of risking all 5.
- Current odds equal locked odds: cash out 5 x 0.95 = 4.75 USDC,
  the 5 percent cut is the price of exiting early.

Cash out marks the position claimed, so it cannot be claimed again
at resolve, removes the stake from the market totals and removes
the position's gross liability from the market, and pays from the
HousePool. If the pool cannot cover the cash out, it fails loudly,
never partially pays. Cash out is house only.

### 5.7a Cash out v2, 5 Dec 2026, approved by Superfly

Three changes, all in the program and in the frontend preview,
so the two agree to the cent.

1. Flow self impact fix. Locked odds are set before the bettor's
stake lands in the market totals. Current odds for cash out used
to be priced with that stake in, so the bettor's own bet moved
the odds their way and cash out paid them for it. Empty market,
bet 5 USDC Yes at the threshold, locked 1.90x, immediate cash
out was 6.17 USDC, a 23 percent profit with no price move, and
the loop could be repeated because cash out removes the stake
from the totals. Now current odds are priced with the bettor's
own stake excluded from the totals, in the program and in the
frontend preview, and with no sentiment shift, because the
program takes no sentiment input. When nothing moved, locked
equals current and immediate cash out is 0.95 x stake, 4.75
USDC on a 5 USDC stake, never more. The same exclusion applies
per leg on a multi slip: PlaceMultiBet adds the slip stake to
each leg market total, so cash out subtracts it back per leg.

2. Smoother odds. Sigma_hour 0.030, up from 0.015, flow weight
0.05, down from 0.15, in the program and in the frontend. This
changes locked odds for all future bets, not just cash out.
A 0.5 percent price move for a Yes bet at the threshold used to
take cash out to 7.89 USDC or 4.45 USDC on a 5 USDC stake. Now
it takes it to 5.63 USDC or 3.86 USDC. Odds still move, just
slower and smoother. Overround 1.05, odds clamp 1.01 to 50.00,
tau floor 30 seconds, cash out multiplier 0.95, and the 100
USDC payout cap are all unchanged.

3. Multi cash out after some legs win. Cash out used to be
allowed only while every leg market was still open, so once one
leg won, the slip could not be cashed out at all. Now a leg
whose market resolved and won counts 1.00x in current combined
odds, its win is banked and its locked odds stay in the locked
combined product, so the cash out value improves as legs win.
A leg whose market was cancelled is void and counts 1.00x in
both products, it is removed from the payout maths, exactly as
on claim. A leg whose market resolved and lost ends the slip,
no cash out. Example, slip 5 USDC, legs locked 2.00x and 2.00x,
combined 4.00x, capped payout 20 USDC, one leg won, the other
open at current 2.00x: current combined is 2.00x, cash out is
5 x 4.00 / 2.00 x 0.95 = 9.50 USDC.

### 5.7b ETH markets, 5 Dec 2026, step 6, ETH first

ETH is a second asset on the same program, same pool, same
instructions, no new instruction, no market size change. The
source id is stored on the market at creation, offset 208, 32
bytes, picked from the market id: ETH series bases 11000000
to 18000000 get the ETH feed, everything else gets SOL.
Every price check after creation reads the source id from the
market, never a fixed SOL value. Resolve, PlaceBet house odds
and CashOut pass the market's own price account. PlaceMultiBet
and CashOutMulti take one price account per leg, in leg order,
then one market account per leg, so a slip can mix SOL and ETH
legs, each priced against its own asset price, checked against
that leg market's stored source id. ClaimMulti takes no price
account, it reads resolved markets only, so it is unchanged.
ETH sigma 0.010 per hour, SOL stays 0.030, picked from the
source id in both the program and the frontend preview. ETH
thresholds round to 2 decimals, same as SOL. Keeper creates
ETH series 15M to 18M house only, same
timing rule, create only if 10 minutes or more are left, and
resolves with the ETH price account. If the ETH price is
unavailable, the keeper skips the ETH series only, SOL markets
keep running. Linked picks stay OFF: same asset same direction
overlapping legs are not blocked.

### 5.7c BTC markets, 5 Dec 2026, step 6, BTC after ETH

BTC is a third asset on the same program, same pool, same
instructions, no new instruction, no market size change. The
source id is stored on the market at creation, offset 208, 32
bytes, picked from the market id: BTC series bases 21000000
to 28000000 get the BTC feed, ETH series bases 11000000 to
18000000 get the ETH feed, everything else gets SOL. Every
price check after creation reads the source id from the market,
never a fixed SOL value. Resolve, PlaceBet house odds and
CashOut pass the market's own price account. PlaceMultiBet
and CashOutMulti take one price account per leg, in leg order,
then one market account per leg, so a slip can mix SOL, ETH
and BTC legs, each priced against its own asset price, checked
against that leg market's stored source id. ClaimMulti takes no
price account, it reads resolved markets only, so it is
unchanged. BTC sigma 0.008 per hour, ETH stays 0.010, SOL
stays 0.030, picked from the source id in both the program and
the frontend preview. BTC thresholds round to whole dollars,
not 2 decimals: a BTC market asks about $43747, not $43746.95.
The BTC CoinGecko id is bitcoin, and the keeper posts its price
under the source id "BTC".
Keeper creates BTC series 25M to 28M house only, same timing
rule, create only if 10 minutes or
more are left, and resolves with the BTC price account. If
the BTC price is unavailable, the keeper skips the BTC series
only, SOL and ETH markets keep running. Linked picks stay OFF.
No new Supabase migration: the asset column already exists,
BTC is just a third value in it.

### 5.7d Cash out v3, 5 Dec 2026, approved by Superfly

Three problems, all proved live the same day, all fixed in
the program and in the frontend preview, so the two agree.

1. Freshness gate, 300 seconds, per asset. The cash out
preview priced a stale CoinGecko price, the program priced the
fresh price at tx time, and the two disagreed by 68 percent
on a stress test multi: preview 0.9483 USDC, paid 1.593953
USDC on a 1 USDC stake. Cause: the ETH posted price went 246
seconds between updates, 1796470274 to 1796470520, then
jumped $1401.26 to $1405.51, collapsing the current odds on
both ETH legs. A single had the same cause, smaller: preview
0.798763 USDC on a stale SOL $57.07, paid 0.948779 USDC
after SOL rose to $57.22, up 18.8 percent. The program price
age limit was 600 seconds, far too lax for a live price
trade. Now a cash out price must be at most 300 seconds old,
per asset, not global, because prices go stale per asset: ETH
went 246 seconds while SOL and BTC kept updating. The limit
is 300 because CoinGecko updates on a slower cadence than an
on-chain feed, and the frontend already treats a CoinGecko
age of 300 seconds or more as stale in coingecko.ts, same
limit. The program rejects a stale cash out price with
CashoutPriceStale, error 30, so a direct program call cannot
bypass the frontend gate. The frontend reads the keeper
posted price age from the chain for each leg asset, because
the display live price is Binance and CoinGecko, whose age
is always 0, so they cannot tell a fresh CoinGecko price
from a stale one. When the price is stale
or unreadable, the cash out shows no figure at all, only
"Cash out is paused while the price updates, try again in
a moment." A stale figure is worse than no figure. Resolve
and place keep the 600 second limit, only cash out is
stricter. A fresh price can still move between preview and
tx, the 12:12 live multi previewed 1.526122 USDC and paid
1.644018 USDC after a fresh SOL price arrived 9 seconds
before the tx, up 7.7 percent, so the freshness gate alone
does not fix the preview, the no-win cap below bounds it.

2. No-win cap, 0.95 x stake x the won legs. A cash out paid
more than the stake minutes after placing, with no leg won:
a 1 USDC multi previewed 1.5402 USDC and paid 1.644018
USDC, a stress test multi paid 1.593953 USDC on 1 USDC,
both with no leg won. Root cause: the locked combined was
in the hundreds, the current combined fell a little, and
the 0.95 discount does nothing against that ratio. Now,
while no leg has won, a cash out pays at most 0.95 x stake,
single and multi, in the program and in the frontend. A
single bet has no won legs, so a single cash out is capped
at 0.95 x stake, always: a single can never profit from a
cash out, it can only cut a loss, and the win comes from
the claim at resolve. Once a leg has won, the won leg's
locked odds are banked, and the cash out may rise above
stake in proportion to the won legs: cap is 0.95 x stake x
the product of the locked odds of the won legs. A void leg
adds nothing, it is out of both products. A lost leg ends
the slip, no cash out. The cap sits under the full locked
payout and the 100 USDC payout cap. Worked examples, slip
5 USDC, legs locked 2.00x and 2.00x, one leg won: open leg
at 2.00x, v2 pays 9.50 USDC, cap is 0.95 x 5 x 2.00 =
9.50 USDC, so it still pays 9.50 USDC. Open leg moved your
way to 1.50x, v2 would pay 12.67 USDC, cap binds at 9.50
USDC. Both legs won, current 1.00x, cap is 0.95 x 5 x 4.00
= 19.00 USDC, it pays 19.00 USDC, claiming would pay the
full 20 USDC. Live cases under v3: the 12:12 multi pays at
most 0.95 USDC instead of 1.644018 USDC, stress test J
pays at most 0.95 USDC instead of 1.593953 USDC, and it is
also rejected outright for the stale ETH price, stress test
K pays 0.949 USDC as before, under the cap, stress test G
pays 0.948779 USDC as before, under the cap.

3. Placement gate uses live odds. The frontend slipTooBig
gate used preview odds captured when legs were added, the
program locks real odds at placement from the live keeper posted CoinGecko price, they
diverged, and a 2961x slip placed at 11:56 WAT after the
cap fix was live, max stake 1000 divided by 2961 = 0.34
USDC, below the 1 USDC minimum, it should have been
blocked with "These picks pay too much to place as one
slip. Remove a pick to lower the total odds." Now, at
confirm time, the slip is re-priced with fresh CoinGecko prices,
one per leg, and the live market totals for each leg, and
the confirm panel opens on the re-priced odds, or stays
closed with the same too big message, or with "Price is
updating, try again in a moment." when a leg price is stale.
The program also rejects a slip whose uncapped combined
odds are over 1000x, MultiCombinedOddsTooHigh, error 31,
on the locked odds, so it cannot be bypassed from the
frontend. A combined of exactly 100x still fits a 1 USDC
stake. This also means a 700x slip like stress test K can
no longer be placed at all, that is the cap fix working as
intended, not a regression: a slip that can only ever pay
100 USDC on a 1 USDC stake at 700x is a lottery ticket,
and the app must not offer it as a normal slip.

### 5.7e Realised vol pricing, Realised vol fix 1, 5 Dec 2026, built locally, not yet pushed or redeployed

Review point: the hardcoded sigma is a design constant, not a
market fact, and in a volatile hour ETH at 0.010 and BTC at
0.008 price a 1 percent move as nearly impossible, Yes 12.11x
and 25.11x at 30m, when the market is actually moving 2 to 3
percent per hour. Live Binance 1m candles at build time, last
60: SOL realised 0.0236, ETH 0.0276, BTC 0.0243 per hour, all
from Binance.us. With those, a price 1 percent below threshold,
30m left, empty pot, Yes is SOL 3.48x, ETH 3.14x, BTC 3.41x,
instead of old SOL 3.00x, ETH 12.27x, BTC 25.19x. At the
threshold all three are still 1.90x, whatever sigma.

How it works, and why it is trustworthy. The program cannot
fetch Binance candles, and a bettor supplied sigma would be a
free odds machine, the same problem as sentiment in section
5.9. So the keeper, already a trusted party for market
creation, computes the vol and writes it into the market at
creation, and the program and the frontend both read it from
there, so preview and locked odds agree.

- Keeper, api/keeper.ts and keeper/recurring.mjs, identical:
  fetchRealisedVolBps per asset, once per pass, cached for
  all four durations of that asset, 3 candle fetches per pass,
  not 12. Binance.us first, Binance.com second, CoinGecko
  never used for vol, it lags. Last 61 closes, 60 log returns,
  sample standard deviation, scaled to per hour by root 60.
  Clamped 50 to 800 bps, 0.5 to 8.0 percent per hour, superseded
  by 5.7f, ceiling now 200 bps. Floor
  stops a flat hour making odds extreme, ceiling stops a spike
  flattening every market to even money. On any fetch failure
  the hardcoded sigma for the asset is the fallback, SOL 300,
  ETH 100, BTC 80 bps, and the pass never stops.
- Program: CreateMarket takes a trailing sigma_bps u32, 0 means
  unset, anything else must be 50 to 800 bps or it fails with
  InvalidSigma, error 32. Stored on the market, reserved[25..29],
  u32 little endian, market size unchanged at 343 bytes.
  Market::sigma_hourly_bps returns the stored value when in
  range, else the hardcoded sigma for the source id, so markets
  created before this fix still price. house_odds_milli keeps
  the feed fallback form, house_odds_milli_with_sigma takes an
  explicit sigma, and PlaceBet, CashOut, PlaceMultiBet and
  CashOutMulti all call it with market.sigma_hourly_bps().
- Frontend: decodeMarket reads sigmaBps at offset 333.
  sigmaUsdForMarket in houseOdds.ts returns the stored sigma
  when in range, else the hardcoded sigma for the asset, the
  same fallback as the program. All four preview sites in
  App.tsx, single bet, cash out, slip reprice, multi cash out,
  use it, so the preview is the locked odds.

Unchanged in this fix: overround 5 percent, clamp 1.01 to
50.00, locked at bet time, flow weight 0.05, sentiment weight
0.10 frontend only, 100 USDC payout cap, 1 to 50 USDC stake.
Inventory skew is fix 2, built 5 Dec 2026. The aggregate
exposure cap is fix 3, built 5 Dec 2026, see section 5.7g.

Tests: cargo test 28 passed, 2 new, realised vol odds and
sigma storage and fallback. Binary 190,248 bytes, sha256
bf3987f1a7564e933deed4237146960d0bb4d77c026a3551a609822bfa04386b.
Frontend tsc clean, vite build clean, bundle
index-Bu7Y-EpC.js 793.48 kB. API tsc clean over all 7 files.
Keeper dry run, 5 Dec 2026: vols SOL 236, ETH 276, BTC 243
bps, all Binance.us, all 12 current markets exist, no
creations, no transactions.

### 5.7f Vol horizon and ceiling, Vol fix 1b, 5 Dec 2026, built locally, not yet pushed or redeployed

The 60 minute realised vol in 5.7e did not cure the review example.
His example, spot 55.89, threshold 55.13, 18m32s left: live
hardcoded sigma 300 bps gives Yes 1.20x and No 4.63x, a 16
percent gift to every Yes bettor, fair is about 1.02x and 31x.
The 60 minute vol alone, SOL 236 bps, gives Yes 1.12x at
18m32s and reproduces 1.20x at a full 30m. It is pro-cyclical:
in a crash hour it prices crash vol into the next 30 minutes
and flattens every market toward even money. The 7 day vol
alone, SOL 116 bps, goes too far the other way, Yes 1.01x and
No capped at 50x at 18m32s.

Fix, chosen over a pure long window and over an EWMA: blend
25 percent short plus 75 percent long. Short is the last 60
one minute candles, long is the last 168 one hour candles
(7 days), same standard deviation of log returns, short scaled
to per hour by root 60, long is already per hour. Live check
5 Dec 2026, Binance.us: short SOL 225, ETH 232, BTC 234 bps;
long SOL 116, ETH 116, BTC 114 bps; blend SOL 143, ETH 145,
BTC 144 bps. On The review example the blend gives p_yes 0.958,
Yes 1.01x at the floor and No 22.42x at 18m32s, and Yes 1.04x
and No 10.84x at a full 30m. Close to the fair case, not
extreme the other way: in a normal hour, blend about 94 bps,
a price 1 percent below threshold at 30m prices Yes 14.59x,
which is correct, that move is unlikely; in a flat hour,
blend about 72 bps, a price 0.5 percent above threshold at
30m prices Yes 1.14x and No 5.82x.

Ceiling cut from 800 bps to 200 bps, 2.0 percent per hour,
187 percent annualised. The old ceiling never bound on
anything real. Floor stays 50 bps. Keeper fallback on total
fetch failure is now the hardcoded sigma clamped to the
ceiling, SOL 200, ETH 100, BTC 80 bps, so CreateMarket never
rejects it with InvalidSigma. Program REALISED_VOL_MIN_BPS
50 and MAX_BPS 200, frontend REALISED_VOL_MIN_HOURLY 0.005
and MAX_HOURLY 0.02, so preview and locked odds agree.
Fallback chain per source: Binance.us, Binance.com, Bitget,
Bybit, then hardcoded. If a source gives only the short or
only the long window, that window alone is used, marked
"-partial" in the keeper log.

Clock fix, same job, 5 Dec 2026: formatTimeLeft returned a
bare "18:32" under an hour, which reads as 18 hours 32
minutes, it is 18 minutes 32 seconds. It now returns "18m
32s", and "1h 05m" over an hour. The closes line now reads
"Closes 06:30 WAT, in 18m 32s", with the viewer's local
timezone named, both from the same seriesClose and
market.closeTs, no logic change. The tape uses the same
labelled format.

Unchanged: overround 5 percent, clamp 1.01 to 50.00, locked
at bet time, flow weight 0.05, sentiment weight 0.10 frontend
only, 100 USDC payout cap, 1 to 50 USDC stake. Inventory
skew and the aggregate exposure cap are fixes 2 and 3, not
built yet, one at a time at Superfly's say so.

Tests: cargo test 29 passed, 1 new, blended_vol_prices_fair,
which pins both the bug (old sigma 300 bps gives 1.20x / 4.63x
at 1112s) and the fix (blend 143 bps gives 1.01x / 22.4x at
1112s, 1.04x / 10.8x at 1800s). Binary 190,248 bytes, sha256
94d2be085ee937618e319459e435188c3d08be1aa7e0115535016bd2659f1322.
Frontend tsc clean, vite build clean, bundle index-BIDCV09H.js
794.54 kB. API tsc clean over all 7 files. Keeper dry run,
5 Dec 2026: vols SOL 143, ETH 144, BTC 145 bps, all Binance.us,
all 12 current markets exist, no creations, no transactions.
Render, headless Chromium, local preview: closes line reads
"market closes 03:00 PM UTC, in 23m 04s" at 360px and 1440px,
no bare 18:32, no clipping at 360px.

### 5.7g Aggregate exposure cap, fix 3, 5 Dec 2026, built locally, not yet pushed or redeployed

See section 2.7 for the design. Cap 1500 USDC per asset per
direction across all four open markets of that asset, raised
8 Dec 2026 from 150 USDC, fixed, not a fraction of the pool,
and now held in the config account, not a program constant.
The skew now reads the aggregate book, same formula, same
weight 0.35, same scale 50 USDC, and the cap binds as a hard
refusal, error AggregateExposureCapExceeded, custom code 34,
when the aggregate on the bet side plus the new capped payout
goes past 1500 USDC. Exactly at the cap is allowed.

Program: state.rs adds AGGREGATE_MAX_LIABILITY_BASE and
series_for_market_id plus sibling_market_ids, errors.rs adds
AggregateExposureCapExceeded, oracle.rs adds
aggregate_cap_exceeded and the skew comment now says the
inputs are aggregate, instructions.rs adds market_pda_for,
sibling_liabilities, sum_sibling_liabilities and
multi_expected_siblings. PlaceBet and CashOut take the three
sibling markets as trailing accounts, PlaceMultiBet and
CashOutMulti take the siblings of the leg assets after the
leg markets. No market size change, Market stays 343 bytes,
no new instruction, no keeper or Supabase change. Old
markets still read, a market outside the house series has
no siblings.

Frontend: houseOdds.ts adds AGGREGATE_MAX_LIABILITY_USDC,
aggregateLiabilities, aggregateCapBlocks, and aggYes and
aggNo inputs to houseOdds, which the skew reads when given.
solana.ts adds ASSET_SERIES, siblingMarketIds,
siblingMarketPdas and siblingMarketPdasForLegs, and the four
instruction builders take sibling markets. App.tsx loads
the sibling markets in loadMarket, shows the aggregate book
in the single bet and cash out previews, blocks the Place
bet button with the house limit message when the cap binds,
re-prices slips from the aggregate book with the same cap
gate, and loads sibling aggregates for multi cash out
previews.

ETH price, same job: the ETH CoinGecko price went stale on
5 Dec 2026, no update since 17:20:32 WAT, then resumed
publishing every 311 seconds, prices $1337.56, $1341.21,
$1335.98 across three updates. Gaps over 300 seconds meant
ETH closes still often missed the settlement window at the
time, so
the switch was a partial fix, not a full fix. The full fix
landed 6 Dec 2026: the pin is 360 seconds for ETH, which
covers the worst gap seen, 318 seconds. Old ETH markets created
before the redeploy still store shard 0 and cannot settle,
only CancelStale after 7 days.

Unchanged in this fix: overround 5 percent, clamp 1.01 to
50.00, locked at bet time, sigma blend 25 percent 60m plus
75 percent 7d clamped 0.5 to 2.0 percent per hour, inventory
skew weight 0.35 scale 50 USDC, sentiment shown on the page
but no longer moving preview odds since 6 Dec 2026, 1000 USDC
payout cap, max bet 20 USDC, 1 USDC in the
last 60 seconds, settlement is the CoinGecko price at close, posted


Tests: cargo test 37 passed, 3 new, sibling ids from the
live keeper epochs, the cap binding at exactly 150 USDC,
and the aggregate skew on the live SOL book, Yes 1.46x and
No 2.74x at the threshold. Frontend tsc clean, vite build
clean, bundle index-zj_Z5aDs.js 800.28 kB. API tsc clean.
Keeper node check clean.

### 5.8 Keeper

No new instruction is needed to create a house market, CreateMarket
already takes id, question, threshold and close. The keeper needs
a mode flag per series, and new base ids for house series, section
5.3. It must not create house markets before the program redeploy,
because the old program could not settle house markets and the
odds display would be a lie.

### 5.9 Sentiment on chain, design only, NOT implemented

The frontend sentiment shift in section 2.6 moves the displayed
odds today, and in house mode the program locks the odds at bet
time, so the program and the frontend must agree. Right now they
cannot agree on sentiment, because the program has no sentiment
input at all: `house_odds_milli` in `program/src/oracle.rs` takes
price, threshold, time left and liability, and nothing else.
That is deliberate for v2. Do NOT wire frontend sentiment into a
program bet until this section is built, or the odds on screen
and the odds locked on chain will differ, and bettors will see
one odd and be charged another.

Why the frontend cannot be trusted for on chain odds: the program
can verify the CoinGecko price because it reads a keeper signed
posted price account, and it can verify liability because it reads the
market account. It cannot verify a Fear and Greed number the
frontend fetched from CoinMarketCap over HTTPS, because the
frontend can send any number it likes, and a bettor can call the
program directly with a hand built transaction and any sentiment
delta they like. A sentiment input that the bettor supplies is a
free odds machine: claim sentiment fell 50 points and take Yes
at 3.30 instead of 2.81, every time.
Three ways to make sentiment trustworthy on chain, in order of
preference. None is built yet.

1. Keeper signed sentiment, recommended. The keeper already runs
   every 5 minutes and already signs market creation. It fetches
   Fear and Greed from CoinMarketCap, computes the delta against
   market open, and writes it into the market account, or passes
   it as a signed instruction argument that the program verifies
   against the keeper's public key, which is the market creator
   key already stored on the market. PlaceBet then reads the
   keeper written delta from the market, never from the bettor.
   The keeper is a trusted party, same as it is for market
   creation and resolution today. Cost: one extra write per
   market per sentiment update, and the delta is at most 5
   minutes stale, which is fine, because Fear and Greed itself
   updates far less often than that.
2. Oracle published sentiment. A CoinGecko style publisher, or a
   Switchboard feed, publishes the Fear and Greed value on
   chain, and the program reads it from that account the same
   way it reads CoinGecko prices. No such feed exists for Fear and
   Greed today, so this is a build, not a switch, and it is
   out of scope for the hackathon.
3. Bettor supplied delta with a cap and a check. The bettor
   passes a delta, the program clamps it hard, for example to
   plus or minus 10 points, and checks it against the last
   keeper written value, rejecting anything more than a few
   points away. This still trusts the bettor within a band, and
   a bettor will always pick the edge of the band that favours
   them, so it is the weakest option and is not recommended.

Until option 1 is built, the rule is: sentiment moves the
frontend preview odds only, and the program locks odds without
sentiment. The frontend note, "Odds move with sentiment: down 6
in this 30m", must say preview, and the program is the authority,
so if the two disagree, the program wins and the frontend must
show the locked odds from the position, which it already does. The cash out formula has the
same split: the frontend previews cash out with sentiment
adjusted current odds, the program computes cash out from its
own odds, without sentiment, until option 1 lands. The 1 base
unit float versus integer difference already seen in cash out
testing is the same class of problem, and sentiment would make
it bigger, not smaller, which is why this is design only for now.

## 6. Frontend changes

### 6.1 Implemented now, preview only

- New file frontend/src/lib/houseOdds.ts, pure functions, no
  dependencies, same formula as section 2, same constants:
  sigma_hour 0.030, overround 1.05, inventory skew weight 0.35
  with a 50 USDC scale, min odds 1.01, max odds 50.00, tau floor
  30 seconds, revised 5 Dec 2026 in fix 2, from a 0.05 stake flow weight.
- App.tsx bet card shows live house odds beside the bet buttons,
  Yes 2.28x, No 1.64x, updating with the live price every 10 seconds
  and with time left every second. It also shows the potential payout
  for the entered amount, for example 5 USDC on Yes at 2.28x pays
  11.40 USDC if Yes wins.
- The display is labelled HOUSE ODDS, PREVIEW, and it says in plain
  text that odds are locked at bet time. The display must never
  claim a payout the program does not pay.
- The Yes and No stake percentages, pot, and the Claim button are
  untouched.

### 6.2 Still to do, when the program lands

- Show the payout pool balance live, from the chain.
- Show the liability remaining per market, so a bettor knows when
  a side is closed to new bets.
- Bet button shows the locked odds for that bet, and the
  confirmation notice repeats them, so the bettor has a record.
- When a side is capped by liability, disable that side's button
  with a plain reason, for example House limit reached on Yes.

## 7. Test plan

### 7.1 Unit vectors, odds formula, same vectors in Rust and TS

| Live P | Threshold T | Time left | Pot Yes/No | Expected Yes odds | Expected No odds |
|---|---|---|---|---|---|
| $65.71 | $66.00 | 30m | 0 / 0 | 2.28 | 1.64 |
| $64.68 | $66.00 | 12m 30s | 0 / 0 | 13.60 | 1.02 |
| $67.00 | $66.00 | 30m | 0 / 0 | 1.25 | 3.98 |
| $66.00 | $66.00 | 30m | 0 / 0 | 1.90 | 1.90 |
| $65.71 | $66.00 | 60s | 0 / 0 | 7.45 | 1.09 |
| $65.71 | $66.00 | 30m | 80 / 20 | 2.13 | 1.73 |

Tolerances: odds within 0.02, probabilities within 0.005. The
normal CDF approximation must be the same in both languages to
that tolerance, or the frontend and the program will disagree and
bettors will see one odd and be charged another.

### 7.2 Program tests, cargo test

- Odds at the boundary, P exactly T, p 0.5, odds 1.90 each.
- Odds floor and cap, near certain Yes gives 1.01, near certain No
  gives 50.00 on the other side.
- Liability cap, a bet that would push worst case loss over 20 USDC
  is rejected, a bet on the other side that reduces it is accepted.
- Locking, two bets at different times get different locked odds,
  and Claim pays each at its own locked odds.
- House profit, balanced book with 5 percent overround, house keeps
  the margin whichever side wins.
- House loss, one sided market goes the wrong way, loss is capped
  at 20 USDC per market.
- No winner, house mode, nobody bet Yes and Yes wins, house keeps
  every stake, no stuck pot, no refund owed.
- Cancelled, full refund from the pool.

### 7.3 End to end, devnet, after redeploy

1. Fund the pool, 100 USDC, verify the pool ATA balance on chain.
2. Create a house market, bet Yes and No from two wallets at
   different times, check the locked odds differ.
3. Resolve, claim both sides, check the winner is paid
   stake x locked odds from the pool, the loser gets 0, and the
   pool balance moves by exactly the net.
4. One sided market, bet only No, resolve Yes, check the house
   keeps the stakes and the pool grows.
5. Liability test, try to place a bet that would break the cap,
   check it is rejected with a plain reason.
6. No parimutuel market is created any more. The keeper creates
   house series only, and CreateMarket rejects any mode but 1.

### 7.4 Frontend tests

- Odds update when the live price ticks, and when the clock ticks.
- Odds at the last minute show the juicy side at 50.00 and the
  likely side at 1.01, with the preview label still visible.
- Payout preview maths, 5 USDC at 2.81x shows 14.05 USDC.
- No em dashes, no emojis, in any new file.

## 8. Fallback and revert

- This section was the v2 migration fallback as written on 4 Dec.
  On 5 Dec 2026 parimutuel was fully removed at Superfly's say
  so, so there is no revert to parimutuel series ids any more.
  The only revert now is to stop the keeper creating new markets;
  markets already open settle house odds, because their positions
  already locked odds, and the pool pays them. No market is ever
  switched mid flight.
- If the pool runs dry, PlaceBet stops accepting new bets by the
  liability cap, existing bets still pay, because their worst case
  was already reserved at bet time. A dry pool is a stop, not a
  default.

## 9. Approvals needed before building the program

1. Pool size, proposed 100 USDC, and funding, 5 faucet claims of
   Superfly must approve the amount and do, or approve, the faucet
   claims. No funds have been moved.
2. Limits in section 4, max bet 5 USDC, max liability 20 USDC per
   market, max stakes 100 USDC per market, last minute max bet
   1 USDC. Revised 4 Dec 2026 at Superfly's say so.
3. Volatility constant, sigma_hour 0.030 for SOL, and inventory
   skew weight 0.35 with a 50 USDC scale, revised 5 Dec 2026 in
   fix 2, from a 0.05 stake flow weight.
   ETH sigma_hour 0.010, added 5 Dec 2026 with ETH markets, step 6.
   BTC sigma_hour 0.008, added 5 Dec 2026 with BTC markets, step 6.
   These are tuning knobs, approve the starting values, expect
   them to change after the first real markets.
4. Redeploy, same program ID
   8zZ8mgcMB2dQt4dJPBxRNEoFxk9pCByC4vvjaDhQM1A2, same upgrade
   authority, the deploy wallet, after the program change is built
   and tested.
5. Push, to iamsuperfly/Agora main, Vercel auto deploys the frontend.

## 10. Open questions

- Should the payout pool be per market or one pool for all markets?
  This design uses one pool for all markets, simpler, and the
  4 x 20 USDC worst case maths in section 4 depends on it.
- Should odds be shown as decimal, 2.81x, or as implied probability,
  35 percent? This design shows decimal, SportyBet style, with the
  Yes/No stake percent kept alongside it for now, so the two are
  not confused.
- Should the keeper set the opening odds, or should the first bet
  set them? This design computes odds at bet time from the live
  price, so there is no opening odds to set, the first bettor gets
  the odds at that second.
