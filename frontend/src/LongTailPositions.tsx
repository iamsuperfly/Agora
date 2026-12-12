// My Long Tail bets on the profile, 12 Dec 2026. CreatorMarkets
// only lists series the wallet created, so a bet on somebody
// else's series never showed on the profile. This section reads
// every recorded market from the profile list, with no 24 hour
// public visibility cut, so a position and its claim stay here
// after the series leaves the public Long Tail list. It reads
// the wallet position account for every recorded Long Tail market
// in one batched chain read and shows every position with stake,
// live or closed. Live positions can be sold back to the pool,
// part or all: the API prices a quote from the live token price
// and co-signs it, the program computes the payout on chain and
// refuses a stale quote. Winners claim after close and void
// markets refund from the vault.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Connection, PublicKey, Transaction } from '@solana/web3.js';
import { confirmTransactionHttps } from './lib/solana';
import { sendWalletTransaction } from './lib/walletTx';
import {
  TIER2_SIDE_NO,
  TIER2_SIDE_YES,
  decodeTier2Market,
  decodeTier2Position,
  fetchTier2Accounts,
  formatTier2DurationLabel,
  tier2ClaimIx,
  tier2ClaimableUsdc,
  tier2EffectivePoolUsdc,
  tier2WinPayoutUsdc,
  tier2CloseBoundaryPhrase,
  tier2EnsureUsdcAtaIx,
  tier2FetchProfileMarkets,
  tier2MarketStateFromListing,
  tier2NominalDurationSecs,
  tier2PlainTxError,
  tier2PositionPda,
  tier2FetchSellHistory,
  tier2PrepareSell,
  tier2RecordSell,
  tier2SharesHeld,
  type Tier2MarketListing,
  type Tier2MarketState,
  type Tier2PositionState,
  type Tier2PreparedSell,
  type Tier2SellRecord,
} from './lib/tier2';
import { pollWhileVisible } from './lib/polling';

function formatUsdc(value: number): string {
  return value.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function formatTs(ts: number | null | undefined): string {
  if (!ts) return '';
  return new Date(ts * 1000).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  });
}

function formatTimeLeft(secs: number): string {
  if (secs <= 0) return 'Closed';
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m left`;
  return `${m}m ${String(s).padStart(2, '0')}s left`;
}

interface LongTailPositionsProps {
  connection: Connection;
  publicKey: PublicKey | null;
  sendTransaction: (tx: Transaction, connection: Connection) => Promise<string>;
  onOpenLongTail: () => void;
}

interface PositionRow {
  listing: Tier2MarketListing;
  market: Tier2MarketState;
  position: Tier2PositionState;
}

export default function LongTailPositions({
  connection,
  publicKey,
  sendTransaction,
  onOpenLongTail,
}: LongTailPositionsProps) {
  const [rows, setRows] = useState<PositionRow[]>([]);
  const [sells, setSells] = useState<Tier2SellRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');
  const [sellSharesInput, setSellSharesInput] = useState<Record<string, string>>({});
  const [sellQuote, setSellQuote] = useState<{
    key: string;
    prepared: Tier2PreparedSell;
  } | null>(null);
  const [nowSecs, setNowSecs] = useState(Math.floor(Date.now() / 1000));
  const loadInFlight = useRef(false);

  useEffect(() => {
    const timer = pollWhileVisible(() => setNowSecs(Math.floor(Date.now() / 1000)), 1000);
    return () => timer();
  }, []);

  const load = useCallback(async () => {
    if (!publicKey) {
      setRows([]);
      setSells([]);
      setLoading(false);
      return;
    }
    if (loadInFlight.current) return;
    loadInFlight.current = true;
    try {
      const [listings, sellHistory] = await Promise.all([
        tier2FetchProfileMarkets(),
        // Sell history is its own record: a full sell leaves a
        // zero position below, so history must load even when
        // no position rows remain. A history failure never
        // blanks the positions.
        tier2FetchSellHistory(publicKey.toBase58()).catch(() => null),
      ]);
      if (sellHistory) setSells(sellHistory);
      const marketAddresses: PublicKey[] = [];
      const validListings: Tier2MarketListing[] = [];
      for (const row of listings) {
        try {
          marketAddresses.push(new PublicKey(row.address));
          validListings.push(row);
        } catch {
          // A listing with a bad address cannot hold a position.
        }
      }
      const positionAddresses = marketAddresses.map(
        (market) => tier2PositionPda(market, publicKey)[0],
      );
      const [marketInfos, positionInfos] = await Promise.all([
        fetchTier2Accounts(marketAddresses),
        fetchTier2Accounts(positionAddresses),
      ]);
      if (!positionInfos) {
        throw new Error('chain read failed');
      }
      const next: PositionRow[] = [];
      validListings.forEach((listing, i) => {
        const marketInfo = marketInfos?.[i];
        const positionInfo = positionInfos[i];
        if (!positionInfo || positionInfo.data.length < 104) return;
        try {
          const market =
            marketInfo && marketInfo.data.length >= 220
              ? decodeTier2Market(marketAddresses[i], marketInfo.data)
              : tier2MarketStateFromListing(listing);
          if (!market) return;
          const position = decodeTier2Position(positionInfo.data);
          if (position.yesAmount === 0n && position.noAmount === 0n) return;
          if (!position.bettor.equals(publicKey)) return;
          if (!position.market.equals(marketAddresses[i])) return;
          next.push({ listing, market, position });
        } catch {
          // Skip a row that does not decode, never guess a stake.
        }
      });
      next.sort((a, b) => {
        const sortNow = Math.floor(Date.now() / 1000);
        const aLive = a.market.status === 0 && a.market.closeTs > sortNow ? 0 : 1;
        const bLive = b.market.status === 0 && b.market.closeTs > sortNow ? 0 : 1;
        return aLive - bLive || a.market.closeTs - b.market.closeTs;
      });
      setRows(next);
      setListError('');
    } catch {
      setListError('Your Long Tail bets are unavailable right now. Trying again.');
    } finally {
      setLoading(false);
      loadInFlight.current = false;
    }
  }, [publicKey]);

  useEffect(() => {
    void load();
    const timer = pollWhileVisible(() => void load(), 15_000);
    return () => timer();
  }, [load]);

  async function onClaim(row: PositionRow) {
    if (!publicKey) return;
    setBusy(row.listing.address);
    setNotice('');
    try {
      const tx = new Transaction();
      const ataIx = await tier2EnsureUsdcAtaIx(connection, publicKey, publicKey);
      if (ataIx) tx.add(ataIx);
      tx.add(await tier2ClaimIx(publicKey, row.market.address));
      const sig = await sendWalletTransaction(tx, connection, publicKey, sendTransaction, () =>
        setNotice('Waiting for your wallet approval. Approve in your wallet to continue.'),
      );
      await confirmTransactionHttps(connection, sig);
      setNotice('Claim confirmed.');
      void load();
    } catch (err) {
      const plain = tier2PlainTxError(err);
      setNotice(plain ? `Claim failed. ${plain}` : 'Claim failed, try again.');
    } finally {
      setBusy('');
    }
  }

  async function onQuoteSell(
    row: PositionRow,
    side: number,
    stakeUsdc: number,
    sidePoolUsdc: number,
    poolUsdc: number,
  ) {
    if (!publicKey) return;
    const key = `${row.listing.address}:${side}`;
    const sharesHeld = tier2SharesHeld(stakeUsdc, sidePoolUsdc, poolUsdc);
    const raw = (sellSharesInput[key] ?? '').trim();
    const shares = raw === '' ? sharesHeld : Number(raw);
    if (!(shares > 0) || shares > sharesHeld + 0.005) {
      setNotice(`Enter shares between 0 and ${sharesHeld.toFixed(2)} to sell.`);
      return;
    }
    // Shares back to stake: stake is shares times the side
    // share of the pool. Selling everything burns the exact
    // held stake, no rounding dust left behind.
    const sellStakeUsdc =
      shares >= sharesHeld - 0.005
        ? stakeUsdc
        : Math.min(stakeUsdc, shares * (sidePoolUsdc / poolUsdc));
    const stakeBaseUnits = BigInt(Math.floor(sellStakeUsdc * 1_000_000));
    if (stakeBaseUnits < 10_000n) {
      setNotice('Sell at least 0.01 USDC of stake.');
      return;
    }
    setBusy(key);
    setNotice('');
    setSellQuote(null);
    try {
      const prepared = await tier2PrepareSell({
        market: row.listing.address,
        bettor: publicKey.toBase58(),
        side,
        stakeBaseUnits,
      });
      setSellQuote({ key, prepared });
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Could not price that sell, try again.');
    } finally {
      setBusy('');
    }
  }

  async function onConfirmSell(row: PositionRow, side: number) {
    if (!publicKey || !sellQuote) return;
    const key = `${row.listing.address}:${side}`;
    if (sellQuote.key !== key) return;
    if (Math.floor(Date.now() / 1000) > sellQuote.prepared.quote.expiresTs) {
      setSellQuote(null);
      setNotice('That sell quote expired. Get a fresh quote and try again.');
      return;
    }
    setBusy(key);
    setNotice('');
    try {
      const tx = Transaction.from(
        Buffer.from(sellQuote.prepared.transaction, 'base64'),
      );
      const sig = await sendWalletTransaction(tx, connection, publicKey, sendTransaction, () =>
        setNotice('Waiting for your wallet approval. Approve in your wallet to continue.'),
      );
      await confirmTransactionHttps(connection, sig);
      // Document the sell in Supabase right away. The server
      // verifies this transaction on chain and confirms the
      // quote row, so the sell stays in profile history even
      // when it sold the whole position. If this call fails,
      // sell-history backfills it from chain on next load.
      await tier2RecordSell({
        wallet: publicKey.toBase58(),
        txSignature: sig,
        quote: sellQuote.prepared.quote,
      }).catch(() => undefined);
      setNotice(
        `Sold ${sellQuote.prepared.quote.sharesSold.toFixed(2)} ${side === TIER2_SIDE_YES ? 'Yes' : 'No'} shares for about ${formatUsdc(sellQuote.prepared.quote.payoutUsdc)} USDC. Saved in your sell history below.`,
      );
      setSellQuote(null);
      void load();
    } catch (err) {
      const plain = tier2PlainTxError(err);
      setNotice(plain ? `Sell failed. ${plain}` : 'Sell failed, try again.');
    } finally {
      setBusy('');
    }
  }

  if (!publicKey) return null;

  const liveRows = rows.filter(
    (row) => row.market.status === 0 && row.market.closeTs > nowSecs,
  );
  const closedRows = rows.filter(
    (row) => !(row.market.status === 0 && row.market.closeTs > nowSecs),
  );

  function renderRow(row: PositionRow) {
    const { listing, market, position } = row;
    const yesPool = Number(market.yesTotal) / 1_000_000;
    const noPool = Number(market.noTotal) / 1_000_000;
    const pool = yesPool + noPool;
    const yesStake = Number(position.yesAmount) / 1_000_000;
    const noStake = Number(position.noAmount) / 1_000_000;
    const live = market.status === 0 && market.closeTs > nowSecs;
    const claimable = tier2ClaimableUsdc(market, position);
    const durationSecs =
      listing.durationSecs ??
      tier2NominalDurationSecs(market.createdTs, market.closeTs);
    const duration = formatTier2DurationLabel(durationSecs);
    const startPriceTs = market.startPriceTs ?? listing.startPriceTs;
    const closePriceTs = market.closePriceTs ?? listing.closePriceTs;
    const effectivePool = tier2EffectivePoolUsdc(market);
    const payoutIfClosedNow = (stake: number, sidePool: number) =>
      tier2WinPayoutUsdc(stake, sidePool, pool, effectivePool);

    return (
      <div key={listing.address} className="creator-row">
        <span className="creator-row-main">
          {listing.image ? <img src={listing.image} alt="" width="28" height="28" /> : null}
          <span className="creator-row-name">
            <strong>
              {listing.symbol}
              {duration ? <span className="creator-row-duration">{duration}</span> : null}
            </strong>
            <span>{listing.name}</span>
          </span>
          <span className="creator-row-status">
            {live
              ? `Live, ${formatTimeLeft(market.closeTs - nowSecs)}`
              : market.status === 1
                ? `Closed, ${market.winningSide === TIER2_SIDE_YES ? 'Yes' : 'No'} won`
                : market.status === 2
                  ? 'Void, refund ready'
                  : 'Closed, waiting for result'}
          </span>
        </span>
        <span className="creator-row-detail">
          {yesStake > 0
            ? `${tier2SharesHeld(yesStake, yesPool, pool).toFixed(2)} Yes shares, ${formatUsdc(yesStake)} USDC staked`
            : ''}
          {yesStake > 0 && noStake > 0 ? ' · ' : ''}
          {noStake > 0
            ? `${tier2SharesHeld(noStake, noPool, pool).toFixed(2)} No shares, ${formatUsdc(noStake)} USDC staked`
            : ''}
          {' · '}Yes pool {formatUsdc(yesPool)} USDC, No pool {formatUsdc(noPool)} USDC
          {' · '}{live ? 'closes' : 'closed'} {formatTs(market.closeTs)}
          {tier2CloseBoundaryPhrase(market.closeTs, durationSecs)}
          {startPriceTs ? `, start price stamped ${formatTs(startPriceTs)}` : ''}
          {closePriceTs ? `, settlement price stamped ${formatTs(closePriceTs)}` : ''}
        </span>
        <span className="creator-row-fee">
          {position.claimed
            ? 'Claimed.'
            : live
              ? `Payout if it closed now: ${yesStake > 0 ? `Yes wins ${formatUsdc(payoutIfClosedNow(yesStake, yesPool))} USDC` : ''}${yesStake > 0 && noStake > 0 ? ', ' : ''}${noStake > 0 ? `No wins ${formatUsdc(payoutIfClosedNow(noStake, noPool))} USDC` : ''}. Payout moves until close.`
              : claimable > 0
                ? `${formatUsdc(claimable)} USDC ready to claim.`
                : market.status === 1
                  ? 'This bet did not win.'
                  : 'Waiting for the result, then claim here.'}
        </span>
        {claimable > 0 && !position.claimed && (
          <button
            type="button"
            className="btn green"
            disabled={!!busy}
            onClick={() => void onClaim(row)}
          >
            {busy === listing.address ? 'Working' : `Claim ${formatUsdc(claimable)} USDC`}
          </button>
        )}
        {live && !position.claimed &&
          [
            { side: TIER2_SIDE_YES, label: 'Yes', stake: yesStake, sidePool: yesPool },
            { side: TIER2_SIDE_NO, label: 'No', stake: noStake, sidePool: noPool },
          ]
            .filter((entry) => entry.stake > 0)
            .map((entry) => {
              const key = `${listing.address}:${entry.side}`;
              const sharesHeld = tier2SharesHeld(entry.stake, entry.sidePool, pool);
              const quote =
                sellQuote && sellQuote.key === key ? sellQuote.prepared.quote : null;
              return (
                <span key={key} className="creator-row-sell">
                  <label>
                    Sell {entry.label} shares
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      max={sharesHeld.toFixed(2)}
                      placeholder={sharesHeld.toFixed(2)}
                      value={sellSharesInput[key] ?? ''}
                      onChange={(event) => {
                        setSellSharesInput((prev) => ({
                          ...prev,
                          [key]: event.target.value,
                        }));
                        setSellQuote(null);
                      }}
                    />
                  </label>
                  <button
                    type="button"
                    className="btn"
                    disabled={!!busy}
                    onClick={() =>
                      void onQuoteSell(row, entry.side, entry.stake, entry.sidePool, pool)
                    }
                  >
                    {busy === key && !quote ? 'Pricing' : `Sell ${entry.label} shares`}
                  </button>
                  {quote && (
                    <span className="creator-row-sell-quote">
                      Sell {quote.sharesSold.toFixed(2)} {entry.label} shares for about{' '}
                      {formatUsdc(quote.payoutUsdc)} USDC, at least{' '}
                      {formatUsdc(quote.minPayoutUsdc)} USDC.{' '}
                      {quote.sellPriceCents.toFixed(1)}c per share. Pool split is{' '}
                      {quote.poolSplitPercent}% {entry.label}, win chance about{' '}
                      {Math.round(quote.winProbability * 100)}%, sell fee{' '}
                      {(quote.sellFeeBps / 100).toFixed(0)}%.
                      {quote.cappedBySeedBuffer
                        ? ' Capped so other bets stay refundable.'
                        : ''}
                      <button
                        type="button"
                        className="btn green"
                        disabled={!!busy}
                        onClick={() => void onConfirmSell(row, entry.side)}
                      >
                        {busy === key ? 'Working' : 'Confirm sell'}
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={!!busy}
                        onClick={() => setSellQuote(null)}
                      >
                        Cancel
                      </button>
                    </span>
                  )}
                </span>
              );
            })}
      </div>
    );
  }

  return (
    <section className="card" id="my-long-tail-bets">
      <h2>My Long Tail bets</h2>
      <p>Your bets stay here. Sell before close, or claim after the result.</p>
      {notice && <p role="status">{notice}</p>}
      {loading && rows.length === 0 && <p>Loading your Long Tail bets...</p>}
      {listError && rows.length === 0 && <p>{listError}</p>}
      {!loading && !listError && rows.length === 0 && sells.length === 0 && (
        <div>
          <p>No Long Tail bets yet.</p>
          <button type="button" className="btn green" onClick={onOpenLongTail}>
            Bet on Long Tail
          </button>
        </div>
      )}
      {liveRows.length > 0 && <div className="creator-rows">{liveRows.map(renderRow)}</div>}
      {closedRows.length > 0 && <div className="creator-rows">{closedRows.map(renderRow)}</div>}
      {sells.length > 0 && (
        <>
          <h3>Sell history</h3>
          <div className="creator-rows">
            {sells.map((sell) => (
              <div key={sell.txSignature || sell.id} className="creator-row">
                <span className="creator-row-main">
                  {sell.image ? <img src={sell.image} alt="" width="28" height="28" /> : null}
                  <span className="creator-row-name">
                    <strong>
                      {sell.symbol || 'Long Tail'}
                      {sell.durationSecs ? (
                        <span className="creator-row-duration">
                          {formatTier2DurationLabel(sell.durationSecs)}
                        </span>
                      ) : null}
                    </strong>
                    <span>{sell.name || ''}</span>
                  </span>
                  <span className="creator-row-status">
                    Sold {sell.side === TIER2_SIDE_YES ? 'Yes' : 'No'}
                    {sell.soldAt
                      ? `, ${new Date(sell.soldAt).toLocaleString(undefined, {
                          month: 'short',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                          timeZoneName: 'short',
                        })}`
                      : ''}
                  </span>
                </span>
                <span className="creator-row-detail">
                  {sell.sharesSold !== null
                    ? `${sell.sharesSold.toFixed(2)} ${sell.side === TIER2_SIDE_YES ? 'Yes' : 'No'} shares sold`
                    : `${formatUsdc(sell.stakeUsdc)} USDC stake sold`}
                  {sell.sharesSold !== null ? `, ${formatUsdc(sell.stakeUsdc)} USDC stake` : ''}
                  {sell.payoutUsdc !== null ? `, paid ${formatUsdc(sell.payoutUsdc)} USDC` : ''}
                  {sell.sellPriceCents !== null
                    ? ` at ${sell.sellPriceCents.toFixed(1)}c per share`
                    : ''}
                  {sell.txSignature ? (
                    <>
                      {' · '}
                      <a
                        href={`https://explorer.solana.com/tx/${sell.txSignature}?cluster=devnet`}
                        target="_blank"
                        rel="noopener"
                      >
                        Transaction
                      </a>
                    </>
                  ) : null}
                </span>
              </div>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
