/**
 * Link-preview cards (1200×630), as designed in the canvas's SharePreview artboards. The compiler
 * decides what each card says and gives it a content hash; whoever renders them (the projection
 * Workflow in production, tools/project-local.ts locally) turns the tree into a PNG with Satori and
 * resvg and stores it once, at og/<hash>.png. The site names the image from the snapshot's `og` document.
 *
 * The tree is plain objects in Satori's element shape, so this module needs neither Satori nor React.
 */
import type { MetaDoc, OgDoc, ProofsDoc, QueueDoc, RegressionDoc, RegressionsDoc, SummaryDoc, CopyDoc } from '@loop/contract';

/** Bump when the layout changes: every card gets a new hash and is rendered again. */
export const CARDS_VERSION = 1;
export const CARD_SIZE = { width: 1200, height: 630 } as const;
/** Fonts the cards use, as TTF in packages/compiler/fonts (Satori cannot read WOFF2). */
export const CARD_FONTS = [
  { name: 'IBM Plex Sans', weight: 400, style: 'normal', file: 'plex-sans-400.bin' },
  { name: 'IBM Plex Sans', weight: 600, style: 'normal', file: 'plex-sans-600.bin' },
  { name: 'IBM Plex Sans', weight: 700, style: 'normal', file: 'plex-sans-700.bin' },
  { name: 'IBM Plex Mono', weight: 400, style: 'normal', file: 'plex-mono-400.bin' },
] as const;

export interface CardStat {
  value: string;
  label: string;
  tone?: 'accent' | 'muted';
}

export interface Card {
  kicker: string;
  title: string;
  /** 52 px by default; long issue titles use 44. */
  titleSize?: number;
  /** A bold lead before the subtitle (the project and PR on an issue card). */
  subLead?: string;
  sub?: string;
  body?: string;
  stats?: CardStat[];
  list?: string[];
  pair?: Array<{ label: string; value: string }>;
  brand: string;
  tagline?: string;
  cta: string;
  /** The image's alt text: what the card says, in one line. */
  alt: string;
}

export type { OgDoc };

type Docs = Map<string, unknown>;

// ---- numbers, as the site prints them ----------------------------------------------------------------
const int = (n: number) => Math.round(n).toLocaleString('en-US');
function compact(n: number): string {
  const units: Array<[number, string]> = [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'k']];
  for (const [v, u] of units) if (n >= v) return `${(n / v).toFixed(n / v >= 100 ? 0 : 1).replace(/\.0$/, '')}${u}`;
  return int(n);
}
function bytes(n: number): string {
  const units: Array<[number, string]> = [[1e12, 'TB'], [1e9, 'GB'], [1e6, 'MB'], [1e3, 'KB']];
  for (const [v, u] of units) if (n >= v) return `${(n / v).toFixed(1).replace(/\.0$/, '')} ${u}`;
  return `${n} B`;
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const longDay = (day: string) => `${Number(day.slice(8, 10))} ${MONTHS[Number(day.slice(5, 7)) - 1]} ${day.slice(0, 4)}`;
/** The card fonts are the site's Latin subsets, which have no arrows: say them in words. */
const plain = (text: string) => text.replace(/\s*→\s*/g, ' to ').replace(/\s*←\s*/g, ' from ');
const same = (a: string, b: string) => a.replace(/\W+/g, ' ').trim().toLowerCase() === b.replace(/\W+/g, ' ').trim().toLowerCase();
const fill = (text: string, vars: Record<string, string>) => text.replace(/\{(\w+)\}/g, (m, k: string) => vars[k] ?? m);

/** Every card one snapshot needs, by key. */
export function buildCards(docs: Docs): Map<string, Card> {
  const get = <T>(name: string) => docs.get(name) as T | undefined;
  const meta = get<MetaDoc>('meta');
  const sum = get<SummaryDoc>('summary/all');
  const proofs = get<ProofsDoc>('proofs/all');
  const regs = get<RegressionsDoc>('regressions');
  const queue = get<QueueDoc>('queue');
  const out = new Map<string, Card>();
  if (!meta || !sum || !proofs) return out;

  // The cards' fixed wording is page copy (cards.*): {projects}, {models} and {issues} are filled in.
  const copy = get<CopyDoc>('copy')?.blocks ?? {};
  const w = (slot: string) => copy[`cards.${slot}`]?.text || undefined;
  const t = { kicker: w('kicker'), homeTitle: w('home-title'), homeSub: w('home-sub'), proofsSub: w('proofs-sub'), factorySub: w('factory-sub') };
  const brand = meta.tenant.name;
  const tagline = meta.tenant.tagline;
  const suffix = (t.kicker ?? 'results').toUpperCase();
  const issues = regs?.rows ?? [];
  const vars = { projects: int(proofs.projects.openSource), models: String(sum.byModel.length), issues: int(issues.length) };

  out.set('home', {
    kicker: 'SOFTWARE FACTORY STATUS · LIVE',
    title: t.homeTitle ?? tagline,
    sub: t.homeSub ? fill(t.homeSub, vars) : undefined,
    stats: [
      { value: compact(sum.tokensIn), label: 'tokens in' },
      { value: int(sum.commits), label: 'commits' },
      { value: int(proofs.changes), label: 'changes verified' },
      { value: int(issues.length), label: 'open-source issues', tone: 'accent' },
    ],
    brand,
    tagline,
    cta: 'see it live',
    alt: `${brand}: ${compact(sum.tokensIn)} tokens in, ${int(sum.commits)} commits, ${int(proofs.changes)} changes verified, ${issues.length} open-source issues.`,
  });

  const o = proofs.outcomes;
  out.set('proofs', {
    kicker: `PROOFS · ${suffix}`,
    title: `${int(proofs.changes)} changes verified`,
    sub: t.proofsSub ? fill(t.proofsSub, vars) : undefined,
    stats: [
      { value: int(o.established ?? 0), label: 'established' },
      { value: int(o.observed ?? 0), label: 'observed', tone: 'muted' },
      { value: int(o.refuted ?? 0), label: 'refuted', tone: 'accent' },
      { value: int(o.open ?? 0), label: 'left open' },
    ],
    brand,
    tagline,
    cta: 'see every change',
    alt: `${int(proofs.changes)} changes verified: ${o.established ?? 0} established, ${o.observed ?? 0} observed, ${o.refuted ?? 0} refuted, ${o.open ?? 0} left open.`,
  });

  const fresh = issues.filter((r) => r.kind === 'new').length;
  const projects = [...new Set(issues.map((r) => (r.owner ? `${r.owner.toLowerCase()}/${r.name}` : r.name)))];
  out.set('issues', {
    kicker: `OPEN-SOURCE ISSUES · ${suffix}`,
    title: `${int(issues.length)} issues found in merged, tested pull requests`,
    sub: [`${fresh} newly introduced`, `${issues.length - fresh} pre-existing`, projects.slice(0, 3).join(', ')].filter(Boolean).join(' · '),
    list: issues.slice(0, 3).map((r) => plain(r.title)),
    brand,
    tagline,
    cta: `see all ${int(issues.length)}`,
    alt: `${issues.length} issues found in merged, tested pull requests, in ${projects.join(', ')}.`,
  });

  out.set('factory', {
    kicker: `THE FACTORY · SINCE ${longDay(meta.started).toUpperCase()}`,
    title: `${compact(sum.tokensIn)} tokens in, ${compact(sum.modelCalls)} model calls, ${int(sum.commits)} commits`,
    sub: t.factorySub ? fill(t.factorySub, vars) : undefined,
    stats: [
      { value: int(sum.jobs), label: 'jobs' },
      { value: compact(sum.tokensOut), label: 'tokens out' },
      { value: `${Math.round(sum.cacheHitRatio * 100)}%`, label: 'cache hits' },
      { value: bytes(sum.traceLogBytes), label: 'trace logs, zipped' },
    ],
    brand,
    tagline,
    cta: 'see the factory',
    alt: `${brand} since ${longDay(meta.started)}: ${compact(sum.tokensIn)} tokens in, ${compact(sum.modelCalls)} model calls, ${int(sum.commits)} commits.`,
  });

  // Live: what the queue says now. Records arrive per commit and runs are debounced, so this card is
  // re-rendered at most every few minutes, as the strategy asks.
  const a = queue?.active ?? null;
  const asOf = (queue?.asOf ?? meta.asOf).slice(11, 16);
  const member = a?.members.find((m) => m.stands === 'running') ?? a?.members[0];
  // Skipped steps are not part of this run: "1/2 steps done", not "3/4".
  const steps = member ? Object.values(member.steps).filter((s) => s !== 'skipped') : [];
  const running = member ? Object.entries(member.steps).find(([, s]) => s === 'running')?.[0] : undefined;
  const unordered = (title: string) => title.replace(/^\d+ · /, '');
  const agents = a?.entries.running ?? 0;
  const family = a ? (a.title ?? a.id) : '';
  out.set('live', {
    kicker: `LIVE · AS OF ${asOf} UTC`,
    title: a ? (running ? `Now: the ${running} step on ${unordered(member?.label ?? family)}` : `Now: ${unordered(family)}`) : 'Idle between briefs',
    sub: a ? [family !== member?.label ? unordered(family) : null, a.agent, `${agents} ${agents === 1 ? 'agent' : 'agents'} running`].filter(Boolean).join(' · ') : undefined,
    stats: [
      ...(steps.length ? [{ value: `${steps.filter((s) => s === 'done').length}/${steps.length}`, label: 'steps done' }] : []),
      { value: int(queue?.startable ?? 0), label: 'briefs queued' },
      { value: int((queue?.waiting.length ?? 0) + (a ? 1 : 0)), label: 'families' },
    ],
    brand,
    tagline,
    cta: 'watch it live',
    alt: a ? `Live: ${unordered(family)}.` : `${brand} is idle between briefs.`,
  });

  for (const row of issues) {
    const r = get<RegressionDoc>(`regressions/${row.id}`)?.issue;
    if (!r) continue;
    const lib = r.owner ? `${r.owner.toLowerCase()}/${r.name}` : r.name;
    out.set(`issues/${r.id}`, {
      kicker: `REGRESSION · ${suffix}`,
      title: plain(r.title),
      titleSize: 44,
      subLead: r.pr ? `${lib} #${r.pr}` : lib,
      sub: ['merged pull request', r.confirmedAt ? `confirmed ${longDay(r.confirmedAt)}` : null].filter(Boolean).join(' · '),
      body: r.statement && !same(r.statement, r.title) ? plain(r.statement) : undefined,
      pair:
        r.before && r.after
          ? [
              { label: 'BEFORE THE PR', value: plain(r.before) },
              { label: 'AFTER THE MERGE', value: plain(r.after) },
            ]
          : undefined,
      brand,
      cta: `${int(issues.length)} open-source issues found to date · see all`,
      alt: `${lib}${r.pr ? ` #${r.pr}` : ''}: ${plain(r.title)}.${r.before && r.after ? ` Before: ${plain(r.before)}. After: ${plain(r.after)}.` : ''}`,
    });
  }
  return out;
}

// ---- the tree ----------------------------------------------------------------------------------------
type Style = Record<string, string | number>;
export interface CardNode {
  type: string;
  props: { style?: Style; children?: CardNode | string | Array<CardNode | string> };
}
const el = (type: string, style: Style, children?: CardNode['props']['children']): CardNode => ({ type, props: { style, children } });
const INK = '#111827';
const MUTED = '#4B5563';
const RULE = '#E5E7EB';
const ACCENT = '#1E40AF';
const MONO = 'IBM Plex Mono';

/** Satori's element tree for one card, following the SharePreview artboards. */
export function cardTree(c: Card): CardNode {
  const body: CardNode[] = [
    el('span', { fontFamily: MONO, fontSize: 17, letterSpacing: 0.8, color: MUTED }, c.kicker),
    el('span', { fontSize: c.titleSize ?? 52, fontWeight: 700, lineHeight: c.titleSize ? 1.14 : 1.1, letterSpacing: c.titleSize ? -1 : -1.2 }, c.title),
  ];
  if (c.sub || c.subLead) {
    body.push(
      el('div', { display: 'flex', fontSize: 22, lineHeight: 1.4, color: '#374151', maxWidth: 1000 }, [
        ...(c.subLead ? [el('span', { fontWeight: 600, color: INK }, c.subLead), el('span', { whiteSpace: 'pre' }, c.sub ? ' · ' : '')] : []),
        ...(c.sub ? [el('span', {}, c.sub)] : []),
      ]),
    );
  }
  if (c.body) body.push(el('span', { fontSize: 20, lineHeight: 1.45, color: '#1F2937', maxWidth: 1000 }, c.body));
  if (c.stats?.length) {
    body.push(
      el(
        'div',
        { display: 'flex', borderTop: `2px solid ${INK}`, marginTop: 8 },
        c.stats.map((s, i) =>
          el('div', { display: 'flex', flexDirection: 'column', gap: 4, padding: i === 0 ? '16px 28px 0 0' : '16px 28px 0 28px', borderLeft: i === 0 ? 'none' : `1px solid ${RULE}` }, [
            el('span', { fontSize: 44, fontWeight: 700, lineHeight: 1, color: s.tone === 'accent' ? ACCENT : s.tone === 'muted' ? '#6B7280' : INK }, s.value),
            el('span', { fontSize: 18, color: MUTED }, s.label),
          ]),
        ),
      ),
    );
  }
  if (c.list?.length) {
    body.push(
      el(
        'div',
        { display: 'flex', flexDirection: 'column', borderTop: `2px solid ${INK}`, marginTop: 8 },
        c.list.map((x) => el('span', { padding: '9px 0', borderBottom: `1px solid ${RULE}`, fontSize: 20 }, x)),
      ),
    );
  }
  if (c.pair?.length) {
    body.push(
      el(
        'div',
        { display: 'flex', borderTop: `2px solid ${INK}`, marginTop: 4 },
        c.pair.map((p, i) =>
          el('div', { display: 'flex', flexDirection: 'column', gap: 4, flex: 1, padding: i === 0 ? '14px 24px 0 0' : '14px 0 0 24px', borderLeft: i === 0 ? 'none' : `1px solid ${RULE}` }, [
            el('span', { fontFamily: MONO, fontSize: 15, color: MUTED }, p.label),
            el('span', { fontSize: 26, fontWeight: 600 }, p.value),
          ]),
        ),
      ),
    );
  }
  return el('div', { width: CARD_SIZE.width, height: CARD_SIZE.height, display: 'flex', flexDirection: 'column', background: '#FFFFFF', color: INK, fontFamily: 'IBM Plex Sans', overflow: 'hidden' }, [
    el('div', { flex: 1, display: 'flex', flexDirection: 'column', gap: 16, padding: '52px 72px 0', overflow: 'hidden' }, body),
    el('div', { display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: ACCENT, color: '#FFFFFF', padding: '20px 72px' }, [
      el('div', { display: 'flex', alignItems: 'baseline', gap: 16 }, [
        el('span', { fontSize: 26, fontWeight: 700 }, c.brand),
        ...(c.tagline ? [el('span', { fontSize: 18, opacity: 0.85 }, c.tagline)] : []),
      ]),
      el('span', { fontSize: 20 }, c.cta),
    ]),
  ]);
}

/**
 * Render with injected Satori and resvg, so the same code runs in Workers (WASM imported as modules)
 * and in Node (WASM read from disk). Fonts are the CARD_FONTS bytes, in the same order.
 */
export interface CardRenderer {
  satori: (tree: unknown, opts: { width: number; height: number; fonts: Array<{ name: string; data: ArrayBuffer; weight: number; style: string }> }) => Promise<string>;
  png: (svg: string) => Uint8Array;
  fonts: ArrayBuffer[];
}
export async function renderCard(card: Card, r: CardRenderer): Promise<Uint8Array> {
  const fonts = CARD_FONTS.map((f, i) => ({ name: f.name, weight: f.weight, style: f.style, data: r.fonts[i]! }));
  const svg = await r.satori(cardTree(card), { ...CARD_SIZE, fonts });
  return r.png(svg);
}
