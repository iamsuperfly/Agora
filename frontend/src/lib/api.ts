// Agora API base, 12 Dec 2026. The site stays on Vercel as
// static files, every /api route runs in the Supabase Edge
// Function agora-api. Paths stay the same, only the base moves.
export const API_BASE =
  'https://regcmnrlrohjnwquatgd.supabase.co/functions/v1/agora-api';

export function apiUrl(path: string): string {
  return `${API_BASE}${path.startsWith('/') ? path : `/${path}`}`;
}
