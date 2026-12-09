/** "buffer returned · pool 0 → 1" → { short: "buffer returned", detail: "pool 0 → 1" }. */
export function splitValue(v: string | null): { short: string; detail: string } {
  if (!v) return { short: '—', detail: '' };
  const i = v.indexOf(' · ');
  if (i < 0) return { short: v.length > 40 ? 'Value' : v, detail: v.length > 40 ? v : '' };
  return { short: v.slice(0, i), detail: v.slice(i + 3) };
}

export function capital(s: string): string {
  return s ? s[0]!.toUpperCase() + s.slice(1) : s;
}
