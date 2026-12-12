// My Long Tail, 11 Dec 2026. The creator view on the profile
// page: series legs the connected wallet created, and the fees
// they earned. The creator fee is 0.5 percent of the pool and
// the program pays it straight to the creator wallet at
// resolve, so there is no claim button here, only the record.
// Void markets pay no fee. The live count is distinct series,
// a legacy row with no series counts as one, and total fees
// aggregate every leg. Pool totals and status come from
// the chain in one batched read, same as the Long Tail rows,
// so the fee shown is exact, never a cached listing number.
//
// History comes from the profile list: every recorded market,
// limit 1000, with no 24 hour public visibility cut, so created
// series and creator fees stay here after a series leaves the
// public Long Tail list.
import { useCallback, useEffect, useRef, useState } from 'react';
import { PublicKey } from '@solana/web3.js';
import {
  TIER2_CREATOR_FEE_BPS,
  TIER2_MAX_LIVE_CREATED,
  TIER2_SIDE_YES,
  decodeTier2Market,
  fetchTier2Accounts,
  formatTier2DurationLabel,
  formatTokenPriceUsd,
  tier2CloseBoundaryPhrase,
  tier2CreatorFeeBaseUnits,
  tier2FetchProfileMarkets,
  tier2NominalDurationSecs,
  type Tier2MarketListing,
  type Tier2MarketState,
} from './lib/tier2';
import { pollWhileVisible } from './lib/polling';

function formatTimeLeft(secs: number): string {
  if (secs <= 0) return 'Closed';
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m left`;
  return `${m}m ${String(s).padStart(2, '0')}s left`;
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

function formatUsdc(value: number): string {
  return value.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

interface CreatorMarketsProps {
  publicKey: PublicKey | null;
  onOpenLongTail: () => void;
}

export default function CreatorMarkets({ publicKey, onOpenLongTail }: CreatorMarketsProps) {
  const [listings, setListings] = useState<Tier2MarketListing[]>([]);
  const [chainMarkets, setChainMarkets] = useState<Record<string, Tier2MarketState>>({});
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState('');
  const [nowSecs, setNowSecs] = useState(Math.floor(Date.now() / 1000));
  const loadInFlight = useRef(false);

  useEffect(() => {
    const timer = pollWhileVisible(() => setNowSecs(Math.floor(Date.now() / 1000)), 1000);
    return () => timer();
  }, []);

  const load = useCallback(async () => {
    if (!publicKey) {
      setListings([]);
      setChainMarkets({});
      setLoading(false);
      return;
    }
    if (loadInFlight.current) return;
    loadInFlight.current = true;
    try {
      const rows = await tier2FetchProfileMarkets();
      const mine = rows.filter((row) => row.creator === publicKey.toBase58());
      setListings(mine);
      setListError('');
      const addresses: PublicKey[] = [];
      for (const row of mine) {
        try {
          addresses.push(new PublicKey(row.address));
        } catch {
          // A listing with a bad address shows no pool total.
        }
      }
      const infos = await fetchTier2Accounts(addresses);
      if (infos) {
        setChainMarkets((prev) => {
          const next: Record<string, Tier2MarketState> = {};
          addresses.forEach((address, i) => {
            const key = address.toBase58();
            const info = infos[i];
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
    } catch {
      setListError('Your created markets are unavailable right now. Trying again.');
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

  if (!publicKey) return null;

  // The chain read wins over the listing when both exist, same
  // as the Long Tail rows.
  const statusOf = (row: Tier2MarketListing): number => {
    const chain = chainMarkets[row.address];
    return chain ? chain.status : row.status;
  };
  const closeTsOf = (row: Tier2MarketListing): number => {
    const chain = chainMarkets[row.address];
    return chain ? chain.closeTs : row.closeTs;
  };
  const isLive = (row: Tier2MarketListing): boolean =>
    statusOf(row) === 0 && closeTsOf(row) > nowSecs;
  const poolBaseOf = (row: Tier2MarketListing): bigint | null => {
    const chain = chainMarkets[row.address];
    if (chain) return chain.yesTotal + chain.noTotal;
    if (row.yesPoolUsdc !== null && row.noPoolUsdc !== null) {
      return BigInt(Math.round((row.yesPoolUsdc + row.noPoolUsdc) * 1_000_000));
    }
    return null;
  };

  const liveRows = listings.filter(isLive);
  const closedRows = listings.filter((row) => !isLive(row));
  // Live series, not live legs: legs sharing a series count
  // once, a legacy row with no series counts as one series.
  const liveSeriesCount = new Set(
    liveRows.map((row) => row.seriesId || row.address),
  ).size;
  const durationSecsOf = (row: Tier2MarketListing): number | null => {
    if (row.durationSecs) return row.durationSecs;
    const chain = chainMarkets[row.address];
    if (chain) return tier2NominalDurationSecs(chain.createdTs, chain.closeTs);
    if (row.createdTs) return tier2NominalDurationSecs(row.createdTs, closeTsOf(row));
    return null;
  };
  const durationLabelOf = (row: Tier2MarketListing): string =>
    formatTier2DurationLabel(durationSecsOf(row));

  // Total fees earned: resolved markets only, exact from chain
  // pool totals. A resolved market whose chain read has not
  // landed yet joins the total on the next refresh.
  let totalFeesBase = 0n;
  for (const row of listings) {
    if (statusOf(row) !== 1) continue;
    const poolBase = poolBaseOf(row);
    if (poolBase !== null) totalFeesBase += tier2CreatorFeeBaseUnits(poolBase);
  }
  const totalFeesUsdc = Number(totalFeesBase) / 1_000_000;

  function renderRow(row: Tier2MarketListing) {
    const chain = chainMarkets[row.address];
    const status = statusOf(row);
    const closeTs = closeTsOf(row);
    const live = isLive(row);
    const poolBase = poolBaseOf(row);
    const poolUsdc = poolBase !== null ? Number(poolBase) / 1_000_000 : null;
    const feeUsdc = poolBase !== null
      ? Number(tier2CreatorFeeBaseUnits(poolBase)) / 1_000_000
      : null;
    const startPrice = chain
      ? Number(chain.startPriceMicroUsd) / 1_000_000
      : row.startPriceUsd;
    const closePrice = chain && chain.closePriceMicroUsd > 0n
      ? Number(chain.closePriceMicroUsd) / 1_000_000
      : row.closePriceUsd;
    const winningSide = chain ? chain.winningSide : row.winningSide;
    const startPriceTs = chain?.startPriceTs ?? row.startPriceTs;
    const closePriceTs = chain?.closePriceTs ?? row.closePriceTs;

    return (
      <button
        key={row.address}
        type="button"
        className="creator-row"
        onClick={onOpenLongTail}
      >
        <span className="creator-row-main">
          {row.image ? <img src={row.image} alt="" width="28" height="28" /> : null}
          <span className="creator-row-name">
            <strong>
              {row.symbol}
              {durationLabelOf(row) ? (
                <span className="creator-row-duration">{durationLabelOf(row)}</span>
              ) : null}
            </strong>
            <span>{row.name}</span>
          </span>
          <span className="creator-row-status">
            {live
              ? `Live, ${formatTimeLeft(closeTs - nowSecs)}`
              : status === 1
                ? `Closed, ${winningSide === TIER2_SIDE_YES ? 'Yes' : 'No'} won`
                : status === 2
                  ? 'Void'
                  : 'Closed, waiting for result'}
          </span>
        </span>
        <span className="creator-row-detail">
          Pool {poolUsdc !== null ? `${formatUsdc(poolUsdc)} USDC` : 'loading'}
          {' · '}started {formatTokenPriceUsd(startPrice, closePrice ?? undefined)}
          {startPriceTs ? `, price stamped ${formatTs(startPriceTs)}` : ''}
          {' · '}{live ? 'closes' : 'closed'} {formatTs(closeTs)}
          {tier2CloseBoundaryPhrase(closeTs, durationSecsOf(row))}
          {status === 1 && closePrice ? ` · closed ${formatTokenPriceUsd(closePrice, startPrice)}` : ''}
          {closePriceTs ? `, settlement price stamped ${formatTs(closePriceTs)}` : ''}
        </span>
        <span className="creator-row-fee">
          {status === 2
            ? 'No fee. Market cancelled, bets refunded.'
            : status === 1
              ? feeUsdc !== null
                ? `Fee earned ${formatUsdc(feeUsdc)} USDC. Paid to your wallet when the result is final.`
                : 'Fee earned loading. Paid to your wallet when the result is final.'
              : feeUsdc !== null
                ? `Fee if it closed now: ${formatUsdc(feeUsdc)} USDC, moves until close`
                : 'Checking fee'}
        </span>
      </button>
    );
  }

  return (
    <section className="card" id="my-long-tail">
      <h2>My Long Tail</h2>
      <div className="creator-total">
        <div className="creator-total-big">{formatUsdc(totalFeesUsdc)} USDC</div>
        <div className="creator-total-lbl">Total earned from creator fees</div>
        <p>
          {liveSeriesCount} of {TIER2_MAX_LIVE_CREATED} live market groups. Creator fees
          are {TIER2_CREATOR_FEE_BPS / 100} percent of the pool, paid to your wallet automatically when a market
          resolves, across every leg of your markets. There is nothing to claim.
          Markets leave the public Long Tail list 24 hours after creation,
          your created markets and fees stay here after that.
        </p>
      </div>
      {loading && listings.length === 0 && <p>Loading your created markets...</p>}
      {listError && listings.length === 0 && <p>{listError}</p>}
      {!loading && !listError && listings.length === 0 && (
        <div>
          <p>You have not created markets yet.</p>
          <button type="button" className="btn green" onClick={onOpenLongTail}>
            Create markets on Long Tail
          </button>
        </div>
      )}
      {liveRows.length > 0 && (
        <div className="creator-rows">{liveRows.map(renderRow)}</div>
      )}
      {closedRows.length > 0 && (
        <div className="creator-rows">{closedRows.map(renderRow)}</div>
      )}
    </section>
  );
}
