// My Long Tail bets on the profile, 12 Dec 2026. CreatorMarkets
// only lists series the wallet created, so a bet on somebody
// else's series never showed on the profile. This section reads
// the wallet position account for every listed Long Tail market
// in one batched chain read and shows every position with stake,
// live or closed. Shares are a display of the pool split, the
// program has no sell or cash out instruction for Long Tail, so
// there is deliberately no sell button: a position is held to
// close, then winners claim and void markets refund in full.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Connection, PublicKey, Transaction } from '@solana/web3.js';
import { confirmTransactionHttps } from './lib/solana';
import {
  TIER2_SIDE_YES,
  decodeTier2Market,
  decodeTier2Position,
  fetchTier2Accounts,
  formatTier2DurationLabel,
  tier2ClaimIx,
  tier2ClaimableUsdc,
  tier2EnsureUsdcAtaIx,
  tier2FetchMarkets,
  tier2PlainTxError,
  tier2PositionPda,
  tier2SharesHeld,
  type Tier2MarketListing,
  type Tier2MarketState,
  type Tier2PositionState,
} from './lib/tier2';
import { pollWhileVisible } from './lib/polling';

function formatUsdc(value: number): string {
  return value.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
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
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');
  const [nowSecs, setNowSecs] = useState(Math.floor(Date.now() / 1000));
  const loadInFlight = useRef(false);

  useEffect(() => {
    const timer = pollWhileVisible(() => setNowSecs(Math.floor(Date.now() / 1000)), 1000);
    return () => timer();
  }, []);

  const load = useCallback(async () => {
    if (!publicKey) {
      setRows([]);
      setLoading(false);
      return;
    }
    if (loadInFlight.current) return;
    loadInFlight.current = true;
    try {
      const listings = await tier2FetchMarkets();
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
      if (!marketInfos || !positionInfos) {
        throw new Error('chain read failed');
      }
      const next: PositionRow[] = [];
      validListings.forEach((listing, i) => {
        const marketInfo = marketInfos[i];
        const positionInfo = positionInfos[i];
        if (!marketInfo || marketInfo.data.length < 220) return;
        if (!positionInfo || positionInfo.data.length < 104) return;
        try {
          const market = decodeTier2Market(marketAddresses[i], marketInfo.data);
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
      const sig = await sendTransaction(tx, connection);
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
    const duration = formatTier2DurationLabel(
      listing.durationSecs ?? (market.closeTs > market.createdTs
        ? market.closeTs - market.createdTs
        : null),
    );
    const payoutIfClosedNow = (stake: number, sidePool: number) =>
      sidePool > 0 ? (stake / sidePool) * pool * 0.98 : 0;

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
        </span>
        <span className="creator-row-fee">
          {position.claimed
            ? 'Claimed.'
            : live
              ? `Payout if it closed now: ${yesStake > 0 ? `Yes wins ${formatUsdc(payoutIfClosedNow(yesStake, yesPool))} USDC` : ''}${yesStake > 0 && noStake > 0 ? ', ' : ''}${noStake > 0 ? `No wins ${formatUsdc(payoutIfClosedNow(noStake, noPool))} USDC` : ''}. Held until close, payout moves as bets come in.`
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
      </div>
    );
  }

  return (
    <section className="card" id="my-long-tail-bets">
      <h2>My Long Tail bets</h2>
      <p>
        Every Long Tail position this wallet holds, read from the chain.
        Shares are held until the market closes, there is no sell back
        before close. Winners claim here after the result.
      </p>
      {notice && <p role="status">{notice}</p>}
      {loading && rows.length === 0 && <p>Loading your Long Tail bets...</p>}
      {listError && rows.length === 0 && <p>{listError}</p>}
      {!loading && !listError && rows.length === 0 && (
        <div>
          <p>No Long Tail bets yet.</p>
          <button type="button" className="btn green" onClick={onOpenLongTail}>
            Bet on Long Tail
          </button>
        </div>
      )}
      {liveRows.length > 0 && <div className="creator-rows">{liveRows.map(renderRow)}</div>}
      {closedRows.length > 0 && <div className="creator-rows">{closedRows.map(renderRow)}</div>}
    </section>
  );
}
