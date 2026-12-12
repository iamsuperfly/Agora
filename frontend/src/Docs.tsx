import { apiUrl } from './lib/api';
import { useEffect, useState } from 'react';
import { AGORA_LOGO_URL } from './lib/logo';
import { useWallet } from '@solana/wallet-adapter-react';
import { useWalletModal } from '@solana/wallet-adapter-react-ui';

// Agora docs, 12 Dec 2026. One clean page at /docs, Gloam style:
// a sticky sidebar on desktop, a scrolling section bar on mobile,
// plain language, facts taken from the live product and README.
// Amounts held in program config (Long Tail seed, creation fee)
// are never written here as fixed numbers: the docs say where the
// live value is read from, and the create flow shows the exact
// amount at the check step.

const SECTIONS = [
  ['overview', 'Overview'],
  ['quickstart', 'Quickstart'],
  ['markets', 'Markets'],
  ['long-tail', 'Long Tail'],
  ['settlement', 'Settlement'],
  ['api', 'API'],
  ['programs', 'Programs'],
  ['faq', 'FAQ'],
] as const;

const ENDPOINTS: Array<[string, string]> = [
  ['GET /api/v1', 'Endpoint index. No key needed.'],
  ['POST /api/v1/keys', 'Free API key for a signed wallet.'],
  ['GET /api/v1/prices', 'Live prices, top 20 crypto and top 20 stocks from the daily lock.'],
  ['GET /api/v1/markets', 'Tier 1 markets with live odds. Filters: asset_class=stocks|crypto, asset=NVDA, duration=30m|1h|4h|1d.'],
  ['GET /api/v1/markets/{id}', 'One Tier 1 market, current, settled or older.'],
  ['GET /api/v1/long-tail', 'Long Tail series with legs, pools and share cent prices, public for 24 hours from series creation. Legs carry createdTs, startPriceTs and closePriceTs. Filter: status=open|closed.'],
  ['GET /api/v1/long-tail/{id}', 'One series by series id, or by any leg market id, inside the 24 hour public window.'],
  ['GET /api/v1/settled', 'Settled Tier 1 results, markets with bets first, stakes and bet counts.'],
  ['GET /api/v1/booking/{code}', 'A booking code slip: locked odds, live odds, finished legs marked with their result.'],
  ['POST /api/v1/long-tail/check', 'Token safety checks for { mint, creator? }, the same checks series creation runs.'],
];

// Browser try buttons use fixed server side demo calls. No API key
// is embedded in this page: the old public test key was retired and
// blocked, and personal keys belong in your own code headers only.
const TRY_CALLS: Array<[string, string, string]> = [
  ['Prices', '/api/v1/demo/prices', 'GET /api/v1/prices'],
  ['Stock markets', '/api/v1/demo/markets', 'GET /api/v1/markets?asset_class=stocks&duration=30m'],
  ['Long Tail', '/api/v1/demo/long-tail', 'GET /api/v1/long-tail?status=open'],
  ['Settled', '/api/v1/demo/settled', 'GET /api/v1/settled'],
];

function TryIt() {
  const [active, setActive] = useState('');
  const [output, setOutput] = useState('');
  const [loading, setLoading] = useState(false);

  async function run(label: string, path: string, shownPath: string) {
    setActive(label);
    setLoading(true);
    setOutput('');
    try {
      const res = await fetch(apiUrl(path));
      const body = await res.json();
      const text = JSON.stringify(body, null, 2);
      setOutput(
        `${shownPath}\nStatus ${res.status}\n\n` +
          (text.length > 4000 ? text.slice(0, 4000) + '\n... trimmed, the full reply is longer' : text),
      );
    } catch {
      setOutput(`${shownPath}\nThe call did not go through. Check your connection and tap again.`);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="docs-try">
      <div className="docs-try-buttons">
        {TRY_CALLS.map(([label, path, shownPath]) => (
          <button
            key={label}
            type="button"
            className={active === label ? 'active' : ''}
            disabled={loading}
            onClick={() => run(label, path, shownPath)}
          >
            {loading && active === label ? 'Loading' : `Try ${label.toLowerCase()}`}
          </button>
        ))}
      </div>
      {output && <pre className="docs-try-output">{output}</pre>}
    </div>
  );
}

function GetApiKey() {
  const { publicKey, signMessage, connected } = useWallet();
  const { setVisible } = useWalletModal();
  const [apiKey, setApiKey] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  async function issue() {
    if (!connected || !publicKey) {
      setStatus('Connect your wallet first, then tap Get my API key again.');
      setVisible(true);
      return;
    }
    if (!signMessage) {
      setStatus('This wallet cannot sign messages here. Try Phantom or Solflare.');
      return;
    }
    setBusy(true);
    setCopied(false);
    setStatus('Sign the message in your wallet. It moves no money and costs no fee.');
    try {
      const wallet = publicKey.toBase58();
      const message = `Agora API key\nWallet: ${wallet}\nTime: ${Math.floor(Date.now() / 1000)}`;
      const signed = await signMessage(new TextEncoder().encode(message));
      const signature = btoa(String.fromCharCode(...signed));
      const res = await fetch(apiUrl('/api/v1/keys'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ wallet, message, signature }),
      });
      const body = await res.json();
      if (!res.ok || !body.apiKey) throw new Error(body.error || 'Key issuance failed');
      setApiKey(body.apiKey);
      setStatus('Your personal read only API key is ready. Copy it into your own code as AGORA_API_KEY.');
    } catch (e) {
      setStatus(e instanceof Error ? e.message : 'Key issuance failed. Try again.');
    } finally {
      setBusy(false);
    }
  }

  async function copyKey() {
    await navigator.clipboard.writeText(apiKey);
    setCopied(true);
  }

  return (
    <div className="docs-key-box">
      <ol>
        <li>Tap <b>Get my API key</b>. If no wallet is connected, the wallet picker opens.</li>
        <li>Connect Phantom or Solflare, then tap the button again.</li>
        <li>Sign the plain message in your wallet. No transaction, no fee, no money moves.</li>
        <li>Copy the key shown here and send it as the <code>X-Agora-Key</code> header.</li>
      </ol>
      <button type="button" className="docs-key-button" onClick={issue} disabled={busy}>
        {busy ? 'Waiting for signature' : connected ? 'Get my API key' : 'Connect wallet and get my API key'}
      </button>
      {publicKey && <p className="docs-key-wallet">Connected wallet: <code>{publicKey.toBase58()}</code></p>}
      {status && <p role="status">{status}</p>}
      {apiKey && (
        <div className="docs-key-result">
          <code>{apiKey}</code>
          <button type="button" onClick={copyKey}>{copied ? 'Copied' : 'Copy key'}</button>
        </div>
      )}
    </div>
  );
}

export default function Docs() {
  useEffect(() => {
    document.title = 'Agora docs';
    const id = window.location.hash.replace('#', '');
    if (id) {
      const el = document.getElementById(id);
      if (el) {
        requestAnimationFrame(() => requestAnimationFrame(() => {
          window.scrollTo(0, Math.max(0, el.getBoundingClientRect().top + window.scrollY - 64));
        }));
      }
    }
  }, []);

  return (
    <div className="page docs-page">
      <header className="topbar">
        <a className="brand" href="/">
          <img src={AGORA_LOGO_URL} alt="Agora logo" width="32" height="32" />
          <span><strong>AGORA</strong><small>Solana prediction market</small></span>
        </a>
        <a className="profile-top-btn" href="/">Open the app</a>
      </header>

      <div className="docs-layout">
        <nav className="docs-nav" aria-label="Docs sections">
          <p className="docs-nav-title">Docs</p>
          {SECTIONS.map(([id, label]) => (
            <a key={id} href={`#${id}`}>{label}</a>
          ))}
          <a className="docs-nav-api" href="#api">Get an API key</a>
        </nav>

        <main className="docs-main">
          <section id="overview" className="docs-section">
            <h1>Agora docs</h1>
            <p className="docs-lede">
              Agora is a Yes or No USDC prediction market on Solana, led by stocks. Twenty tokenized
              equities run 30 minute markets that settle every half hour, next to the top 20 crypto.
              Any asset CoinGecko knows becomes a market: that is the long tail this product is built for.
            </p>
            <p>
              The twenty stocks and twenty crypto come straight from CoinGecko every day, ranked by
              market cap, with no hardcoded list. If an asset drops out of the top 20, the asset that replaces it gets a market. A dropped asset rides along briefly so markets already open can settle cleanly. Markets open automatically at four
              durations, 30m, 1h, 4h and 1d: will the price close above the price it started at, Yes or No.
            </p>
            <p>
              Agora takes the other side of every Tier 1 bet, so a market works with one bettor. No AMM,
              no order book, no waiting for a counterparty. Long Tail is the other half: anyone can open
              a pool market series on a Solana memecoin by pasting its contract address, after safety
              checks run on CoinGecko onchain data.
            </p>
            <p>Data by CoinGecko API. Markets, pools and payouts live on Solana devnet.</p>
          </section>

          <section id="quickstart" className="docs-section">
            <h2>Quickstart</h2>
            <ol>
              <li><b>Open the app.</b> Stocks load first, then Crypto, then Long Tail. Pick a duration: 30m, 1h, 4h or 1d.</li>
              <li><b>Tap Yes or No.</b> The pick goes on your slip. One pick is a single, two or more is a multi with combined odds. You can build the slip with no wallet connected.</li>
              <li><b>Place the slip.</b> Connect a wallet only at this step. Odds update live while you build and lock on chain when the bet is placed. Payout is stake times locked odds, capped at 1000 USDC.</li>
              <li><b>Share it.</b> Book Bet makes a booking code for the slip. Anyone who loads the code gets the same picks at the live odds, with finished legs marked.</li>
              <li><b>Cash out or claim.</b> Cash out any open bet early, or wait for close. Winners claim stake times locked odds after settlement.</li>
            </ol>
            <p>
              You need devnet SOL for fees and devnet USDC to bet. Both are free from the Solana and
              Circle faucets.
            </p>
          </section>

          <section id="markets" className="docs-section">
            <h2>Markets</h2>
            <p>
              Every Tier 1 market asks one question: will this asset close above the live price it
              started at? Price strictly above the opening price means Yes wins, otherwise No wins.
              The list locks once a day per Lagos day: that 24 hour period is only the list lock, not
              a market duration.
            </p>
            <h3>Odds</h3>
            <p>
              Odds price from the live CoinGecko price, the opening price and the time left, with a
              volatility floor per asset class held in the program config. Live odds update on the slip
              until the bet is placed, then they lock. Confirm refuses only a massive odds shift and
              shows the new odds instead of placing at odds you never saw. A pile of bets on one side
              shortens that side a little, so a copied slip stays usable.
            </p>
            <h3>Limits and caps</h3>
            <ul>
              <li>Single max stake 20 USDC, multi max stake 50 USDC, payout cap 1000 USDC per slip.</li>
              <li>A slip holds at most 7 picks in the app, because 8 or more legs cannot fit in one Solana transaction.</li>
              <li>Aggregate cap 1500 USDC of promised payout per asset per side, summed across all four open durations. It is a liability cap, not a stake cap. A side stops being pickable at 95 percent full.</li>
              <li>Global book cap: total promised payout across every open bet is capped at 70 percent of the house pool balance, read live from the pool account, with the percent held in config. A bet that would pass the cap is refused, so total promises can never outgrow the pool.</li>
            </ul>
            <p>The stake, payout, aggregate and book cap limits live in the config account on chain and can change without a redeploy. The 7 pick slip limit is an app limit.</p>
            <h3>Cash out</h3>
            <p>
              Cash out any open bet early. A single, or a multi with no leg won yet, pays up to 0.95x your stake. The payout follows the live price: you get the full 0.95x when the price has not moved against you, and less when it has. A multi with legs already won can pay more, up to 0.95x stake times the won legs combined odds. The price must be fresh, and every market row shows the age of the
              price behind it, green when fresh, red when stale.
            </p>
          </section>

          <section id="long-tail" className="docs-section">
            <h2>Long Tail</h2>
            <p>
              Long Tail is market infrastructure for the assets after the head. Paste a Solana memecoin
              contract address, Agora checks it, you sign once, and a Yes or No pool market series goes
              live: one leg per duration held in the program config, shown under the 30m, 1h, 4h and 1d
              tabs. The creator picks the token only, never the duration, and chooses nothing else.
              Name, logo, live price, starting price and leg durations all come from Agora and the
              config, so a creator cannot rig their own series.
            </p>
            <h3>Calendar closes and the 24 hour window</h3>
            <p>
              Each leg closes at the next UTC calendar boundary for its nominal
              duration: 30m legs on the half hour, 1h legs on the hour, 4h legs
              every four hours, 1d legs at UTC midnight. If under 5 minutes
              remains to that boundary when the series is created, the leg rolls
              to the following boundary instead. The duration label is the
              boundary spacing, so a leg can run shorter than its label, or a
              little longer after a roll. The exact close time on the leg is what
              counts, and it is shown before you bet.
            </p>
            <p>
              The starting price is a fresh CoinGecko price fetched when the
              series is prepared, stored on every leg with its exact timestamp.
              A price over 5 minutes old is refused, so a series never opens on a
              stale start. Settlement is close stamped the same way: the result
              uses the CoinGecko price stamped at the close, and that timestamp
              is stored on the leg next to the close price.
            </p>
            <p>
              A series is public in the Long Tail tab and the Market API for 24
              hours from its earliest leg creation. After that it leaves the
              public list completely, even if a leg is still open or a payout is
              unclaimed. Nothing is lost: My Long Tail bets in your profile keeps
              every position, so you can still sell before close and claim after
              it, and My Long Tail keeps created series and creator fees.
            </p>
            <h3>Safety checks</h3>
            <ul>
              <li>Listed on CoinGecko.</li>
              <li>DEX liquidity at least 50,000 USD and 24 hour volume at least 10,000 USD.</li>
              <li>GT score at least 60.</li>
              <li>Mint and freeze authority revoked, read from the mint account on chain.</li>
              <li>One live series per token, and at most 3 live series per wallet.</li>
            </ul>
            <p>
              A token that fails gets plain reasons with the numbers. Creation also needs the Agora
              recorder signature after the checks pass, so a series cannot be created by calling the
              program directly and skipping the checks.
            </p>
            <h3>Shares and pools</h3>
            <p>
              Yes and No are shown as shares with cent prices, not fixed odds. The cent price of each
              side is its pool over the whole leg pool, and it moves as money enters. What a winning
              share pays depends on the final pool split, so the payout moves until the leg closes and
              is never a fixed amount. Screens show shares, the cent price, and the payout if it closed
              now, labelled as moving until close.
            </p>
            <p>
              The house seeds every leg equally, half Yes, half No, so no leg pool is ever empty. The
              seed per leg is read live from the program config, enforced on chain and changeable
              without a redeploy. Total outstanding house seed across every open leg is capped at a
              percent of total seed capital held in config, and a creation that would pass the cap is
              refused on chain.
            </p>
            <p>
              Bets are 1 to 50 USDC, repeat bets and both sides allowed, no multi. Winners
              split the leg pool after a 2 percent pool fee: 1.5 percent to Agora, 0.5 percent to the
              creator, paid automatically to the creator wallet as each leg resolves. There is nothing
              for a creator to claim, and the creator cannot bet on any leg of their own series, blocked
              on chain.
            </p>
            <h3>Sell shares</h3>
            <p>
              A bettor can sell part or all of a Yes or No position back to the leg pool before
              close, from My Long Tail bets in the profile. The sell is priced on chain from the
              live CoinGecko price against the starting price, the time left, and the volatility
              and sell fee held in the program config, so a side that is losing near close sells
              for little and a side that is winning sells near its payout if it closed now. The
              quote shows the payout and a minimum payout before you sign, and it expires quickly.
              The burned stake leaves your position and the side total, the payout leaves the
              vault, and the sell fee stays in the pool for the remaining bettors. The creator
              holds no position and cannot sell, and the house seed can never be sold. A void leg
              refunds the remaining stake in full.
            </p>
            <p>
              The creation fee is charged once per series, not once per leg. Its amount is read live
              from the program config, and the exact amount is shown at the check step before you sign.
              Creators risk nothing beyond that fee. My Long Tail in your profile shows total creator
              fees earned across every leg and series.
            </p>
          </section>

          <section id="settlement" className="docs-section">
            <h2>Settlement</h2>
            <p>
              Settlement is automated, with no human discretion over the result. An automated keeper
              posts the CoinGecko price at close on chain and signs the post. The program only accepts
              a price stamped inside close to close plus 300 seconds, so the keeper cannot pick a
              favourable price outside that window. The timestamp checked is on the price itself, not on
              when it is posted, so a close the keeper missed can still settle late, up to 6 hours after
              close, and still uses the close price.
            </p>
            <p>
              Long Tail legs settle the same way, each leg at its own UTC calendar
              boundary close, on the CoinGecko price stamped at that close, so a
              series resolves leg by leg. The start price and the settlement price
              both carry their exact timestamps on chain, startPriceTs and
              closePriceTs, so anyone can check which price opened the leg and
              which price closed it. If a leg is still unresolved after its close
              plus the grace window in config, anyone can void that leg and every stake in it is
              refunded in full. If the token rugs, liquidity collapses or the price feed dies, the
              affected leg voids with full refunds while the other legs keep running.
              A series leaves the public list 24 hours after creation, settlement
              and claims carry on regardless, from the profile.
            </p>
            <p>
              If a Tier 1 close price cannot be fetched, the market stays open until the grace period
              ends, then anyone can cancel and every bettor claims a full refund.
            </p>
          </section>

          <section id="api" className="docs-section">
            <h2>Agora Market API</h2>
            <p>
              Agora is market infrastructure, so the markets are readable by other builders, not only by
              this site. The Agora Market API is a free, read only REST API over the same markets, pools
              and prices the site shows. Nothing in it moves money: betting and series creation still
              happen with a wallet signature, and Long Tail creation still needs the Agora recorder
              signature after the safety checks pass.
            </p>
            <p>Base URL: <code>https://regcmnrlrohjnwquatgd.supabase.co/functions/v1/agora-api/api/v1</code></p>
            <div className="docs-table-wrap">
              <table className="docs-table">
                <thead><tr><th>Endpoint</th><th>What it returns</th></tr></thead>
                <tbody>
                  {ENDPOINTS.map(([path, what]) => (
                    <tr key={path}><td><code>{path}</code></td><td>{what}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
            <h3>Get an API key</h3>
            <p>
              Every endpoint except the index and key issuance needs an <code>X-Agora-Key</code> header.
              Keys are free and read only. Sign this message with your wallet and post it to{' '}
              <code>POST /api/v1/keys</code>:
            </p>
            <pre>{`Agora API key
Wallet: <your wallet address>
Time: <unix seconds>`}</pre>
            <GetApiKey />
            <p>
              Keep your key in your own code as the <code>AGORA_API_KEY</code> environment variable,
              never in a public page or repo. An early public test key was used while the API was
              being tested, it is now retired and stale, and it no longer works.
            </p>
            <h3>Try it in your browser</h3>
            <p>
              These buttons run fixed demo calls through the server, so no key sits in this page. Tap
              one and the live reply shows here. Your own code calls the same endpoints with your
              personal key in the <code>X-Agora-Key</code> header.
            </p>
            <TryIt />
            <h3>Rate limits</h3>
            <p>
              120 requests a minute per key, and 10 a minute on <code>POST /api/v1/long-tail/check</code>{' '}
              because each check spends CoinGecko quota. Responses carry <code>X-RateLimit-Limit</code>,{' '}
              <code>X-RateLimit-Remaining</code> and <code>X-RateLimit-Reset</code> headers. Live prices
              are cached 60 seconds and market lists 15 seconds server side, so callers share upstream
              calls instead of burning quota. Errors are plain JSON:{' '}
              <code>{'{ "ok": false, "code": "missing_or_bad_key", "error": "..." }'}</code>.
            </p>
            <h3>Examples</h3>
            <p>curl, stock markets settling every half hour:</p>
            <pre>{`curl -H "X-Agora-Key: $AGORA_API_KEY" \\
  'https://regcmnrlrohjnwquatgd.supabase.co/functions/v1/agora-api/api/v1/markets?asset_class=stocks&duration=30m'`}</pre>
            <p>JavaScript, Long Tail series and pools:</p>
            <pre>{`const res = await fetch('https://regcmnrlrohjnwquatgd.supabase.co/functions/v1/agora-api/api/v1/long-tail?status=open', {
  headers: { 'X-Agora-Key': process.env.AGORA_API_KEY },
});
const { series } = await res.json();
for (const s of series) {
  for (const leg of s.legs) {
    console.log(s.symbol, leg.duration, leg.yesShareCents + 'c', leg.yesPoolUsdc, leg.noPoolUsdc, leg.closeTs, leg.startPriceTs);
  }
}`}</pre>
            <p>Python, check a token before creating a series:</p>
            <pre>{`import os, requests

res = requests.post(
    'https://regcmnrlrohjnwquatgd.supabase.co/functions/v1/agora-api/api/v1/long-tail/check',
    headers={'X-Agora-Key': os.environ['AGORA_API_KEY']},
    json={'mint': '<token contract address>'},
)
print(res.json())`}</pre>
            <p>
              Odds in <code>/markets</code> and <code>/booking</code> price from the posted on-chain price
              and the aggregate book, the same inputs the site slip reprices from, so API odds and site
              odds agree.
            </p>
            <p>
              Long Tail in the API follows the public window: a series is returned
              for 24 hours from its earliest leg creation, closed legs inside the
              window included, then it is gone from <code>/long-tail</code> even if
              a leg is open or unclaimed. Each leg carries <code>createdTs</code>,{' '}
              <code>startPriceTs</code> and <code>closePriceTs</code> where the
              market account has them, and each series carries{' '}
              <code>visibleUntilTs</code>. Leg closes are UTC calendar boundaries
              for the nominal duration, rolling one boundary when under 300
              seconds remained at creation.
            </p>
          </section>

          <section id="programs" className="docs-section">
            <h2>Programs</h2>
            <p>Two native Rust programs on Solana devnet, no Anchor. Limits live in config accounts on chain.</p>
            <div className="docs-table-wrap">
              <table className="docs-table">
                <tbody>
                  <tr><td>Tier 1 program</td><td><code>8zZ8mgcMB2dQt4dJPBxRNEoFxk9pCByC4vvjaDhQM1A2</code></td></tr>
                  <tr><td>Tier 1 config</td><td><code>D1uHXxFMw1fELVdaRPw2HQauX4YNcbJKMUtYugoow2ww</code></td></tr>
                  <tr><td>House pool</td><td><code>84v3rQF92dcP6V57UShUWnce4ESPdQCFucRs5H3EYe5w</code></td></tr>
                  <tr><td>Long Tail program</td><td><code>AupCJcRQi26yVHebP2HnMxWxoyRMrvhuhUedRW4md3nL</code></td></tr>
                  <tr><td>Long Tail config</td><td><code>5bheUBM1x9LF44ycQA29pfTV61haBmLUCUDrw4q6D8XU</code></td></tr>
                  <tr><td>Seed vault</td><td><code>7xD3ogaWDxZy15tvyWQXCRGiVA9kdGcmmJ55XpYNC9Zc</code></td></tr>
                  <tr><td>Devnet USDC mint</td><td><code>4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU</code></td></tr>
                </tbody>
              </table>
            </div>
            <h3>Caps</h3>
            <ul>
              <li>Tier 1: payout cap 1000 USDC per slip, single 20 USDC, multi 50 USDC, aggregate promised payout 1500 USDC per asset per side, global book cap 70 percent of the live house pool balance.</li>
              <li>Long Tail: bets 1 to 50 USDC, outstanding house seed capped at a percent of seed capital in config, 2 percent pool fee split 1.5 percent Agora and 0.5 percent creator.</li>
              <li>Seed per leg and creation fee are read live from the Long Tail config, never hardcoded.</li>
            </ul>
            <h3>Tests</h3>
            <p>
              Tier 1 program: <code>cargo test</code> in <code>program/</code>, 31 passed, 0 failed.
              Long Tail program: <code>cargo test</code> in <code>program-tier2/</code>, 30 passed, 0 failed.
              Source is public at{' '}
              <a href="https://github.com/iamsuperfly/Agora" target="_blank" rel="noopener">github.com/iamsuperfly/Agora</a>.
            </p>
          </section>

          <section id="faq" className="docs-section">
            <h2>FAQ</h2>
            <h3>Why do the odds move before I bet?</h3>
            <p>
              Odds follow the live price and the time left, so they update while you build your slip.
              They lock on chain only when the bet is placed. Near close they move faster, because there
              is less time for the price to come back.
            </p>
            <h3>Why is my Long Tail payout not a fixed amount?</h3>
            <p>
              Long Tail legs are pools, not fixed odds. Your share of the winning side decides your cut
              of the whole pool, and the pool keeps changing until the leg closes. The payout shown is
              what you would get if it closed now.
            </p>
            <h3>What happens to finished legs in a booking code?</h3>
            <p>
              Finished legs are marked won or lost and drop out of the live total. The code shows the
              locked total odds from when it was booked and the live total for the legs still open,
              labelled separately. Copying a code fills your slip at the live odds.
            </p>
            <h3>Why did a Long Tail series disappear, and where is my claim?</h3>
            <p>
              A series is public for 24 hours from creation, then it leaves the
              Long Tail tab and the Market API, even if a leg is still open or a
              payout is unclaimed. Your money is not gone. My Long Tail bets in
              your profile keeps every position with no time cut, so sell before
              close and claim after the result from there. Creators see their
              series and fees in My Long Tail the same way.
            </p>
            <h3>Why does a 1d leg close in under a day?</h3>
            <p>
              Long Tail legs close at UTC calendar boundaries, not a fixed run
              time from creation. A 1d leg closes at the next UTC midnight, a 30m
              leg at the next half hour, rolling to the following boundary only
              when under 5 minutes remains. The exact close time is shown on the
              leg, and settlement uses the price stamped at that close.
            </p>
            <h3>What does the price age mean?</h3>
            <p>
              Every row shows how old the price behind it is. Green means fresh, red means stale.
              Betting blocks when the price is too old, and cash out pauses until a fresh price posts,
              with the age named in plain words.
            </p>
            <h3>Are the stock markets real stocks?</h3>
            <p>
              They are tokenized equities ranked on CoinGecko's RWA endpoint. Prices come from CoinGecko
              tokenized equity data and settlement uses that token price, not a stock exchange feed.
            </p>
            <h3>Who resolves a market?</h3>
            <p>
              Nobody by hand. The automated keeper posts and signs the CoinGecko close price, and the
              program accepts only a price stamped inside the close window. There is no human discretion
              over the result.
            </p>
          </section>
        </main>
      </div>

      <footer>
        <div className="footer-inner">
          <div className="footer-top">
            <div className="footer-signature">
              <img src={AGORA_LOGO_URL} alt="Agora logo" width="28" height="28" />
              <a className="footer-brand" href="/">AGORA</a>
              <span>Built by <a href="https://x.com/iamsuperflly" target="_blank" rel="noopener">Superfly</a>.</span>
            </div>
            <nav className="footer-dev" aria-label="Developers">
              <a href="/docs">Agora docs</a>
              <a href="/docs#api">Get an API key</a>
            </nav>
          </div>
        </div>
        <div className="footer-giant" aria-hidden="true">AGORA</div>
        <p className="footer-powered"><span>Data by CoinGecko API.</span> <span>Powered by <a href="https://www.helius.dev" target="_blank" rel="noopener">Helius</a> · <a href="https://www.coingecko.com" target="_blank" rel="noopener">CoinGecko</a> · <a href="https://solana.com" target="_blank" rel="noopener">Solana</a></span></p>
      </footer>
    </div>
  );
}
