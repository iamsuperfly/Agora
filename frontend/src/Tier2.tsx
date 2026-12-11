// Long Tail section, Tier 2, 11 Dec 2026. User-created
// pool markets: will the price go up or down in 24 hours, Yes
// up, No down. Browsing and token checking need no wallet, the
// wallet gate sits at create, place bet and claim, same as
// Tier 1. Market rows merge the API listing with the on-chain
// pool totals, so the Yes and No pools and the payout preview
// always come from the chain, never from a cached listing.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Connection, PublicKey, Transaction } from '@solana/web3.js';
import { confirmTransactionHttps, usdcToBaseUnits } from './lib/solana';
import {
  TIER2_CREATOR_FEE_SOL,
  TIER2_MAX_BET_USDC,
  TIER2_MIN_BET_USDC,
  TIER2_SEED_USDC,
  TIER2_SIDE_NO,
  TIER2_SIDE_YES,
  decodeTier2Market,
  decodeTier2Position,
  fetchTier2Accounts,
  formatTokenPriceUsd,
  tier2CheckToken,
  tier2ClaimIx,
  tier2ClaimableUsdc,
  tier2CreateMarketIx,
  tier2EnsureUsdcAtaIx,
  tier2FetchLivePrices,
  tier2FetchMarkets,
  tier2MarketPda,
  tier2PayoutPreviewUsdc,
  tier2PlaceBetIx,
  tier2PlainTxError,
  tier2PositionPda,
  tier2RecordMarket,
  type Tier2CheckResult,
  type Tier2MarketListing,
  type Tier2MarketState,
  type Tier2PositionState,
} from './lib/tier2';

const FRESH_PRICE_MAX_AGE_SECS = 120;

function formatTimeLeft(secs: number): string {
  if (secs <= 0) return 'Closed';
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m left`;
  return `${m}m ${String(s).padStart(2, '0')}s left`;
}

function formatPriceAge(secs: number): string {
  const s = Math.max(0, Math.floor(secs));
  if (s < 60) return `${s}s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  return `${m}m ${String(s % 60).padStart(2, '0')}s`;
}

function formatUsdc(value: number): string {
  return value.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

interface Tier2Props {
  connection: Connection;
  publicKey: PublicKey | null;
  sendTransaction: (tx: Transaction, connection: Connection) => Promise<string>;
  onNeedWallet: () => void;
}

export default function Tier2({ connection, publicKey, sendTransaction, onNeedWallet }: Tier2Props) {
  const [listings, setListings] = useState<Tier2MarketListing[]>([]);
  const [chainMarkets, setChainMarkets] = useState<Record<string, Tier2MarketState>>({});
  const [positions, setPositions] = useState<Record<string, Tier2PositionState>>({});
  const [livePrices, setLivePrices] = useState<Record<string, { priceUsd: number; updatedAt: number } | null>>({});
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');
  const [nowSecs, setNowSecs] = useState(Math.floor(Date.now() / 1000));
  // One open bet panel at a time, keyed by market address, with
  // the side picked. Tapping Yes or No on a row opens it.
  const [betPanel, setBetPanel] = useState<{ address: string; side: number } | null>(null);
  const [stake, setStake] = useState('10');
  // Create flow state.
  const [mintInput, setMintInput] = useState('');
  const [checking, setChecking] = useState(false);
  const [check, setCheck] = useState<Tier2CheckResult | null>(null);
  const [checkError, setCheckError] = useState('');
  const loadInFlight = useRef(false);

  useEffect(() => {
    const timer = setInterval(() => setNowSecs(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);

  const load = useCallback(async () => {
    if (loadInFlight.current) return;
    loadInFlight.current = true;
    try {
      const rows = await tier2FetchMarkets();
      setListings(rows);
      setListError('');
      const addresses: PublicKey[] = [];
      for (const row of rows) {
        try {
          addresses.push(new PublicKey(row.address));
        } catch {
          // A listing with a bad address shows no pool totals.
        }
      }
      const positionAddresses = publicKey
        ? addresses.map((market) => tier2PositionPda(market, publicKey)[0])
        : [];
      const [marketInfos, positionInfos, prices] = await Promise.all([
        fetchTier2Accounts(addresses),
        fetchTier2Accounts(positionAddresses),
        tier2FetchLivePrices(rows.map((row) => row.coingeckoId)),
      ]);
      if (marketInfos) {
        setChainMarkets((prev) => {
          const next: Record<string, Tier2MarketState> = {};
          addresses.forEach((address, i) => {
            const key = address.toBase58();
            const info = marketInfos[i];
            if (info && info.data.length >= 220) {
              try {
                next[key] = decodeTier2Market(address, info.data);
                return;
              } catch {
                // Keep the last known market below.
              }
            }
            if (prev[key]) next[key] = prev[key];
          });
          return next;
        });
      }
      if (positionInfos && publicKey) {
        const next: Record<string, Tier2PositionState> = {};
        addresses.forEach((market, i) => {
          const info = positionInfos[i];
          if (info && info.data.length >= 104) {
            try {
              next[market.toBase58()] = decodeTier2Position(info.data);
            } catch {
              // No position shown on a decode failure.
            }
          }
        });
        setPositions(next);
      } else if (!publicKey) {
        setPositions({});
      }
      setLivePrices((prev) => ({ ...prev, ...prices }));
    } catch {
      setListError('Long Tail markets are unavailable right now, retrying.');
    } finally {
      setLoading(false);
      loadInFlight.current = false;
    }
  }, [publicKey]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 15_000);
    return () => clearInterval(timer);
  }, [load]);

  // A market counts as live when the chain says open and the
  // close is still ahead. Closed markets stay listed below so
  // winners can claim. The chain read wins over the listing
  // when both exist.
  const statusOf = (row: Tier2MarketListing): number => {
    const chain = chainMarkets[row.address];
    return chain ? chain.status : row.status;
  };
  const closeTsOf = (row: Tier2MarketListing): number => {
    const chain = chainMarkets[row.address];
    return chain ? chain.closeTs : row.closeTs;
  };
  const liveRows = listings.filter(
    (row) => statusOf(row) === 0 && closeTsOf(row) > nowSecs,
  );
  // Closed markets show for 24 hours after close, then leave
  // the list, unless the connected wallet still has an
  // unclaimed claim on the market: then it stays for that
  // wallet until they claim, so winnings are never stranded
  // behind a hidden row. A market still waiting for
  // settlement keeps showing to a bettor with an unclaimed
  // position for the same reason. The API still returns 7
  // days of closed markets, creator fee history reads that
  // window, this filter is display only.
  const CLOSED_SHOW_SECS = 24 * 3600;
  const closedRows = listings.filter((row) => {
    if (statusOf(row) === 0 && closeTsOf(row) > nowSecs) return false;
    if (nowSecs - closeTsOf(row) <= CLOSED_SHOW_SECS) return true;
    if (!publicKey) return false;
    const chain = chainMarkets[row.address];
    const position = positions[row.address];
    if (!chain || !position || position.claimed) return false;
    if (position.yesAmount === 0n && position.noAmount === 0n) return false;
    return chain.status === 0 || tier2ClaimableUsdc(chain, position) > 0;
  });

  async function runTx(label: string, build: () => Promise<Transaction>): Promise<string | null> {
    if (!publicKey) {
      onNeedWallet();
      return null;
    }
    setBusy(label);
    setNotice('');
    try {
      const tx = await build();
      const sig = await sendTransaction(tx, connection);
      await confirmTransactionHttps(connection, sig);
      setNotice(`${label} confirmed.`);
      return sig;
    } catch (err) {
      const plain = tier2PlainTxError(err);
      setNotice(plain ? `${label} failed. ${plain}` : `${label} failed, try again.`);
      return null;
    } finally {
      setBusy('');
    }
  }

  async function onCheck() {
    const mint = mintInput.trim();
    if (!mint) {
      setCheckError('Paste a contract address first.');
      return;
    }
    try {
      // A bad address never reaches the API.
      new PublicKey(mint);
    } catch {
      setCheckError('That is not a valid contract address, check it and try again.');
      setCheck(null);
      return;
    }
    setChecking(true);
    setCheckError('');
    setCheck(null);
    try {
      const result = await tier2CheckToken(mint, publicKey?.toBase58());
      setCheck(result);
    } catch {
      setCheckError('The token check could not run, try again.');
    } finally {
      setChecking(false);
    }
  }

  async function onCreate() {
    if (!check?.token || !check.ok) return;
    if (!publicKey) {
      onNeedWallet();
      return;
    }
    const token = check.token;
    // Market id from the clock, unique per creation. The PDA is
    // derived from the id alone, so two creators in the same
    // second would collide: add random low digits to the
    // timestamp to keep ids apart.
    const marketId = BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000));
    const [market] = tier2MarketPda(marketId);
    const startPriceMicroUsd = BigInt(Math.max(1, Math.round(token.priceUsd * 1_000_000)));
    const sig = await runTx('Create market', async () => {
      const tx = new Transaction();
      // The creator fee at resolve lands in the creator USDC
      // account, so make sure it exists before the market does.
      const ataIx = await tier2EnsureUsdcAtaIx(connection, publicKey, publicKey);
      if (ataIx) tx.add(ataIx);
      tx.add(
        tier2CreateMarketIx(
          publicKey,
          marketId,
          new PublicKey(token.mint),
          token.coingeckoId,
          startPriceMicroUsd,
        ),
      );
      return tx;
    });
    if (!sig) return;
    // Read the market back for its close time, then record it
    // so the list and the keeper see it.
    let closeTs = Math.floor(Date.now() / 1000) + 86_400;
    try {
      const infos = await fetchTier2Accounts([market]);
      const info = infos?.[0];
      if (info && info.data.length >= 220) {
        closeTs = decodeTier2Market(market, info.data).closeTs;
      }
    } catch {
      // The listing close time falls back to 24 hours out, the
      // chain read on the row corrects it.
    }
    try {
      await tier2RecordMarket({
        marketId: Number(marketId),
        address: market.toBase58(),
        mint: token.mint,
        coingeckoId: token.coingeckoId,
        name: token.name,
        symbol: token.symbol,
        image: token.image,
        creator: publicKey.toBase58(),
        startPriceUsd: token.priceUsd,
        closeTs,
        signature: sig,
      });
      setNotice(`Market created for ${token.symbol}. It closes in 24 hours.`);
    } catch {
      setNotice(
        'Market created on chain, but listing it failed. It may not show in the list yet, check back in a moment.',
      );
    }
    setCheck(null);
    setMintInput('');
    void load();
  }

  async function onPlaceBet(row: Tier2MarketListing, side: number) {
    const amount = Number(stake);
    if (!Number.isFinite(amount) || amount < TIER2_MIN_BET_USDC || amount > TIER2_MAX_BET_USDC) {
      setNotice(
        `Bet amount must be between ${TIER2_MIN_BET_USDC} and ${TIER2_MAX_BET_USDC} USDC.`,
      );
      return;
    }
    if (publicKey && row.creator === publicKey.toBase58()) {
      setNotice('You created this market, so you cannot bet on it.');
      return;
    }
    if (closeTsOf(row) <= nowSecs) {
      setNotice('This market has closed for betting.');
      return;
    }
    if (!publicKey) {
      onNeedWallet();
      return;
    }
    const sig = await runTx('Place bet', async () => {
      const tx = new Transaction();
      tx.add(
        await tier2PlaceBetIx(
          publicKey,
          new PublicKey(row.address),
          side,
          usdcToBaseUnits(stake),
        ),
      );
      return tx;
    });
    if (sig) {
      setBetPanel(null);
      void load();
    }
  }

  async function onClaim(row: Tier2MarketListing) {
    if (!publicKey) {
      onNeedWallet();
      return;
    }
    const sig = await runTx('Claim', async () => {
      const tx = new Transaction();
      const ataIx = await tier2EnsureUsdcAtaIx(connection, publicKey, publicKey);
      if (ataIx) tx.add(ataIx);
      tx.add(await tier2ClaimIx(publicKey, new PublicKey(row.address)));
      return tx;
    });
    if (sig) void load();
  }

  function renderRow(row: Tier2MarketListing) {
    const chain = chainMarkets[row.address];
    const status = statusOf(row);
    const closeTs = closeTsOf(row);
    const isLive = status === 0 && closeTs > nowSecs;
    const yesPool = chain ? Number(chain.yesTotal) / 1_000_000 : null;
    const noPool = chain ? Number(chain.noTotal) / 1_000_000 : null;
    const pool = yesPool !== null && noPool !== null ? yesPool + noPool : null;
    const startPrice = chain
      ? Number(chain.startPriceMicroUsd) / 1_000_000
      : row.startPriceUsd;
    const live = livePrices[row.coingeckoId] ?? null;
    const liveAge = live ? Math.max(0, nowSecs - live.updatedAt) : null;
    const isCreator = publicKey !== null && row.creator === publicKey.toBase58();
    const position = positions[row.address];
    const claimable = chain && position ? tier2ClaimableUsdc(chain, position) : 0;
    const panelOpen = betPanel?.address === row.address;
    const panelSide = panelOpen ? betPanel.side : TIER2_SIDE_YES;
    const stakeNum = Number(stake);
    const stakeValid = Number.isFinite(stakeNum)
      && stakeNum >= TIER2_MIN_BET_USDC && stakeNum <= TIER2_MAX_BET_USDC;
    const preview = pool !== null && yesPool !== null && noPool !== null && stakeValid
      ? tier2PayoutPreviewUsdc(
        stakeNum,
        panelSide === TIER2_SIDE_YES ? yesPool : noPool,
        pool,
      )
      : null;
    // Button payout multiple at a 10 USDC stake, so the row
    // reads like the Tier 1 odds buttons.
    const yesMultiple = pool !== null && yesPool !== null
      ? tier2PayoutPreviewUsdc(10, yesPool, pool) / 10
      : null;
    const noMultiple = pool !== null && noPool !== null
      ? tier2PayoutPreviewUsdc(10, noPool, pool) / 10
      : null;

    return (
      <div key={row.address} className="t2-market" id={`t2-${row.address}`}>
        <div className={`market-row t2-row${isLive ? '' : ' t2-row-closed'}`}>
          <p className="market-question">
            Will {row.symbol} go up or down in 24 hours? Yes is up, No is down.{' '}
            {isLive
              ? `Closes ${new Date(closeTs * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' })}, ${formatTimeLeft(closeTs - nowSecs)}.`
              : status === 1
                ? `Closed. ${chain?.winningSide === TIER2_SIDE_YES || row.winningSide === TIER2_SIDE_YES ? 'Yes' : 'No'} won.`
                : status === 2
                  ? 'Void. Every bet is refunded in full.'
                  : 'Closed. Waiting for settlement.'}
          </p>
          <div className="market-name t2-name">
            {row.image ? <img src={row.image} alt="" width="28" height="28" /> : null}
            <span>
              <strong>{row.symbol}</strong>
              <span>{row.name}</span>
            </span>
          </div>
          <div className="market-price">
            {live ? formatTokenPriceUsd(live.priceUsd) : 'Price unavailable'}
            <span className={`price-age ${liveAge !== null && liveAge <= FRESH_PRICE_MAX_AGE_SECS ? 'fresh' : 'stale'}`}>
              {liveAge === null ? 'price age unknown' : `updated ${formatPriceAge(liveAge)} ago`}
            </span>
            <span className="t2-start">started {formatTokenPriceUsd(startPrice)}</span>
          </div>
          <div className="t2-pools">
            <span>Yes pool {yesPool !== null ? `${formatUsdc(yesPool)} USDC` : 'loading'}</span>
            <span>No pool {noPool !== null ? `${formatUsdc(noPool)} USDC` : 'loading'}</span>
          </div>
          {isLive ? (
            <>
              <button
                type="button"
                disabled={!!busy}
                className={`odds-btn yes${panelOpen && panelSide === TIER2_SIDE_YES ? ' selected' : ''}`}
                onClick={() => setBetPanel(panelOpen && panelSide === TIER2_SIDE_YES ? null : { address: row.address, side: TIER2_SIDE_YES })}
              >
                Yes{yesMultiple !== null ? ` ${yesMultiple.toFixed(2)}x` : ''}
              </button>
              <button
                type="button"
                disabled={!!busy}
                className={`odds-btn no${panelOpen && panelSide === TIER2_SIDE_NO ? ' selected' : ''}`}
                onClick={() => setBetPanel(panelOpen && panelSide === TIER2_SIDE_NO ? null : { address: row.address, side: TIER2_SIDE_NO })}
              >
                No{noMultiple !== null ? ` ${noMultiple.toFixed(2)}x` : ''}
              </button>
            </>
          ) : (
            <div className="t2-closed-note">
              {status === 1 && (chain?.closePriceMicroUsd || row.closePriceUsd)
                ? `close ${formatTokenPriceUsd(chain && chain.closePriceMicroUsd > 0n ? Number(chain.closePriceMicroUsd) / 1_000_000 : row.closePriceUsd ?? 0)}`
                : ''}
            </div>
          )}
        </div>
        {isLive && panelOpen && (
          <div className="t2-bet-panel">
            {isCreator ? (
              <p>You created this market, so you cannot bet on it. You earn 0.5 percent of the pool when it settles.</p>
            ) : (
              <>
                <label htmlFor={`t2-stake-${row.address}`}>
                  Bet {panelSide === TIER2_SIDE_YES ? 'Yes, price up' : 'No, price down'} ({TIER2_MIN_BET_USDC} to {TIER2_MAX_BET_USDC} USDC)
                </label>
                <div className="stake-row">
                  <input
                    id={`t2-stake-${row.address}`}
                    inputMode="decimal"
                    value={stake}
                    onChange={(e) => setStake(e.target.value)}
                    aria-label="Bet amount in USDC"
                  />
                  <button type="button" className="btn max" onClick={() => setStake(String(TIER2_MAX_BET_USDC))}>
                    Max
                  </button>
                </div>
                {preview !== null ? (
                  <p>
                    If {panelSide === TIER2_SIDE_YES ? 'Yes' : 'No'} wins, you get about{' '}
                    {formatUsdc(preview)} USDC. Winners split the whole pool after a 2 percent fee,
                    so the payout moves as more bets come in.
                  </p>
                ) : (
                  <p>Enter an amount between {TIER2_MIN_BET_USDC} and {TIER2_MAX_BET_USDC} USDC to see the payout.</p>
                )}
                <button
                  type="button"
                  className={`btn ${panelSide === TIER2_SIDE_YES ? 'green' : 'amber'}`}
                  disabled={!!busy || !stakeValid}
                  onClick={() => void onPlaceBet(row, panelSide)}
                >
                  {publicKey ? 'Place bet' : 'Connect wallet to bet'}
                </button>
              </>
            )}
          </div>
        )}
        {position && (position.yesAmount > 0n || position.noAmount > 0n) && (
          <div className="t2-position">
            <p>
              Your bet: {position.yesAmount > 0n ? `${formatUsdc(Number(position.yesAmount) / 1_000_000)} USDC on Yes` : ''}
              {position.yesAmount > 0n && position.noAmount > 0n ? ', ' : ''}
              {position.noAmount > 0n ? `${formatUsdc(Number(position.noAmount) / 1_000_000)} USDC on No` : ''}
              {position.claimed ? '. Claimed.' : ''}
            </p>
            {claimable > 0 && !position.claimed && (
              <button type="button" className="btn green" disabled={!!busy} onClick={() => void onClaim(row)}>
                Claim {formatUsdc(claimable)} USDC
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="t2-section">
      {busy && <p className="notice" role="status">Working: {busy}</p>}
      {notice && <div className="notice" role="status">{notice}</div>}

      <section className="card" id="t2-create">
        <h2>Create a memecoin market</h2>
        <p>
          Paste a token contract address. Agora checks the token, you sign and pay{' '}
          {TIER2_CREATOR_FEE_SOL} SOL, and the market goes live for 24 hours: will the price
          go up or down from where it is now. Agora seeds the pool with {TIER2_SEED_USDC} USDC,
          half Yes and half No. You earn 0.5 percent of the pool when it settles, and you
          cannot bet on your own market. One live market per token, up to 3 live markets
          per wallet.
        </p>
        <label htmlFor="t2-mint">Token contract address</label>
        <input
          id="t2-mint"
          value={mintInput}
          onChange={(e) => {
            setMintInput(e.target.value);
            setCheck(null);
            setCheckError('');
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void onCheck();
          }}
          placeholder="Paste the contract address"
          aria-label="Token contract address"
        />
        <button type="button" className="btn" disabled={checking || !!busy} onClick={() => void onCheck()}>
          {checking ? 'Checking' : 'Check token'}
        </button>
        {checkError && <p>{checkError}</p>}
        {check?.token && (
          <div className="info-panel">
            <p>
              {check.token.image ? <img src={check.token.image} alt="" width="24" height="24" className="t2-token-img" /> : null}
              <strong>{check.token.symbol}</strong> {check.token.name} · live price{' '}
              {formatTokenPriceUsd(check.token.priceUsd)}
            </p>
            <p>
              Liquidity ${formatUsdc(check.token.liquidityUsd)} · 24h volume $
              {formatUsdc(check.token.volume24hUsd)} · safety score {Math.round(check.token.gtScore)}
            </p>
            <p>
              Mint authority {check.token.mintAuthorityRevoked ? 'revoked' : 'not revoked'} ·
              freeze authority {check.token.freezeAuthorityRevoked ? 'revoked' : 'not revoked'}
            </p>
            {check.creatorLiveCount !== null && publicKey && (
              <p>You have {check.creatorLiveCount} of 3 live created markets.</p>
            )}
          </div>
        )}
        {check && check.liveMarket && (
          <p>
            This token already has a live market.{' '}
            <a href={`#t2-${check.liveMarket.address}`}>Go to that market and bet there.</a>
          </p>
        )}
        {check && !check.ok && check.reasons.length > 0 && (
          <div>
            <p>This market cannot be created:</p>
            {check.reasons.map((reason) => (
              <p key={reason}>{reason}</p>
            ))}
          </div>
        )}
        {check?.ok && check.token && !check.liveMarket && (
          <div>
            <p>
              Creating costs {TIER2_CREATOR_FEE_SOL} SOL. The starting price is the live price
              when you sign, about {formatTokenPriceUsd(check.token.priceUsd)}. You earn 0.5
              percent of the pool at settlement and cannot bet on this market.
            </p>
            <button type="button" className="btn green" disabled={!!busy} onClick={() => void onCreate()}>
              {publicKey ? `Create market, pay ${TIER2_CREATOR_FEE_SOL} SOL` : 'Connect wallet to create'}
            </button>
          </div>
        )}
      </section>

      <section className="market-list" aria-label="Long Tail">
        <h2>Long Tail</h2>
        <p className="market-note">
          Will the price go up or down in 24 hours. Yes is up, No is down. Bets are{' '}
          {TIER2_MIN_BET_USDC} to {TIER2_MAX_BET_USDC} USDC, winners split the pool after a
          2 percent fee.
        </p>
        {loading && listings.length === 0 && <p className="market-note">Loading memecoin markets...</p>}
        {listError && listings.length === 0 && <p className="market-note">{listError}</p>}
        {!loading && !listError && liveRows.length === 0 && (
          <p className="market-note">No live memecoin markets yet. Create the first one above.</p>
        )}
        {liveRows.map(renderRow)}
      </section>

      {closedRows.length > 0 && (
        <section className="market-list" aria-label="Closed memecoin markets">
          <h2>Closed memecoin markets</h2>
          {closedRows.map(renderRow)}
        </section>
      )}
    </div>
  );
}
