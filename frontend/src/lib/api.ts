// Agora API base, 12 Dec 2026. The site stays on Vercel as
// static files, every /api route runs in the Supabase Edge
// Function agora-api. Paths stay the same, only the base moves.
export const API_BASE =
  'https://regcmnrlrohjnwquatgd.supabase.co/functions/v1/agora-api';

export function apiUrl(path: string): string {
  return `${API_BASE}${path.startsWith('/') ? path : `/${path}`}`;
}

// Every API read gets a hard timeout. A Supabase Edge cold
// start or a stalled mobile connection used to leave fetch
// pending forever, and each loader's in-flight guard then
// blocked every later poll, so pools and profile rows sat on
// loading until a manual reload. Reads retry once after a
// short pause. Writes never retry here, a repeated write is
// a second action, not a repair.
export async function apiFetch(
  path: string,
  init: RequestInit = {},
  timeoutMs = 12_000,
): Promise<Response> {
  const method = (init.method ?? 'GET').toUpperCase();
  const attempts = method === 'GET' || method === 'HEAD' ? 2 : 1;
  let lastError: unknown = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(apiUrl(path), { ...init, signal: ctrl.signal });
      if (res.ok || attempt === attempts - 1 || res.status < 500) return res;
      lastError = new Error(`API request failed (${res.status})`);
    } catch (e) {
      lastError = e;
      if (attempt === attempts - 1) throw e;
    } finally {
      clearTimeout(timer);
    }
    await new Promise((resolve) => setTimeout(resolve, 600));
  }
  throw lastError instanceof Error ? lastError : new Error('API request failed');
}
