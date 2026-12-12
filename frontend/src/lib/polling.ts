// Visibility-aware polling, 12 Dec 2026.
//
// The API now runs on Supabase Edge Functions, not Vercel
// Fluid CPU, so this is no longer a hard stop for hidden
// tabs. A hidden tab still polls, but no faster than once a
// minute, which keeps Supabase invocations sane without ever
// stranding a board in an unavailable state because the
// browser reported the tab hidden during load. The moment
// the tab becomes visible again the tick runs at once.
//
// The caller keeps its own immediate first load where it had
// one; this helper only owns the repeating timer and the
// resume-on-visible run. Returns the cleanup for useEffect.
const HIDDEN_MIN_INTERVAL_MS = 60_000;

export function pollWhileVisible(
  tick: () => void,
  intervalMs: number,
): () => void {
  let lastRunAt = Date.now();
  const run = () => {
    const now = Date.now();
    if (
      typeof document !== 'undefined'
      && document.hidden
      && now - lastRunAt < Math.max(intervalMs, HIDDEN_MIN_INTERVAL_MS)
    ) {
      return;
    }
    lastRunAt = now;
    tick();
  };
  const timer = setInterval(run, intervalMs);
  const onVisibility = () => {
    if (!document.hidden) {
      lastRunAt = Date.now();
      tick();
    }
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
