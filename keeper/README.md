# Agora recurring market keeper

Devnet only, no real money. Creates the next market in each duration
series and settles the previous one, so a user only picks a duration
and the market is already there.

## How it works

No program change was needed. The deployed program, 8zZ8mgcMB2dQt4dJPBxRNEoFxk9pCByC4vvjaDhQM1A2, already takes id, question, threshold and close time in CreateMarket. The keeper does the recurring part off chain.

Series, one per duration:
- 30m, 1800 seconds, base id 1000000
- 1h, 3600 seconds, base id 2000000
- 4h, 14400 seconds, base id 3000000
- 1d, 86400 seconds, base id 4000000

Id = base + floor(now / duration). Close = (epoch + 1) * duration, aligned to UTC epoch boundaries. Question = Will SOL close above $X in 30m / 1h / 4h / 1d? Threshold X = live SOL price from CoinGecko at creation, rounded to the nearest dollar.

The id is deterministic, so a second run can never create a duplicate: the keeper checks if the market account already exists and skips it. It also tries to resolve the previous epoch market if it is open, past close, and still inside the 10 minute settle window. Resolve failures are logged and ignored, the next pass tries again while the window is open. A market is only created if at least 10 minutes are left before its close, so a late first run skips that epoch instead of creating a market with only a few minutes to bet.

Order of work, 8 Dec 2026: two separate keepers, not one pass doing everything.
- Settle keeper: `node recurring.mjs --once --settle-only --shard=<name>`, runs at :00 and :30, ahead of anything else. It never creates markets. It settles every market that closed inside the 600 second program window. Sharded since 8 Dec 2026: five separate jobs, one per shard (house, crypto-a, crypto-b, stocks-a, stocks-b), run in parallel, each settling only its own markets. House is SOL, ETH, BTC only, smallest and fastest. The split is derived from the series base id, never from a fixed list of names. Without --shard the pass settles all shards in order, house first, for manual use. A shard pass that fires up to 5 minutes early waits until 2 seconds after the close, then settles, so an early cron fire settles nothing by accident.
- Create keeper: `node recurring.mjs --once --create-only`, runs every 5 minutes, offset 3 minutes after the half hour, so it never starts on a close. It creates the current markets, pre-creates the next 30m, 1h and 4h markets 5 minutes before close, and posts live prices. It never settles, so a create failure can never block a settle and a settle failure can never block a create: they run in separate processes on separate crons. The full pass (no flag) still runs both in order for manual use, but no cron runs it.
- Each keeper catches its own errors per market and retries every RPC call, so one fetch failure never kills a pass, the bug that killed the 21:16, 21:21 and 21:26 WAT passes three in a row.
- One shared-account rule: the create keeper never posts a live price in the first two minutes after a close, so a live price can never overwrite a close price the settle keeper is about to resolve against.
- The Vercel keeper is the same split in api/keeper.ts (?mode=settle&shard=house, ?mode=create), so the local and Vercel keepers are separate fallbacks for each other. Cron-job.org is the primary since Superfly decided 8 Dec 2026 21:43 WAT, with the local Muse crons as backup. BLOCKED until CRON_SECRET and DEPLOY_WALLET_SECRET are set in Vercel Production for agora-app; without them the Vercel endpoint returns 500 and cannot sign anything.

The keeper uses HELIUS_API_KEY from the environment or hidden_files/helius-rpc-url.txt when set, and falls back to the public devnet RPC without it. The Vercel API does not return sensitive env values, so there is no safe route to fetch the Helius key into this local keeper without typing it; do not paste a key into any file to work around it.

Creator is the deploy wallet, H9WXQz3gKVg2SPWRvyHYtwogVSRRh3tVvFkvLDey78J9. The keeper signs with hidden_files/agora-deploy-wallet.json, which is gitignored and never pushed. Never log that file, never share it.

## Cost

Each market costs rent for the market account plus the vault token account, about 0.005 SOL per market, paid from the deploy wallet. At full speed that is 48 markets a day for 30m, 24 for 1h, 6 for 4h, 1 for 1d, 79 a day, about 0.4 SOL a day in locked rent. For a demo, run it for a few hours only, or run only the 30m and 1h series. The Agora deploy wallet held about 9.46 SOL after the first program deploy on 8 Dec 2026, so about 1,800 markets of rent before it runs out at 0.005 SOL per market. Check the live balance before relying on it.

## Run

```
cd keeper
npm install
npm run dry
npm start
```

npm start runs one pass and exits. Schedule it every 5 minutes, for example with a cron that runs `cd ~/workspace/solana-prediction-market/keeper && npm start`. A 5 minute cadence means a new 30m market is created at most 5 minutes into its epoch, leaving at least 25 minutes to bet.

## Test

Dry run first, it prints what it would create and resolve, with no transactions. Then run once for real and check the market accounts on the devnet explorer. Betting needs devnet USDC in a bettor wallet, the deploy wallet has none, get it from the Circle devnet faucet.
