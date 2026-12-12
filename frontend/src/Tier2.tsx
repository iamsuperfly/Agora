// Long Tail section, Tier 2, 11 Dec 2026. User-created
// series: one market per duration in the program config, will
// the price go up or down, Yes up, No down. Live listings are
// grouped by series into one token card with duration tabs,
// and the selected leg renders the row, bet panel, shares and
// pools. Browsing and token checking need no wallet, the
// wallet gate sits at create, place bet and claim, same as
// Tier 1. Legs close at UTC calendar boundaries for their
// nominal duration, rolling one boundary when under 300
// seconds remains, and a series is public here for 24 hours
// from its earliest leg creation, then gone even if a leg
// is open or unclaimed. Claims after that live in the
// profile. Market rows merge the API listing with the on-chain
// pool totals, so the Yes and No pools and the payout preview
// always come from the chain, never from a cached listing.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Connection, PublicKey, Transaction } from '@solana/web3.js';
import { confirmTransactionHttps, usdcToBaseUnits } from './lib/solana';
import { sendWalletTransaction } from './lib/walletTx';
import {
  TIER2_MAX_BET_USDC,
  TIER2_MIN_BET_USDC,
  TIER2_SIDE_NO,
  TIER2_SIDE_YES,
  decodeTier2Market,
  decodeTier2Position,
  fetchTier2Accounts,
  fetchTier2Config,
  formatTier2DurationLabel,
  formatTokenPriceUsd,
  tier2AlignedCloseTs,
  tier2CheckToken,
  tier2ClaimIx,
  tier2ClaimableUsdc,
  tier2PrepareCreate,
  tier2EnsureUsdcAtaIx,
  tier2FetchLivePrices,
  tier2FetchMarkets,
  tier2CloseBoundaryPhrase,
  tier2NominalDurationSecs,
  tier2EffectivePoolUsdc,
  tier2PayoutPreviewUsdc,
  tier2WinPayoutUsdc,
  tier2PlaceBetIx,
  tier2PlainTxError,
  tier2PositionPda,
  tier2RecordSeries,
  tier2SharePriceCents,
  tier2SharesForStake,
  tier2SharesHeld,
  type Tier2CheckResult,
  type Tier2Config,
  type Tier2MarketListing,
  type Tier2MarketState,
  type Tier2PreparedCreate,
  type Tier2PositionState,
} from './lib/tier2';
import { pollWhileVisible } from './lib/polling';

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
  const [config, setConfig] = useState<Tier2Config | null>(null);
  // Prepared series waiting for the creator signature. The
  // fee, seed and durations shown at this step come from the
  // API config read, and the sign wording follows how many
  // transactions the prepared series actually carries.
  const [prepared, setPrepared] = useState<Tier2PreparedCreate | null>(null);
  // Selected leg per series card, keyed by series group.
  const [selectedLeg, setSelectedLeg] = useState<Record<string, string>>({});
  const loadInFlight = useRef(false);

  useEffect(() => {
    const timer = pollWhileVisible(() => setNowSecs(Math.floor(Date.now() / 1000)), 1000);
    return () => timer();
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
      setListError('Long Tail markets are unavailable right now. Trying again.');
    } finally {
      setLoading(false);
      loadInFlight.current = false;
    }
  }, [publicKey]);

  useEffect(() => {
    void fetchTier2Config().then((c) => { if (c) setConfig(c); });
    void load();
    const timer = pollWhileVisible(() => void load(), 15_000);
    return () => timer();
  }, [load]);

  // A market counts as live when the chain says open and the
  // close is still ahead. The chain read wins over the
  // listing when both exist.
  const statusOf = (row: Tier2MarketListing): number => {
    const chain = chainMarkets[row.address];
    return chain ? chain.status : row.status;
  };
  const closeTsOf = (row: Tier2MarketListing): number => {
    const chain = chainMarkets[row.address];
    return chain ? chain.closeTs : row.closeTs;
  };
  // A series is public for 24 hours from its earliest leg
  // creation, then it leaves this list completely, even if
  // a leg is still open or a payout is unclaimed. Closed
  // legs inside the window show below. The API already
  // applies this rule, the same check runs here so a stale
  // listing never outlives the window between polls. After
  // the window, claims stay reachable in the profile.
  const SERIES_SHOW_SECS = 24 * 3600;
  const createdTsOf = (row: Tier2MarketListing): number => {
    const chain = chainMarkets[row.address];
    if (chain && chain.createdTs > 0) return chain.createdTs;
    if (row.createdTs) return row.createdTs;
    if (row.createdAt) {
      const parsed = Math.floor(Date.parse(row.createdAt) / 1000);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    if (row.durationSecs) return closeTsOf(row) - row.durationSecs;
    return closeTsOf(row);
  };
  // Series creation is the earliest leg creation in the
  // group, a legacy market stands on its own creation.
  const seriesCreatedTs = new Map<string, number>();
  for (const row of listings) {
    const key = row.seriesId || row.address;
    const created = createdTsOf(row);
    const known = seriesCreatedTs.get(key);
    if (known === undefined || created < known) seriesCreatedTs.set(key, created);
  }
  const isPublic = (row: Tier2MarketListing): boolean => {
    const seriesCreated = seriesCreatedTs.get(row.seriesId || row.address) ?? createdTsOf(row);
    if (nowSecs >= seriesCreated + SERIES_SHOW_SECS) return false;
    return !row.visibleUntilTs || nowSecs < row.visibleUntilTs;
  };
  const publicRows = listings.filter(isPublic);
  const liveRows = publicRows.filter(
    (row) => statusOf(row) === 0 && closeTsOf(row) > nowSecs,
  );
  const closedRows = publicRows.filter(
    (row) => !(statusOf(row) === 0 && closeTsOf(row) > nowSecs),
  );

  // Leg duration from the listing, or from the chain created
  // and close times for a legacy row recorded before durations
  // were stored. Labels always derive from these seconds.
  const durationOf = (row: Tier2MarketListing): number | null => {
    if (row.durationSecs) return row.durationSecs;
    const chain = chainMarkets[row.address];
    if (chain) return tier2NominalDurationSecs(chain.createdTs, chain.closeTs);
    if (row.createdTs) return tier2NominalDurationSecs(row.createdTs, closeTsOf(row));
    if (row.createdAt) {
      const created = Math.floor(Date.parse(row.createdAt) / 1000);
      if (Number.isFinite(created)) return tier2NominalDurationSecs(created, closeTsOf(row));
    }
    return null;
  };
  // Group legs into one card per series, legacy rows on their
  // own. Legs sort by duration, shortest first, so the tabs
  // read in closing order.
  const groupRows = (rows: Tier2MarketListing[]): { key: string; legs: Tier2MarketListing[] }[] => {
    const groups = new Map<string, Tier2MarketListing[]>();
    for (const row of rows) {
      const key = row.seriesId || row.address;
      const legs = groups.get(key);
      if (legs) legs.push(row);
      else groups.set(key, [row]);
    }
    return [...groups.entries()].map(([key, legs]) => ({
      key,
      legs: [...legs].sort(
        (a, b) =>
          (durationOf(a) ?? Number.MAX_SAFE_INTEGER) -
            (durationOf(b) ?? Number.MAX_SAFE_INTEGER) ||
          closeTsOf(a) - closeTsOf(b),
      ),
    }));
  };
  const liveGroups = groupRows(liveRows);
  const closedGroups = groupRows(closedRows);

  async function runTx(label: string, build: () => Promise<Transaction>): Promise<string | null> {
    if (!publicKey) {
      onNeedWallet();
      return null;
    }
    setBusy(label);
    setNotice('');
    try {
      const tx = await build();
      const sig = await sendWalletTransaction(tx, connection, publicKey, sendTransaction, () =>
        setNotice('Waiting for your wallet approval. Approve in your wallet to continue.'),
      );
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
    setPrepared(null);
    try {
      const [result, freshConfig] = await Promise.all([
        tier2CheckToken(mint, publicKey?.toBase58()),
        fetchTier2Config().catch(() => null),
      ]);
      if (freshConfig) setConfig(freshConfig);
      setCheck(result);
    } catch {
      setCheckError('The token check could not run, try again.');
    } finally {
      setChecking(false);
    }
  }

  // Step one of creating: the API re-runs every check, reads
  // the fee, seed and durations from the program config,
  // builds the series transactions and co-signs as recorder.
  // Nothing is signed yet. The prepared step below shows the
  // exact fee and seed from that config read, the duration
  // labels, and whether signing is once or once per
  // transaction, before the wallet opens.
  async function onPrepareCreate() {
    if (!check?.token || !check.ok) return;
    if (!publicKey) {
      onNeedWallet();
      return;
    }
    setBusy('Get markets ready');
    setNotice('');
    try {
      const ready = await tier2PrepareCreate(check.token.mint, publicKey.toBase58());
      setPrepared(ready);
    } catch (err) {
      setNotice(
        err instanceof Error && err.message
          ? err.message
          : 'Could not get the markets ready, try again.',
      );
    } finally {
      setBusy('');
    }
  }

  // Step two: send each prepared transaction in order, fee leg
  // first, then record the whole series so the list and the
  // keeper see every leg.
  async function onSignPrepared() {
    if (!prepared || !publicKey) return;
    const ready = prepared;
    const signatures: string[] = [];
    setNotice('');
    try {
      for (let i = 0; i < ready.transactions.length; i += 1) {
        setBusy(
          ready.transactions.length > 1
            ? `Create markets, step ${i + 1} of ${ready.transactions.length}`
            : 'Create markets',
        );
        const tx = Transaction.from(Buffer.from(ready.transactions[i], 'base64'));
        const sig = await sendWalletTransaction(tx, connection, publicKey, sendTransaction, () =>
          setNotice('Waiting for your wallet approval. Approve in your wallet to continue.'),
        );
        await confirmTransactionHttps(connection, sig);
        signatures.push(sig);
      }
    } catch (err) {
      const plain = tier2PlainTxError(err);
      setPrepared(null);
      setNotice(
        signatures.length > 0
          ? `Only part of the markets were created, ${signatures.length} of ${ready.transactions.length} steps done. Check the list below before trying again.${plain ? ` ${plain}` : ''}`
          : plain
            ? `Creating markets failed. ${plain}`
            : 'Creating markets failed, try again.',
      );
      void load();
      return;
    } finally {
      setBusy('');
    }
    // Read every leg back for its close time, then record the
    // series. A leg whose chain read has not landed falls back
    // to the expected aligned close from prepare, or the same
    // UTC calendar boundary calculation from now, and the
    // server still verifies the exact close time on chain.
    const legs = await Promise.all(
      ready.markets.map(async (leg) => {
        let closeTs =
          leg.closeTs ??
          tier2AlignedCloseTs(leg.durationSecs, Math.floor(Date.now() / 1000));
        try {
          const infos = await fetchTier2Accounts([new PublicKey(leg.address)]);
          const info = infos?.[0];
          if (info && info.data.length >= 220) {
            closeTs = decodeTier2Market(new PublicKey(leg.address), info.data).closeTs;
          }
        } catch {
          // Keep the duration based fallback above.
        }
        return { ...leg, closeTs };
      }),
    );
    const labels = [...ready.markets]
      .sort((a, b) => a.durationSecs - b.durationSecs)
      .map((leg) => formatTier2DurationLabel(leg.durationSecs))
      .filter(Boolean)
      .join(', ');
    try {
      await tier2RecordSeries({
        seriesId: ready.seriesId,
        markets: legs,
        mint: ready.token.mint,
        coingeckoId: ready.token.coingeckoId,
        name: ready.token.name,
        symbol: ready.token.symbol,
        image: ready.token.image,
        creator: publicKey.toBase58(),
        startPriceUsd: ready.startPriceUsd,
        startPriceTs: ready.startPriceTs,
        createTx: signatures[0],
      });
      setNotice(`Markets live for ${ready.token.symbol}: ${labels}.`);
    } catch {
      setNotice(
        'Your markets were created, but they are not showing in the list yet. Check back in a moment.',
      );
    }
    setPrepared(null);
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
    const yesPool = chain ? Number(chain.yesTotal) / 1_000_000 : row.yesPoolUsdc;
    const noPool = chain ? Number(chain.noTotal) / 1_000_000 : row.noPoolUsdc;
    const pool = yesPool !== null && noPool !== null ? yesPool + noPool : null;
    const effectivePool = chain
      ? tier2EffectivePoolUsdc(chain)
      : row.effectivePoolUsdc ?? pool;
    const startPrice = chain
      ? Number(chain.startPriceMicroUsd) / 1_000_000
      : row.startPriceUsd;
    const startPriceTs = chain?.startPriceTs ?? row.startPriceTs;
    const closePriceTs = chain?.closePriceTs ?? row.closePriceTs;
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
        effectivePool ?? pool,
        pool,
      )
      : null;
    // Pool split percent per side. This is not a sell price:
    // a sell is priced from live win chance, so the two can
    // differ a lot when the pool is one-sided.
    const yesCents = pool !== null && yesPool !== null ? tier2SharePriceCents(yesPool, pool) : null;
    const noCents = pool !== null && noPool !== null ? tier2SharePriceCents(noPool, pool) : null;
    const panelSidePool = panelSide === TIER2_SIDE_YES ? yesPool : noPool;
    const panelShares = pool !== null && panelSidePool !== null && stakeValid
      ? tier2SharesForStake(stakeNum, panelSidePool, pool)
      : null;
    const panelCents = pool !== null && panelSidePool !== null && stakeValid
      ? tier2SharePriceCents(panelSidePool + stakeNum, pool + stakeNum)
      : null;

    return (
      <div key={row.address} className="t2-market" id={`t2-${row.address}`}>
        <div className={`market-row t2-row${isLive ? '' : ' t2-row-closed'}`}>
          <p className="market-question">
            Will {row.symbol} go up or down
            {formatTier2DurationLabel(durationOf(row))
              ? ` at the ${formatTier2DurationLabel(durationOf(row))} close`
              : ''}
            ? Yes is up, No is down.{' '}
            {isLive
              ? `Closes ${formatTs(closeTs)}${tier2CloseBoundaryPhrase(closeTs, durationOf(row))}, ${formatTimeLeft(closeTs - nowSecs)}.`
              : status === 1
                ? `Closed ${formatTs(closeTs)}. ${chain?.winningSide === TIER2_SIDE_YES || row.winningSide === TIER2_SIDE_YES ? 'Yes' : 'No'} won.`
                : status === 2
                  ? 'Void. Refunds are open.'
                  : 'Closed. Waiting for result.'}
          </p>
          <div className="market-name t2-name">
            {row.image ? <img src={row.image} alt="" width="28" height="28" /> : null}
            <span>
              <strong>{row.symbol}</strong>
              <span>{row.name}</span>
            </span>
          </div>
          <div className="market-price">
            {live ? formatTokenPriceUsd(live.priceUsd, startPrice) : 'Price unavailable'}
            <span className={`price-age ${liveAge !== null && liveAge <= FRESH_PRICE_MAX_AGE_SECS ? 'fresh' : 'stale'}`}>
              {liveAge === null ? 'waiting for price update' : `updated ${formatPriceAge(liveAge)} ago`}
            </span>
            <span className="t2-start">
              started {formatTokenPriceUsd(startPrice, live?.priceUsd)}
              {startPriceTs ? `, price stamped ${formatTs(startPriceTs)}` : ''}
            </span>
          </div>
          <div className="t2-pools">
            <span>Yes pool {yesPool !== null ? `${formatUsdc(yesPool)} USDC${yesCents !== null ? `, ${yesCents}%` : ''}` : 'loading'}</span>
            <span>No pool {noPool !== null ? `${formatUsdc(noPool)} USDC${noCents !== null ? `, ${noCents}%` : ''}` : 'loading'}</span>
          </div>
          {isLive ? (
            <>
              <button
                type="button"
                disabled={!!busy}
                className={`odds-btn yes${panelOpen && panelSide === TIER2_SIDE_YES ? ' selected' : ''}`}
                onClick={() => setBetPanel(panelOpen && panelSide === TIER2_SIDE_YES ? null : { address: row.address, side: TIER2_SIDE_YES })}
              >
                Yes{yesCents !== null ? ` ${yesCents}%` : ''}
              </button>
              <button
                type="button"
                disabled={!!busy}
                className={`odds-btn no${panelOpen && panelSide === TIER2_SIDE_NO ? ' selected' : ''}`}
                onClick={() => setBetPanel(panelOpen && panelSide === TIER2_SIDE_NO ? null : { address: row.address, side: TIER2_SIDE_NO })}
              >
                No{noCents !== null ? ` ${noCents}%` : ''}
              </button>
            </>
          ) : (
            <div className="t2-closed-note">
              {status === 1 && (chain?.closePriceMicroUsd || row.closePriceUsd)
                ? `close ${formatTokenPriceUsd(chain && chain.closePriceMicroUsd > 0n ? Number(chain.closePriceMicroUsd) / 1_000_000 : row.closePriceUsd ?? 0, startPrice)}${closePriceTs ? `, price stamped ${formatTs(closePriceTs)}` : ''}`
                : ''}
            </div>
          )}
        </div>
        {isLive && panelOpen && (
          <div className="t2-bet-panel">
            {isCreator ? (
              <p>You created this market, so you cannot bet on it. You earn a share of the pool when it settles.</p>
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
                {preview !== null && panelShares !== null ? (
                  <p>
                    {formatUsdc(stakeNum)} USDC buys about {panelShares.toFixed(2)}{' '}
                    {panelSide === TIER2_SIDE_YES ? 'Yes' : 'No'} shares
                    {panelCents !== null ? `, pool split ${panelCents}% after your bet` : ''}. If{' '}
                    {panelSide === TIER2_SIDE_YES ? 'Yes' : 'No'} wins, payout is about{' '}
                    {formatUsdc(preview)} USDC if it closed now, after the pool fee.
                    Payout moves until close.
                  </p>
                ) : (
                  <p>Enter an amount between {TIER2_MIN_BET_USDC} and {TIER2_MAX_BET_USDC} USDC to see shares and the payout if it closed now. The final payout moves until close.</p>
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
              Your shares: {position.yesAmount > 0n && pool !== null && yesPool !== null ? `${tier2SharesHeld(Number(position.yesAmount) / 1_000_000, yesPool, pool).toFixed(2)} Yes (${formatUsdc(Number(position.yesAmount) / 1_000_000)} USDC staked)` : ''}
              {position.yesAmount > 0n && position.noAmount > 0n ? ', ' : ''}
              {position.noAmount > 0n && pool !== null && noPool !== null ? `${tier2SharesHeld(Number(position.noAmount) / 1_000_000, noPool, pool).toFixed(2)} No (${formatUsdc(Number(position.noAmount) / 1_000_000)} USDC staked)` : ''}
              {position.claimed ? '. Claimed.' : ''}
            </p>
            {!position.claimed && pool !== null && yesPool !== null && noPool !== null && (
              <p>
                Payout if it closed now:{' '}
                {position.yesAmount > 0n ? `Yes wins ${formatUsdc(tier2WinPayoutUsdc(Number(position.yesAmount) / 1_000_000, yesPool, pool, effectivePool ?? pool))} USDC` : ''}
                {position.yesAmount > 0n && position.noAmount > 0n ? ', ' : ''}
                {position.noAmount > 0n ? `No wins ${formatUsdc(tier2WinPayoutUsdc(Number(position.noAmount) / 1_000_000, noPool, pool, effectivePool ?? pool))} USDC` : ''}
                . Payout moves until close.
              </p>
            )}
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

  // One token card per series: duration tabs across the top,
  // the selected leg renders the existing row, bet panel,
  // shares and pools underneath. A legacy single market has no
  // tabs and renders its row directly.
  function renderGroup(group: { key: string; legs: Tier2MarketListing[] }) {
    const selected =
      group.legs.find((leg) => leg.address === selectedLeg[group.key]) || group.legs[0];
    if (group.legs.length === 1) return renderRow(selected);
    return (
      <div key={group.key} className="t2-series">
        <div className="t2-duration-tabs" role="tablist" aria-label={`${selected.symbol} durations`}>
          {group.legs.map((leg) => {
            const label = formatTier2DurationLabel(durationOf(leg));
            const active = leg.address === selected.address;
            return (
              <button
                key={leg.address}
                type="button"
                role="tab"
                aria-selected={active}
                className={`t2-duration-tab${active ? ' active' : ''}`}
                onClick={() =>
                  setSelectedLeg((prev) => ({ ...prev, [group.key]: leg.address }))
                }
              >
                {label || 'Market'}
              </button>
            );
          })}
        </div>
        {renderRow(selected)}
      </div>
    );
  }

  const configLabels = config
    ? [...config.seriesDurationsSecs]
        .sort((a, b) => a - b)
        .map((secs) => formatTier2DurationLabel(secs))
        .filter(Boolean)
    : [];
  const configSeedTotal =
    config && config.seriesDurationsSecs.length > 0
      ? config.seedUsdc * config.seriesDurationsSecs.length
      : null;

  return (
    <div className="t2-section">
      {busy && <p className="notice" role="status">Working: {busy}</p>}
      {notice && <div className="notice" role="status">{notice}</div>}

      <section className="card" id="t2-create">
        <h2>Create a Market</h2>
        <p>
          Any asset CoinGecko knows can get markets. Paste a Solana token contract
          address, Agora checks it, you sign once, and the markets open
          {configLabels.length > 0
            ? ` with ${configLabels.join(', ')} markets`
            : ' with markets at different durations'}
          , all from the same starting price. Each leg closes at the next UTC
          calendar boundary for its duration, rolling to the following boundary
          if under 5 minutes remains, so check the exact close time on each leg.
          Each pool is seeded half Yes and half No. You earn a share of each
          pool and cannot bet on your own markets. Markets show here for 24
          hours from creation, then they leave this list. Your profile keeps them
          for claims and creator fees after that.
        </p>
        <label htmlFor="t2-mint">Token contract address</label>
        <input
          id="t2-mint"
          value={mintInput}
          onChange={(e) => {
            setMintInput(e.target.value);
            setCheck(null);
            setCheckError('');
            setPrepared(null);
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
              {check.token.mintAuthorityRevoked ? 'Supply is fixed, no more can be created' : 'Supply is not fixed, more can still be created'} ·
              {check.token.freezeAuthorityRevoked ? 'wallets cannot be frozen' : 'wallets can still be frozen'}
            </p>
            {check.creatorLiveCount !== null && publicKey && (
              <p>You have {check.creatorLiveCount} live market groups.</p>
            )}
            {config && configLabels.length > 0 && configSeedTotal !== null && (
              <p>
                Markets: {configLabels.join(', ')}. Fee {config.creatorFeeSol} SOL once.
                Seed {config.seedUsdc} USDC per market, {configSeedTotal} USDC in total.
              </p>
            )}
          </div>
        )}
        {check && check.liveMarket && (
          <p>
            This token already has a live market groups.{' '}
            <a href={`#t2-${check.liveMarket.address}`}>Go to those markets and bet there.</a>
          </p>
        )}
        {check && !check.ok && check.reasons.length > 0 && (
          <div>
            <p>These markets cannot be created:</p>
            {check.reasons.map((reason) => (
              <p key={reason}>{reason}</p>
            ))}
          </div>
        )}
        {check?.ok && check.token && !check.liveMarket && !prepared && (
          <div>
            <p>
              The starting price is a fresh live price fetched when the markets are
              prepared, about {formatTokenPriceUsd(check.token.priceUsd)} now, with
              its exact timestamp stored on every leg. A price over 5 minutes old
              is refused. You earn a share of each pool at settlement and cannot
              bet on these markets.
            </p>
            <button type="button" className="btn green" disabled={!!busy} onClick={() => void onPrepareCreate()}>
              {publicKey ? 'Create markets' : 'Connect wallet to create'}
            </button>
          </div>
        )}
        {prepared && (
          <div className="info-panel">
            <p>
              <strong>{prepared.token.symbol}</strong> markets ready:{' '}
              {[...prepared.markets]
                .sort((a, b) => a.durationSecs - b.durationSecs)
                .map((leg) => formatTier2DurationLabel(leg.durationSecs))
                .filter(Boolean)
                .join(', ')}
              . Starting price {formatTokenPriceUsd(prepared.startPriceUsd)}
              {prepared.startPriceTs
                ? `, price stamped ${formatTs(prepared.startPriceTs)}`
                : ''}
              .
            </p>
            <p>
              Expected closes at the UTC calendar boundaries:{' '}
              {[...prepared.markets]
                .sort((a, b) => a.durationSecs - b.durationSecs)
                .map(
                  (leg) =>
                    `${formatTier2DurationLabel(leg.durationSecs)} closes ${
                      leg.closeTs ? formatTs(leg.closeTs) : 'at its boundary'
                    }`,
                )
                .join(', ')}
              . Signing slowly across a boundary can move a close to the next
              boundary, the exact close shows on the leg once it is live.
            </p>
            <p>
              Fee {prepared.creatorFeeSol} SOL once for the markets. Seed{' '}
              {prepared.seedUsdcPerMarket} USDC per market, {prepared.seriesSeedUsdc} USDC
              in total, half Yes and half No in each market.
            </p>
            <p>
              {prepared.transactions.length === 1
                ? 'You sign once in your wallet and the markets go live.'
                : `Sign each step in your wallet, in order, and the markets go live.`}
            </p>
            <button type="button" className="btn green" disabled={!!busy} onClick={() => void onSignPrepared()}>
              {prepared.transactions.length === 1
                ? `Sign once, pay ${prepared.creatorFeeSol} SOL`
                : `Sign each step, pay ${prepared.creatorFeeSol} SOL once`}
            </button>
            <button type="button" className="btn" disabled={!!busy} onClick={() => setPrepared(null)}>
              Cancel
            </button>
          </div>
        )}
      </section>

      <section className="market-list" aria-label="Long Tail">
        <h2>Long Tail</h2>
        <p className="market-note">
          Each token has markets at different durations. Pick a duration: will the
          price go up or down by that close? Yes is up, No is down. Legs close at
          UTC calendar boundaries, so the exact close time on the leg is what
          counts, not the duration label alone. Bets are{' '}
          {TIER2_MIN_BET_USDC} to {TIER2_MAX_BET_USDC} USDC, winners split the pool.
          Markets are public here for 24 hours from creation, then they leave this
          list even if a leg is open or unclaimed. Claim from your profile after
          that.
        </p>
        {loading && listings.length === 0 && (
          <>
            <p className="market-note">Loading Long Tail markets...</p>
            {[0, 1].map((i) => (
              <div key={i} className="t2-market" aria-hidden="true">
                <div className="market-row t2-row">
                  <p className="market-question">Loading market...</p>
                  <div className="market-name t2-name"><span><strong>Loading</strong><span>token</span></span></div>
                  <div className="market-price">--</div>
                  <div className="t2-pools"><span>Yes pool loading</span><span>No pool loading</span></div>
                  <button type="button" disabled className="odds-btn yes stale">Yes</button>
                  <button type="button" disabled className="odds-btn no stale">No</button>
                </div>
              </div>
            ))}
          </>
        )}
        {listError && listings.length === 0 && <p className="market-note">{listError}</p>}
        {!loading && !listError && liveGroups.length === 0 && (
          <p className="market-note">No live Long Tail markets yet. Create the first ones above.</p>
        )}
        {liveGroups.map(renderGroup)}
      </section>

      {closedGroups.length > 0 && (
        <section className="market-list" aria-label="Closed Long Tail markets">
          <h2>Closed Long Tail markets</h2>
          <p className="market-note">
            Closed legs inside the 24 hour public window. Settlement uses the
            CoinGecko price stamped at the close, shown on each leg. After the
            window the markets leave this list, and any claim stays in your
            profile under My Long Tail bets.
          </p>
          {closedGroups.map(renderGroup)}
        </section>
      )}

    </div>
  );
}
