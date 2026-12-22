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
  return () => {}; // Prices are not live: no continuous polling.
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

// One shared clock for every countdown and price age.
//
// Before 12 Dec 2026 App, Tier2, CreatorMarkets and
// LongTailPositions each ran their own 1 second timer. On a
// phone that meant several full React renders landing at
// slightly different moments every second, which read as
// jitter and throttling while scrolling, even though the
// site has no CSS animation. Now there is one timer for the
// whole page, aligned to the wall-clock second, updates are
// marked as transitions so taps and scrolling win, and a
// tick that lands mid-scroll waits for a short quiet moment
// (never more than about a second and a half) instead of
// forcing layout work into the scroll frame.
import { startTransition, useEffect, useState } from 'react';

type ClockListener = (nowSecs: number) => void;

const clockListeners = new Set<ClockListener>();
let clockTimer: ReturnType<typeof setTimeout> | null = null;
let lastScrollAt = 0;
let scrollWatchInstalled = false;

function installScrollWatch(): void {
  if (scrollWatchInstalled || typeof window === 'undefined') return;
  scrollWatchInstalled = true;
  window.addEventListener(
    'scroll',
    () => {
      lastScrollAt = Date.now();
    },
    { passive: true },
  );
}

function scheduleClockTick(deferredSince: number | null = null): void {
  if (clockTimer !== null || clockListeners.size === 0) return;
  const nowMs = Date.now();
  const toNextSecond = 1000 - (nowMs % 1000);
  clockTimer = setTimeout(() => {
    clockTimer = null;
    if (clockListeners.size === 0) return;
    if (typeof document !== 'undefined' && document.hidden) {
      scheduleClockTick();
      return;
    }
    const sinceScroll = Date.now() - lastScrollAt;
    const deferredFor = deferredSince === null ? 0 : Date.now() - deferredSince;
    if (sinceScroll < 180 && deferredFor < 1500) {
      clockTimer = setTimeout(() => {
        clockTimer = null;
        scheduleClockTick(deferredSince ?? Date.now());
      }, 180 - sinceScroll);
      return;
    }
    const nowSecs = Math.floor(Date.now() / 1000);
    startTransition(() => {
      for (const listener of clockListeners) listener(nowSecs);
    });
    scheduleClockTick();
  }, toNextSecond);
}

export function useNowSecs(): number {
  const [nowSecs, setNowSecs] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    installScrollWatch();
    const listener: ClockListener = (next) => {
      setNowSecs((prev) => (prev === next ? prev : next));
    };
    clockListeners.add(listener);
    listener(Math.floor(Date.now() / 1000));
    scheduleClockTick();
    const onVisibility = () => {
      if (!document.hidden) listener(Math.floor(Date.now() / 1000));
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clockListeners.delete(listener);
      document.removeEventListener('visibilitychange', onVisibility);
      if (clockListeners.size === 0 && clockTimer !== null) {
        clearTimeout(clockTimer);
        clockTimer = null;
      }
    };
  }, []);
  return nowSecs;
}

// Smooth scrolling a long board on a phone fights the live
// updates and feels like throttling. Keep the glide on
// desktop, jump straight there on touch screens and for
// anyone who asked their device for reduced motion.
export function scrollBehavior(): ScrollBehavior {
  if (typeof window === 'undefined') return 'auto';
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return 'auto';
  if (window.matchMedia('(pointer: coarse)').matches) return 'auto';
  return 'smooth';
}
