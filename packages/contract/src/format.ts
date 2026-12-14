/**
 * Pure UTC formatting, small Markdown rendering, issue value splitting, and SVG trend chart math.
 * Shared across SSR pages (apps/site) and SPA client screens (packages/client) for exact parity.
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
  if (n >= 1e6) return `${n / 1e6 >= 10 ? (n / 1e6).toFixed(0) : (n / 1e6).toFixed(1)}M`;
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

const toDate = (iso: string) => new Date(iso.length === 10 ? `${iso}T00:00:00Z` : iso);

/** "24 Oct" */
export function dayMonth(iso: string | null | undefined): string {
  if (!iso) return '—';
  const x = toDate(iso);
  return `${x.getUTCDate()} ${MONTHS[x.getUTCMonth()]}`;
}

/** "24 Oct 2026" */
export function dayMonthYear(iso: string | null | undefined): string {
  if (!iso) return '—';
  const x = toDate(iso);
  return `${x.getUTCDate()} ${MONTHS[x.getUTCMonth()]} ${x.getUTCFullYear()}`;
}

/** "5 December 2026" */
export function longDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const x = toDate(iso);
  return `${x.getUTCDate()} ${MONTHS_LONG[x.getUTCMonth()]} ${x.getUTCFullYear()}`;
}

/** "10:41" in UTC */
export function hhmm(iso: string | null | undefined): string {
  if (!iso) return '—';
  const x = toDate(iso);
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

export function isPlaceholder(text: string): boolean {
  return /^\[[^\]]+\]$/.test(text.trim());
}

// ---- small Markdown renderer ------------------------------------------------------------------------

export function escHtml(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** One line or paragraph of inline Markdown, escaped: `code`, **bold**, *italic*, [links](…). */
export function inline(s: string): string {
  let out = escHtml(s);
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, text: string, url: string) => {
    const u = url.replace(/&amp;/g, '&');
    if (!/^(https?:\/\/|mailto:|\/(?!\/))/.test(u)) return text;
    return `<a href="${escHtml(u)}">${text}</a>`;
  });
  return out;
}

export interface MdBlock {
  html: string;
  placeholder: boolean;
  heading: boolean;
}

export function markdown(src: string): MdBlock[] {
  const blocks: MdBlock[] = [];
  for (const raw of src.replace(/\r\n/g, '\n').split(/\n{2,}/)) {
    const b = raw.trim();
    if (!b) continue;
    const h = b.match(/^(#{2,3})\s+(.*)$/);
    if (h) {
      blocks.push({ html: `<h${h[1]!.length}>${inline(h[2]!)}</h${h[1]!.length}>`, placeholder: false, heading: true });
      continue;
    }
    if (/^[-*]\s/.test(b)) {
      const items = b
        .split('\n')
        .map((l) => l.replace(/^[-*]\s+/, ''))
        .map((l) => `<li>${inline(l)}</li>`)
        .join('');
      blocks.push({ html: `<ul>${items}</ul>`, placeholder: false, heading: false });
      continue;
    }
    const placeholder = /^\[[^\]]+\]$/.test(b);
    blocks.push({ html: `<p${placeholder ? ' class="placeholder"' : ''}>${inline(b.replace(/\n/g, ' '))}</p>`, placeholder, heading: false });
  }
  return blocks;
}

export function readingMinutes(src: string): number {
  return Math.max(1, Math.round(src.split(/\s+/).filter(Boolean).length / 230));
}

// ---- issue value helpers ----------------------------------------------------------------------------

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

// ---- trend chart geometry ---------------------------------------------------------------------------

export interface ChartModel {
  bars: string;
  line: string;
  peakLabel: string;
  peakLeft: string;
  peakShift: 'left' | 'center' | 'right';
  aria: string;
}

export function chart(
  name: string,
  daily: number[],
  from: string,
  fmt: (v: number) => string = (v) => compact(v),
  opts: { w?: number; h?: number } = {},
): ChartModel {
  const W = opts.w ?? 260;
  const H = opts.h ?? 58;
  const base = H + 4;
  const n = daily.length || 1;
  const step = W / n;
  let run = 0;
  const cum = daily.map((v) => (run += v));
  const maxCum = cum[cum.length - 1] || 1;
  const maxDay = Math.max(0, ...daily) || 1;
  let line = '';
  let bars = '';
  for (let i = 0; i < daily.length; i++) {
    const x = (i + 0.5) * step;
    line += `${i ? ' L' : 'M'}${x.toFixed(1)} ${(base - (cum[i]! / maxCum) * H).toFixed(1)}`;
    if (daily[i]! > 0) bars += ` M${x.toFixed(1)} ${base} V${(base - (daily[i]! / maxDay) * H * 0.55).toFixed(1)}`;
  }
  const iMax = daily.indexOf(Math.max(0, ...daily));
  const p = (((iMax + 0.5) * step) / W) * 100;
  const day = new Date(Date.parse(`${from}T00:00:00Z`) + Math.max(0, iMax) * 86_400_000).toISOString().slice(0, 10);
  const peakLabel = `peak ${fmt(Math.max(0, ...daily))}/day · ${dayMonth(day)}`;
  return {
    bars: bars.trim(),
    line,
    peakLabel,
    peakLeft: `${p.toFixed(1)}%`,
    peakShift: p > 70 ? 'right' : p < 30 ? 'left' : 'center',
    aria: `${name}: ${fmt(cum[cum.length - 1] ?? 0)} since ${dayMonth(from)}; ${peakLabel}`,
  };
}
