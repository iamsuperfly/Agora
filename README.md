# Agora, Solana Prediction Market

### Twenty tokenized equities, 30 minute Yes or No markets settling every half hour. Any asset CoinGecko knows becomes a market, which is the long tail this track is named after.

**A Yes or No USDC prediction market built on Solana, led by stocks.** Twenty tokenized equities, ranked by tokenized market cap on CoinGecko's RWA endpoint, run 30 minute markets that settle every half hour, next to the top 20 crypto. CoinGecko runs it: its ranking decides which assets get markets, with no hardcoded list. Pick 30m, 1h, 4h or 1d and bet on whether the top 20 crypto and the top 20 stocks close above the price they started at, at fixed odds locked when you bet. Or open the Long Tail tab and create pool markets on a Solana memecoin by pasting its contract address, with one leg per duration held in config. An automated keeper posts the CoinGecko close price and the program only accepts a price stamped inside close to close plus 300 seconds, so resolution is automated, with no human discretion over the result. No AMM. Markets keep recurring, the next one starts automatically when the last one closes.

[![Rust](https://img.shields.io/badge/Rust-1.100-000000?style=flat-square&logo=rust)](https://www.rust-lang.org/) [![Solana Devnet](https://img.shields.io/badge/Solana-Devnet-9945FF?style=flat-square&logo=solana)](https://explorer.solana.com/address/8zZ8mgcMB2dQt4dJPBxRNEoFxk9pCByC4vvjaDhQM1A2?cluster=devnet) [![USDC](https://img.shields.io/badge/USDC-Devnet-2775CA?style=flat-square)](https://www.circle.com/usdc) [![CoinGecko](https://img.shields.io/badge/Data-CoinGecko_API-8DC63F?style=flat-square)](https://www.coingecko.com/en/api) [![License](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

**Two deployed programs · CoinGecko prices · One slip · Cash out · Long Tail user markets · Mobile-ready**

Built for the **Long Tail Hackathon, Consumer Apps track**

### [Live app](https://agora-alpha-nine.vercel.app) · [Demo video](https://youtu.be/QruW-079VnA) · [Docs](https://agora-alpha-nine.vercel.app/docs) · [API docs](https://agora-alpha-nine.vercel.app/docs#api) · [Program on Solana Explorer](https://explorer.solana.com/address/8zZ8mgcMB2dQt4dJPBxRNEoFxk9pCByC4vvjaDhQM1A2?cluster=devnet) · [GitHub](https://github.com/iamsuperfly/Agora)

Data by CoinGecko API.

---

## Table of contents

- The 60-second pitch
- Screenshots
- How it works
- How Solana is used
- Program
- Market model
- How odds are priced
- The slip
- Cash out
- Long Tail, user-created markets
- How CoinGecko API is used
- Agora Market API
- Tech stack
- Quick start
- Environment variables
- Keeper setup
- Deploying your own program
- Hackathon alignment
- License

---

## The 60-second pitch

Twenty tokenized equities run 30 minute Yes or No markets on Agora, settling every half hour. Stocks are the best asset here: familiar names, a price anyone can check, and a fresh market every half hour. The twenty come from CoinGecko's RWA endpoint, ranked by tokenized market cap. CoinGecko runs it: its ranking decides which equities get markets, so when the ranking changes, the markets change with it. No hardcoded list.

Any asset CoinGecko knows becomes a market, which is the long tail this track is named after.

Prediction markets today list what the platform chooses. Short crypto markets exist, but only on assets a big platform picks, and they trade like order books. If your token is not listed, your market does not exist. Creating one yourself means finding liquidity, setting odds, and trusting someone to resolve it by hand.

Agora is built differently. It is a betting slip for prices.

Every day, the top 20 crypto and top 20 stocks come straight from CoinGecko. No hardcoded list. If a coin drops out, its replacement gets a market and the dropped asset rides along briefly so open markets settle cleanly. Markets open automatically, 30 minutes to 1 day: will it close above the price it started at, Yes or No.

1. **Tap Yes or No.** The pick goes on your slip, odds fixed when you bet, payout is stake times odds, capped at 1000 USDC.
2. **Place the slip.** One pick is a single, two or more is a multi. Build the slip without a wallet, connect one only to place. Cash out early if you change your mind.
3. **Claim.** An automated keeper posts the CoinGecko close price on chain, the program only accepts a price stamped inside close to close plus 300 seconds, and resolution is automated, with no human discretion over the result. Every market row shows the age of the price behind it, so you always know how fresh it is.

No liquidity hunt: Agora takes the other side of every bet, so a market works with one bettor, no AMM, no waiting for a counterparty.

Long Tail is the infrastructure for everything after the head. Paste a Solana memecoin contract address, Agora checks it against CoinGecko onchain data, creation requires the Agora recorder signature after the checks pass, you sign once, and Yes or No pool markets go live, one leg per duration held in config under duration tabs. Creators earn a share of each leg pool and risk nothing beyond the creation fee, charged once for the markets. If a market is still unresolved after close plus the grace window in config, anyone can void it and everyone gets a full refund.

Top 20 for the head. Long Tail for everything else. Solana makes it practical: fees are tiny and settlement is fast.

---

## Screenshots

Stocks come first, with CoinGecko's daily top 20 tokenized equities beside the top 20 crypto.

![Agora stocks markets](docs/screenshots/01-stocks.png)

Build one slip with up to seven picks, then share the whole position with one booking code.

![Agora slip and booking code](docs/screenshots/02-slip-booking-code.png)

Settlement follows the clock, using the CoinGecko price stamped at close.

![Agora settled markets](docs/screenshots/03-settlement.png)

Long Tail markets use Yes and No pools with shares that can be sold before close.

![Agora Long Tail markets](docs/screenshots/04-long-tail.png)

Data by CoinGecko API.

---

## How it works

| Step | What happens | Onchain? |
| --- | --- | --- |
| **Pick** | Choose 30m, 1h, 4h or 1d, then tap Yes or No on any of the 40 assets. The pick goes on your slip. One side per market only. | No, read only |
| **Place** | Place the slip. One pick places as a single bet, two or more place as one multi bet. You only connect a wallet at this step. | Yes, `PlaceBet` or `PlaceMultiBet` |
| **Cash out** | Cash out any open bet early for up to 0.95x your stake. The price must be fresh, and the slip reprices from the live price before it pays. | Yes, `CashOut` or `CashOutMulti` |
| **Resolve** | Anyone can settle it. An automated keeper posts the CoinGecko price at close on chain, and the program only accepts a price stamped inside close to close plus 300 seconds, so the keeper cannot pick a favourable price outside that window. The timestamp checked is on the price itself, not on when it is posted, so a close missed by the keeper can still settle late, up to 6 hours after close, and still uses the close price. The keeper is automated and signs the price post, it has no discretion over the result. Markets settle on chain shortly after close. | Yes, `Resolve` |
| **Claim** | Agora pays winners stake times their locked odds, capped at 1000 USDC. Losers get nothing back. If nobody bet on the winning side, the pool keeps every stake. | Yes, `Claim` |
| **Cancel** | If that price cannot be fetched, the market stays open until the grace deadline, then anyone can cancel after 7 days and every bettor gets a full refund by claiming. A bettor who does nothing keeps the refund waiting on their position, nothing is paid automatically, they claim it when they come back. | Yes, `CancelStale` |

If the close price cannot be fetched, the market stays open until the grace period ends.

---

## How Solana is used

Solana is where Agora's markets and money live, not just where a wallet connects.

- **Two native Rust programs on Solana devnet.** The main program runs the daily stock and crypto markets. The separate Long Tail program runs user-created token markets, so each market model can enforce its own rules.
- **Markets, positions, vaults, config and the house pool are Solana accounts.** Limits such as stake caps, payout caps, durations and pool rules are read from config accounts on chain.
- **Bets, multis, cash outs, settlement, claims and refunds are program instructions.** The main program recomputes odds on chain when a bet is placed, so a caller cannot submit their own odds.
- **Long Tail creation, pool bets, share sales, settlement, voids and claims run through the Long Tail program.** Creator rules, seed limits, sell pricing and refund rules are enforced on chain.
- **The keeper posts CoinGecko prices into Solana price accounts.** Settlement only accepts a price stamped inside the close window, so the result is checked by the program instead of trusted from the keeper.
- **Settlement uses devnet USDC.** Wallets sign through Phantom or Solflare, and every placed bet, cash out, settlement and claim can be checked on Solana Explorer.
- **Tiny fees and fast settlement make short markets practical.** A 30 minute market can open, take bets, close and settle without fees eating small stakes. No AMM is needed because Agora takes the other side of top 20 market bets and seeds Long Tail pools.

---

## Program

| | |
| --- | --- |
| **Address** | `8zZ8mgcMB2dQt4dJPBxRNEoFxk9pCByC4vvjaDhQM1A2` |
| **Chain** | Solana Devnet |
| **Verified** | Not Explorer verified yet. A verification upload was done on chain 8 Dec 2026 for an earlier build, and the program has been upgraded since, so the upload does not cover the build now live. This README does not claim the Explorer Verified badge. |
| **Config** | `D1uHXxFMw1fELVdaRPw2HQauX4YNcbJKMUtYugoow2ww`, limits live on chain, changeable without a redeploy |
| **House pool** | `84v3rQF92dcP6V57UShUWnce4ESPdQCFucRs5H3EYe5w`, the funded house pool |
| **Source** | `program/src/lib.rs` |
| **Long Tail program** | `AupCJcRQi26yVHebP2HnMxWxoyRMrvhuhUedRW4md3nL`, Solana Devnet, source in `program-tier2/src/lib.rs`, separate program so the main markets stay untouched |
| **Tests** | Main program `cargo test` in `program/`, 31 passed, 0 failed. Long Tail program `cargo test` in `program-tier2/`, 30 passed, 0 failed |

---

## Market model

- **40 assets**, the top 20 crypto by market cap plus the top 20 stocks by tokenized market cap, from CoinGecko. Stablecoins, wrapped tokens and staked tokens are filtered out of the crypto list.
- **The list locks once a day**, per Lagos day, in Supabase. If a coin drops out and another comes in, the new one gets a market, no code change, no redeploy. The dropped asset rides along briefly so markets already open can settle cleanly. The 24 hour period is only the list lock, not market duration.
- **4 durations per asset**, 30m, 1h, 4h and 1d. All 160 markets are live on chain.
- **Question**, will the asset close above the live price it started at in this duration? Price strictly above the opening price means Yes wins, otherwise No wins.
- **Limits**, from the config account on chain: payout cap 1000 USDC per slip, single max stake 20 USDC, multi max stake 50 USDC, multi up to 12 legs in the program. The frontend caps a slip at 7 picks, because 8 or more legs cannot fit in one Solana transaction. Aggregate cap 1500 USDC of promised payout per asset per side, summed across all four open durations of that asset. It caps liability owed, not stakes taken. On top of that, a global book cap: total promised payout across every open bet and slip is capped at 70 percent of the house pool balance, read live from the pool account, with the percent stored in the config account. A bet that would pass the cap is refused, so total promises can never outgrow the pool. The frontend makes a side unpickable once it is 95 percent full, 1425 USDC at the 1500 cap, with the plain text "Too many bets already on Yes for SOL". No owed or left USDC numbers are shown.

---

## How odds are priced

The price is lognormal around the live CoinGecko price. p_yes = Phi(ln(price / opening price) / sigma_tau), where sigma_tau = sigma_hourly x sqrt(tau / 3600) and tau is the seconds left, floored at 30 seconds. Sigma floors per asset class are held in the config account, BTC 120, ETH 150, SOL 450, other crypto 225, stocks 90 bps per hour, and effective sigma is the larger of the market stored sigma and its class floor. Wider sigma means a price tick moves odds less, so live odds stay calmer while the margin stays the same. Odds use fixed volatility per asset class, so the house carries the volatility risk: when real moves run hotter than sigma, odds were too generous and the house is short volatility. The stake, payout, aggregate and 70 percent global book caps limit that exposure.
Inventory skew moves the odds gently from the capped liability owed on each side, capped at a few probability points with the cap and scale held in the config account, so a pile on one side shortens the odds a little and a copied slip stays usable. Solvency rests on the book cap and aggregate cap, not on skew. The skew reads the aggregate book for the asset, summed across all four open markets of that asset, so a pile on across durations shortens the odds on every duration of that asset. The side Agora owes most on shortens. Slip odds update live until the bet is placed and lock only then. Confirm refuses only a massive odds shift, more than the config threshold, and shows the new odds instead of placing at odds the bettor never saw.
Overround is 5 percent. Odds are clamped 1.01x to 50.00x and locked on chain at bet time.
Payout is min(stake x locked odds, 1000 USDC). The program recomputes the odds, PlaceBet takes only side and amount, no odds argument, so no caller can set their own odds.

The site shows the implied probability next to every odds figure, for example 65% next to 1.46x, from the same odds the program locks.

---

## The slip

Everything is a slip. There is no single vs multi split.

- **Tap Yes or No** on any market and the pick goes straight on the slip. The odd itself is the button. Tap the pick again and it comes off, tap the other side and it swaps. One side per market only.
- **One pick** on the slip places as a single bet. **Two or more** place as one multi bet, with the combined odds. The stake limit follows the count, 20 USDC for one pick, 50 USDC for two or more, both capped by the 1000 USDC payout cap. A slip holds at most 7 picks.
- **A floating slip button** sits at the bottom right whenever the slip has picks. It shows the pick count and the combined odds, updating the moment a pick is added or removed. Tapping it opens the slip.
- **Book Bet** makes a code for the current slip, so you can share it and a friend can load the same picks.
- **You can build the slip without a wallet.** The site only asks you to connect a wallet when you place the bet. Cash out and My Bets still need a wallet, because they are about your own positions and payouts.

---

## Cash out

Cash out any open bet early. The Cash Out tab lists every open single and multi slip, not just the featured market, each with its own cash out action, and a just-placed bet reloads straight into that list. A single, or a multi with no leg won yet, pays up to 0.95x your stake: stake times locked odds divided by current odds times 0.95, capped at 0.95x stake, so you get the full 0.95x when the price has not moved against you, and less when it has. A multi with legs already won can pay more, up to 0.95x stake times the won legs combined odds.

The price must be fresh. The program requires the price to be at most 300 seconds old. Before a cash out, the site refreshes the live price first, and if the price is older than 120 seconds it asks the keeper to post a fresh CoinGecko price, then proceeds. If the refresh fails, cash out says so in plain words and you try again.

---

## Long Tail, user-created markets

Long Tail is market infrastructure for the assets after the head. The head is the top 20 crypto and top 20 stocks, led by tokenized equities. Long Tail is everything after that, because any asset CoinGecko knows becomes a market, which is the long tail this track is named after. Anyone can open markets on a Solana memecoin by pasting its contract address. The creator picks the token only, never the duration: Agora opens the full set of markets, one leg for each duration held in the program config and read live at creation, shown under the 30m, 1h, 4h and 1d duration tabs. Each leg has its own pool, close time and settlement, and the market page, betting and settlement work the same for every token. Creation is gated by the Agora recorder: after the safety checks pass, creation requires the Agora recorder signature, so markets cannot be created by calling the program directly and skipping the checks. Settlement is automated per leg, and if a leg is still unresolved after its close plus the grace window in config, anyone can void that leg and refunds open from the actual vault.

- **Create**, paste the contract address in the Long Tail tab. Agora checks the token, the Agora recorder signs after the checks pass, you sign once, the markets go live. The creator picks the token only, never the duration, and chooses nothing else: name, logo, live price, starting price and the leg durations all come from Agora and the program config, so a creator cannot rig their own markets.
- **Safety checks**, all from CoinGecko onchain data plus the mint account on chain: listed on CoinGecko, DEX liquidity at least 50,000 USD, 24 hour volume at least 10,000 USD, GT score at least 60, mint and freeze authority revoked. Live markets for one token at a time, so a token with live markets shows those markets instead of opening duplicates, and at most 3 live market groups per wallet. A token that fails gets plain reasons, with the numbers.
- **Question and duration tabs**, the 30m, 1h, 4h and 1d tabs switch between the legs of the markets. Every leg asks the same question at its own close: will the price close above the starting price? Yes means up, No means down. The starting price is a fresh CoinGecko price fetched when the markets are prepared, stored on every leg with its exact timestamp (`start_price_ts` in the create args, in `reserved[0..8]` on the market). A start price over 300 seconds old is refused at prepare.
- **Calendar closes**, each leg closes at the next UTC calendar boundary for its nominal duration: 30m legs on the half hour, 1h legs on the hour, 4h legs every four hours, 1d legs at UTC midnight. If under 300 seconds remains to that boundary at creation, the leg rolls to the following boundary. The duration label is the boundary spacing, so a leg can run shorter than its label, or a little longer after a roll. The exact close time is shown on the leg and returned as the expected aligned `closeTs` per leg at prepare, with `startPriceTs` for the markets.
- **24 hour public window**, markets are public in the Long Tail tab and the Market API for 24 hours from the earliest leg creation, closed legs inside the window included. After that they leave the public list completely, even if a leg is still open or a payout is unclaimed. The profile reads every recorded market with no time cut, so positions, claims and creator fees stay reachable there after the window ends.
- **Shares**, Yes and No are shown as shares, not fixed odds. Shares are payout units from your stake share of your side. The percent on each side is its pool split, not a sell price. What a winning share pays depends on the final pool, so the payout moves until the leg closes.
- **Seed cap**, total outstanding house seed across every open Long Tail leg is capped at a percent of total seed capital (seed vault balance plus outstanding seed), with the percent and outstanding total held in the Long Tail config account and the vault balance read live. A creation that would pass the cap is refused on chain, so seeded exposure can never outgrow the seed pool. Bettor stakes fund their own pool promises, house exposure is the seed. The outstanding total drops as legs resolve or void.
- **Pool**, the house seeds every leg equally, half Yes, half No, so no leg pool is ever empty. The seed per leg is read live from the program config, enforced on chain and changeable without a redeploy, never hardcoded and never chosen by the caller. Bettors add 1 to 50 USDC per bet, repeat bets and both sides allowed, no multi. Winners split the leg pool after the pool fee, with the Agora share and the creator share taken from that leg pool. The creator share is paid automatically to the creator wallet as each leg resolves, so creator fees aggregate across the legs of the markets. There is nothing for a creator to claim.
- **Sell shares**, a bettor can sell part or all of a Yes or No position back to the leg pool before close, from My Long Tail bets in the profile. The sell price per share comes from live win chance: live CoinGecko price against the starting price, time left, and the volatility and sell fee in config. It can differ a lot from the pool split percent, and the quote shows both. Sell profit above stake is capped by the house seed buffer, so other bets stay refundable on a void. The program tracks the sell residual, vault minus remaining stakes, in the market account. Resolve settles from the actual vault: fees are 2 percent of the smaller of remaining stakes and the vault, winners split the rest, so no sell surplus strands and no shortfall races claims. A void records the actual vault: surplus splits over remaining holders, a shortfall is absorbed by the house seed after bettor refunds. The creator cannot sell and the house seed can never be sold. Every sell is documented in Supabase in `long_tail_sells`: the quote is written when the sell is prepared, with exact shares, live price, win chance and fee, then confirmed from the landed transaction with the real payout and signature. Profile shows the sell history under My Long Tail bets, so a full sell that leaves a zero position still shows there with shares sold, stake, payout, sell price and the transaction link. Sells placed before the table existed backfill from chain when the profile loads.
- **Creator rules**, the creation fee is charged once for the markets, not once per leg, and its amount is read live from the program config, enforced on chain and changeable without a redeploy, never hardcoded and never chosen by the caller. The creator cannot bet on any leg of their own markets, blocked on chain.
- **Settlement**, the keeper settles each leg at its own calendar boundary close, on the CoinGecko price stamped at that close, so a markets resolve leg by leg. Settlement is close stamped: the exact timestamp of the settlement price is stored on the leg in `reserved[8..16]` as `close_price_ts`, next to the start price timestamp, so anyone can check which price opened the leg and which price closed it. If a leg is still unresolved after its close plus the grace window in config, anyone can void that leg and refunds open from the actual vault, bettors first, house seed absorbs any sell shortfall. If the token rugs, liquidity collapses or the price feed dies, the affected leg voids and refunds open from the actual vault, while the other legs keep running to their own close.
- **My Long Tail**, the profile section for creators: total earned from creator fees, aggregated across every leg and every market group, as the headline number, and every created market group with each leg, its pool, status and fee, projected while live, exact once resolved. The live market group count is shown out of 3. My Long Tail bets is the bettor side of the profile. Both read every recorded market, so a claim or a fee record is still there after the markets leave the public list at 24 hours.

---

## How CoinGecko API is used

CoinGecko API data runs Agora.

- **Ranking**, Top 20 crypto comes from `GET /coins/markets`, market cap order, stablecoins and wrapped or staked tokens filtered out client side. Top 20 stocks come from `GET /rwas/markets` with `asset_type=stock`, ranked by tokenized market cap, which the API returns. The list locks once a day, per Lagos day, in Supabase.
- **Open price**, the CoinGecko price when the market opens.
- **Close price**, the CoinGecko price at the close time. The keeper posts that price on chain, and the program settles on it.
- **Live prices**, the keeper posts a fresh CoinGecko price for all 40 assets every 1 minute, so the odds you see are at most about a minute old. Live prices in the app come from CoinGecko through the server side API, never with the key in the browser.
- **Long Tail checks**, live. Creating a user market runs the token through CoinGecko onchain data: listed on CoinGecko, DEX liquidity, 24 hour volume and GT score, plus mint and freeze authority read from the mint account on chain. The start price is fetched fresh at prepare through CoinGecko `simple/price` with `include_last_updated_at` for the token CoinGecko id where possible, so the price and its exact timestamp come from the same reply, and a price over 300 seconds old is refused. Where that route has no usable price, a fresh onchain price is stamped with the server fetch time the recorder attests. The close price for a Long Tail market is the CoinGecko price stamped at its calendar boundary close, same as the top 20 markets.

Data by CoinGecko API, on every screen that shows CoinGecko data.

---

## Agora Market API

Agora is market infrastructure, so the markets are readable by other builders, not only by this site. The Agora Market API is a free, read only REST API over the same markets, pools and prices the site shows. Nothing in it moves money: betting and market creation still happen with a wallet signature, and Long Tail creation still needs the Agora recorder signature after the safety checks pass.

Base URL: `https://regcmnrlrohjnwquatgd.supabase.co/functions/v1/agora-api/api/v1`

| Endpoint | What it returns |
| --- | --- |
| `GET /api/v1` | Endpoint index, no key needed |
| `POST /api/v1/keys` | Free API key for a signed wallet |
| `GET /api/v1/prices` | Live prices, top 20 crypto and top 20 stocks from the daily lock |
| `GET /api/v1/markets` | Top 20 markets with live odds. Filters: `asset_class=stocks\|crypto`, `asset=NVDA`, `duration=30m\|1h\|4h\|1d` |
| `GET /api/v1/markets/{id}` | One top 20 market, current, settled or older |
| `GET /api/v1/long-tail` | Long Tail markets with legs, pools and pool split percents, public for 24 hours from creation. Legs carry `createdTs`, `startPriceTs` and `closePriceTs`. Filter: `status=open\|closed` |
| `GET /api/v1/long-tail/{id}` | Markets for one token by id, or by any leg market id, inside the 24 hour public window |
| `GET /api/v1/settled` | Settled top 20 results, newest close first, stakes and bet counts |
| `GET /api/v1/booking/{code}` | A booking code slip: locked odds, live odds, finished legs marked with their result |
| `POST /api/v1/long-tail/check` | Token safety checks for `{ mint, creator? }`, the same checks market creation runs |

Odds in `/markets` and `/booking` price from the posted on-chain price and the aggregate book, the same inputs the site slip reprices from, so API odds and site odds agree. Odds update live and lock only when a bet is placed. Long Tail pool split percents are the side pool over the whole pool and move until each leg closes, so a payout is never a fixed amount. Long Tail follows the public window in the API too: markets are returned for 24 hours from its earliest leg creation, closed legs inside the window included, then it is gone from `/long-tail` even if a leg is open or unclaimed, and claims stay in the profile. Each leg carries `createdTs`, `startPriceTs` and `closePriceTs` where the market account has them, each market group carries `visibleUntilTs`, and leg closes are UTC calendar boundaries for the nominal duration, rolling one boundary when under 300 seconds remained at creation. Data by CoinGecko API, markets and pools read from Solana devnet.

### Keys and rate limit

Every endpoint except the index and key issuance needs an `X-Agora-Key` header. Keys are free and read only. Sign this message with your wallet and post it:

```
Agora API key
Wallet: <your wallet address>
Time: <unix seconds>
```

```
curl -X POST https://regcmnrlrohjnwquatgd.supabase.co/functions/v1/agora-api/api/v1/keys \
  -H 'content-type: application/json' \
  -d '{"wallet":"<wallet>","message":"Agora API key\nWallet: <wallet>\nTime: <unix seconds>","signature":"<base64 signature>"}'
```

The reply carries your personal `apiKey`. Keep it in your own code as the `AGORA_API_KEY` environment variable, never in a public page or repo. An early public test key was used while the API was being tested, it is now retired and stale, and it no longer works: calls with it return `401`. The docs page try buttons run fixed demo calls through the server, so browser testing needs no key in the page.

Rate limit is 120 requests a minute per key, 10 a minute on `POST /api/v1/long-tail/check` because each check spends CoinGecko quota. Responses carry `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset`. Live prices are cached 60 seconds and market lists 15 seconds server side, so callers share upstream calls instead of burning quota. Errors are plain JSON: `{ "ok": false, "code": "missing_or_bad_key", "error": "..." }`.

### Examples

curl, stock markets settling every half hour:

```
curl -H "X-Agora-Key: $AGORA_API_KEY" \
  'https://regcmnrlrohjnwquatgd.supabase.co/functions/v1/agora-api/api/v1/markets?asset_class=stocks&duration=30m'
```

JavaScript, Long Tail markets and pools:

```js
const res = await fetch('https://regcmnrlrohjnwquatgd.supabase.co/functions/v1/agora-api/api/v1/long-tail?status=open', {
  headers: { 'X-Agora-Key': process.env.AGORA_API_KEY },
});
const { markets } = await res.json();
for (const s of markets) {
  for (const leg of s.legs) {
    console.log(s.symbol, leg.duration, leg.yesPoolPercent + '%', leg.yesPoolUsdc, leg.noPoolUsdc);
  }
}
```

Python, check a token before creating markets on the site:

```python
import os, requests

res = requests.post(
    'https://regcmnrlrohjnwquatgd.supabase.co/functions/v1/agora-api/api/v1/long-tail/check',
    headers={'X-Agora-Key': os.environ['AGORA_API_KEY']},
    json={'mint': 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm'},
)
print(res.json())
```

Every API route runs in one Supabase Edge Function, `agora-api`, from `supabase/functions/agora-api/`. The site stays on Vercel as static files, so Vercel serves no API calls. The full API base is `https://regcmnrlrohjnwquatgd.supabase.co/functions/v1/agora-api`, and Market API paths sit under `https://regcmnrlrohjnwquatgd.supabase.co/functions/v1/agora-api/api/v1`.

---

## Tech stack

- **Smart contracts**, Native Rust, no Anchor, two programs on Solana Devnet: main markets in `program/`, Long Tail in `program-tier2/`
- **Frontend**, React 19 + Vite + TypeScript
- **Onchain**, @solana/web3.js, Phantom and Solflare via wallet adapter, devnet only
- **Oracle**, CoinGecko API, keeper posted close price, snapshot settlement with a 6 hour late window
- **Keeper**, Node, creates markets, posts live prices, settles closes, and settles recorded Long Tail markets. The Long Tail API endpoints live in `supabase/functions/agora-api/routes/tier2.ts`, routed by an `action` parameter
- **Storage**, Supabase, Top 20 locks, profiles, bets, share codes, user-created markets
- **Mobile**, bottom navigation with Home, Long Tail, Open Bets and Profile, slip count badge on the floating slip button, wallet button top right beside the logo
- **Deploy**, Vercel for the static site, Supabase Edge Functions for every API route

---

## Quick start

```
git clone https://github.com/iamsuperfly/Agora.git
cd Agora
cd frontend
npm install
npm run dev
```

Open `http://localhost:5173`.

You need in your wallet:

1. Devnet SOL for fees: https://faucet.solana.com (pick Devnet).
2. Devnet USDC to bet: https://faucet.circle.com (pick USDC, Solana Devnet).

---

## Environment variables

Copy `.env.example` to `.env` and fill in your own values. Never commit `.env`, never commit a real key.

```
AGORA_API_BASE=https://regcmnrlrohjnwquatgd.supabase.co/functions/v1/agora-api
SUPABASE_URL=https://YOUR_AGORA_SUPABASE_PROJECT.supabase.co
AGORA_SERVICE_ROLE_KEY=YOUR_SUPABASE_SERVICE_ROLE_KEY
HELIUS_API_KEY=YOUR_HELIUS_API_KEY
COINGECKO_API_KEY=YOUR_COINGECKO_API_KEY
CRON_SECRET=YOUR_CRON_SECRET
DEPLOY_WALLET_SECRET=YOUR_DEPLOY_WALLET_SECRET
```

The CoinGecko API key is server side only, in `COINGECKO_API_KEY`. Never in the browser. The frontend needs only two public values, in `frontend/.env`:

```
VITE_RPC_URL=https://api.devnet.solana.com
VITE_PROGRAM_ID=8zZ8mgcMB2dQt4dJPBxRNEoFxk9pCByC4vvjaDhQM1A2
```

For the API: add the server side keys as Supabase Edge Function secrets, then deploy `supabase/functions/agora-api`. Vercel only serves the static frontend and needs no API secrets.

Other verified constants, hardcoded in code, not env:

- Devnet USDC mint: `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`, 6 decimals
- House pool: `84v3rQF92dcP6V57UShUWnce4ESPdQCFucRs5H3EYe5w`

---

## Keeper setup

The keeper creates the next market in each market group, posts live prices, and settles the previous ones. It runs one pass and exits, schedule it on a timer.

```
cd keeper
npm install
npm start
```

It signs with `hidden_files/agora-wallet.json`, the deploy wallet. Never commit that file, it is in `.gitignore`. Market creation costs about 0.00197 SOL rent per market, which is never reclaimed, because the program has no close instruction. Posting a live price costs 5000 lamports per asset.

The keeper runs as separate passes: create-only, prices-only, and settle-only in shards. A second keeper, `keeper/tier2-keeper.mjs`, settles recorded Long Tail markets at close, voids markets whose token rugged or whose price feed died, and claims the house seed share back. The Edge keeper route at `https://regcmnrlrohjnwquatgd.supabase.co/functions/v1/agora-api/api/keeper` runs the same main market passes, with `CRON_SECRET` in the Authorization header. The local keeper stays primary.

---

## Deploying your own program

```
# 1. Point the CLI at devnet and make sure you have devnet SOL
solana config set --url https://api.devnet.solana.com
solana airdrop 2

# 2. Build the program (from this folder)
cd program
cargo build-sbf

# 3. Deploy with the write-buffer route, never a full program deploy.
# Write the buffer first, verify it, then deploy from the buffer.
solana program write-buffer --use-rpc --max-sign-attempts 20 --with-compute-unit-price 5000 target/deploy/agora.so
solana program deploy --buffer <buffer-address> --program-id keypair.json

# 4. Check it
solana program show 8zZ8mgcMB2dQt4dJPBxRNEoFxk9pCByC4vvjaDhQM1A2
```

The program is deployed upgradeable by default, the wallet you deploy from stays the upgrade authority. Keep `program/keypair.json` safe, anyone with it can upgrade the program. Never push it, it is in `.gitignore`.

---

## Hackathon alignment

| Requirement | Status |
| --- | --- |
| Prediction market on Solana | Agora, native Rust program, devnet |
| Real product people would use | Pick a time, bet, cash out, claim, markets keep recurring |
| Working end to end demo | Program deployed, 160 markets live on devnet, frontend builds |
| Reason it belongs on Solana | Tiny fees, fast settlement, no liquidity needed |
| CoinGecko data at work | Top 20 ranking, open and close prices, live prices, Long Tail token safety checks, all from CoinGecko API |
| Long Tail | User-created Solana memecoin markets live, safety checked with CoinGecko onchain data, creators earn a share of each leg pool, market legs under duration tabs |
| Market infrastructure | Agora Market API, free read only REST API with wallet issued keys: prices, top 20 markets and live odds, Long Tail markets and pools, settled results, booking codes, token safety checks |
| Built during the hackathon | Built 7 to 15 Dec 2026, inside the hackathon window |
| Public repo | https://github.com/iamsuperfly/Agora |
| Live demo | Live: https://agora-alpha-nine.vercel.app |
| Demo video | [Watch on YouTube](https://youtu.be/QruW-079VnA), 2 minutes 56 seconds |
| Submission | Submitted 13 Dec 2026, Long Tail Consumer Apps track. Final thread: https://x.com/iamsuperflly/status/2132185031565066704 |

---

## License

MIT
