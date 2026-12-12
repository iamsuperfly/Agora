// Visibility-aware polling, 12 Dec 2026, Vercel CPU cut.
//
// Every refresh timer on the site goes through here. A hidden
// tab runs no refresh at all: the interval still fires, but the
// tick is skipped while document.hidden, so a background tab
// costs no /api/rpc, /api/settled or CoinGecko calls. The moment
// the tab becomes visible again the tick runs at once, so what
// the visitor sees is fresh on return, never a stale board
// waiting for the next interval.
//
// The caller keeps its own immediate first load where it had
// one; this helper only owns the repeating timer and the
// resume-on-visible run. Returns the cleanup for useEffect.
export function pollWhileVisible(
  tick: () => void,
  intervalMs: number,
): () => void {
  const run = () => {
    if (typeof document !== 'undefined' && document.hidden) return;
    tick();
  };
  const timer = setInterval(run, intervalMs);
  const onVisibility = () => {
    if (!document.hidden) tick();
  };
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibility);
  }
  return () => {
    clearInterval(timer);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibility);
    }
  };
}
