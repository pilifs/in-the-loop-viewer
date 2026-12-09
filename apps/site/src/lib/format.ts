/**
 * Formatting. Everything renders in UTC so the HTML stays cacheable; relative times ("4 s ago") are
 * computed on the client from <time datetime>.
 */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export const int = (n: number) => Math.round(n).toLocaleString('en-US');

/** 21.9B, 69.5M, 95.1k, 812 — the designs' compact counts. */
export function compact(n: number, opts: { k?: 'k' | 'K' } = {}): string {
  const abs = Math.abs(n);
  const k = opts.k ?? 'k';
  if (abs >= 1e9) return `${trim(n / 1e9)}B`;
  if (abs >= 1e6) return `${trim(n / 1e6)}M`;
  if (abs >= 1e4) return `${trim(n / 1e3)}${k}`;
  return int(n);
}
function trim(x: number): string {
  return x >= 100 ? x.toFixed(0) : x.toFixed(1);
}

/** Tokens with a unit-ish suffix: 14M, 0.2M, 61K, 4.8M. */
export function tokens(n: number): string {
  if (n >= 1e9) return `${trim(n / 1e9)}B`;
  if (n >= 1e6) return `${(n / 1e6) >= 10 ? (n / 1e6).toFixed(0) : (n / 1e6).toFixed(1)}M`;
  if (n >= 1e5) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}K`;
  return String(n);
}

export function bytes(n: number): string {
  if (n >= 1e12) return `${(n / 1e12).toFixed(1)} TB`;
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(0)} MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)} KB`;
  return `${n} B`;
}

export const pct = (ratio: number) => `${Math.round(ratio * 100)}%`;

const d = (iso: string) => new Date(iso.length === 10 ? `${iso}T00:00:00Z` : iso);

/** "24 Oct" */
export function dayMonth(iso: string | null | undefined): string {
  if (!iso) return '—';
  const x = d(iso);
  return `${x.getUTCDate()} ${MONTHS[x.getUTCMonth()]}`;
}

/** "24 Oct 2026" */
export function dayMonthYear(iso: string | null | undefined): string {
  if (!iso) return '—';
  const x = d(iso);
  return `${x.getUTCDate()} ${MONTHS[x.getUTCMonth()]} ${x.getUTCFullYear()}`;
}

/** "5 December 2026" */
export function longDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const x = d(iso);
  return `${x.getUTCDate()} ${MONTHS_LONG[x.getUTCMonth()]} ${x.getUTCFullYear()}`;
}

/** "10:41" in UTC */
export function hhmm(iso: string | null | undefined): string {
  if (!iso) return '—';
  const x = d(iso);
  return `${String(x.getUTCHours()).padStart(2, '0')}:${String(x.getUTCMinutes()).padStart(2, '0')}`;
}

/** "7 Dec 20:59" */
export function dayTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  return `${dayMonth(iso)} ${hhmm(iso)}`;
}

/** "2 h 13 m", "14 m", "1 h 02" style durations. */
export function duration(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return `${m} m`;
  const h = Math.floor(m / 60);
  return `${h} h ${String(m % 60).padStart(2, '0')}`;
}

/** Server-side relative time, used only where a page is rendered for a short TTL. */
export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '';
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return `${s} s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${int(n)} ${n === 1 ? one : many}`;
}

/** Weeks since a day, for "SINCE 24 OCT 2026 · 6 WEEKS". */
export function weeksSince(from: string, to: string): number {
  return Math.max(1, Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / (7 * 86_400_000)));
}

/** A model name as the designs show it: without the vendor prefix. */
export function model(m: string | null | undefined): string {
  return (m ?? '').replace(/^claude-/, '');
}

export function effortWord(e: string | null | undefined): string {
  const w: Record<string, string> = { xhigh: 'extra-high effort', high: 'high effort', max: 'max effort', ultra: 'ultra effort', medium: 'medium effort', low: 'low effort' };
  return e ? (w[e] ?? `${e} effort`) : '';
}

export function upper(s: string): string {
  return s.toUpperCase();
}
