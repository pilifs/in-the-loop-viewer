/**
 * Link-preview cards (1200×630), styled in the editorial proof-story system (Style C):
 * warm paper (#FBFAF4), deep forest ink (#142F29), emerald accent (#096853), Lora display serif,
 * IBM Plex Sans body and IBM Plex Mono metadata.
 *
 * The tree is plain objects in Satori's element shape, so this module needs neither Satori nor React.
 */
import type { CopyDoc, HomeDoc, MetaDoc, OgDoc, ProofsDoc, QueueDoc, RegressionDoc, RegressionsDoc, SummaryDoc } from '@loop/contract';

/** Bump when the layout changes: every card gets a new hash and is rendered again. */
export const CARDS_VERSION = 2;
export const CARD_SIZE = { width: 1200, height: 630 } as const;
/** Fonts the cards use, as TTF in packages/compiler/fonts (Satori cannot read WOFF2). */
export const CARD_FONTS = [
  { name: 'IBM Plex Sans', weight: 400, style: 'normal', file: 'plex-sans-400.bin' },
  { name: 'IBM Plex Sans', weight: 600, style: 'normal', file: 'plex-sans-600.bin' },
  { name: 'IBM Plex Sans', weight: 700, style: 'normal', file: 'plex-sans-700.bin' },
  { name: 'IBM Plex Mono', weight: 400, style: 'normal', file: 'plex-mono-400.bin' },
  { name: 'Lora', weight: 400, style: 'normal', file: 'lora-400.bin' },
] as const;

export interface CardStat {
  value: string;
  label: string;
  tone?: 'accent' | 'muted' | 'refuted';
}

export interface Card {
  kicker: string;
  title: string;
  /** 54 px by default; long issue titles use 44. */
  titleSize?: number;
  /** A bold lead before the subtitle (the project and PR on an issue or change card). */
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
const fill = (text: string, vars: Record<string, string>) => text.replace(/\{(\w+)\}/g, (m, k: string) => vars[k] ?? m);

/** Every card one snapshot needs, by key. */
export function buildCards(docs: Docs): Map<string, Card> {
  const get = <T>(name: string) => docs.get(name) as T | undefined;
  const meta = get<MetaDoc>('meta');
  const sum = get<SummaryDoc>('summary/all');
  const proofs = get<ProofsDoc>('proofs/all');
  const regs = get<RegressionsDoc>('regressions');
  const queue = get<QueueDoc>('queue');
  const home = get<HomeDoc>('home');
  const out = new Map<string, Card>();
  if (!meta || !sum || !proofs) return out;

  const copy = get<CopyDoc>('copy')?.blocks ?? {};
  const w = (slot: string) => copy[`cards.${slot}`]?.text || undefined;
  const t = { kicker: w('kicker'), homeTitle: w('home-title'), homeSub: w('home-sub'), proofsSub: w('proofs-sub'), factorySub: w('factory-sub') };
  const brand = meta.tenant.name;
  const tagline = meta.tenant.tagline;
  const suffix = (t.kicker ?? 'Java proof factory').toUpperCase();
  const issues = regs?.rows ?? [];
  const o = proofs.outcomes;
  const established = o.established ?? 0;
  const prCount = proofs.pullRequests ?? proofs.mergedPrs;
  const prProjects = proofs.projects.pullRequests ?? proofs.projects.openSource;
  const snapshotDay = longDay(meta.asOf.slice(0, 10));
  const vars = {
    projects: int(prProjects),
    models: String(sum.byModel.length),
    issues: int(issues.length),
    changes: int(proofs.changes),
    established: int(established),
    prs: int(prCount),
  };

  out.set('home', {
    kicker: `THE JAVA PROOF FACTORY · SNAPSHOT ${snapshotDay.toUpperCase()}`,
    title: t.homeTitle ?? 'The Java proof factory',
    sub: t.homeSub ? fill(t.homeSub, vars) : 'AI agents build a verifier, then check how Java changes affect callers.',
    stats: [
      { value: int(proofs.changes), label: 'changes reviewed' },
      { value: int(established), label: 'claims established', tone: 'accent' },
      { value: int(prCount), label: 'pull requests' },
      { value: int(prProjects), label: 'Java projects' },
    ],
    brand,
    tagline,
    cta: 'explore the proofs',
    alt: `${brand} snapshot ${snapshotDay}: ${int(proofs.changes)} changes reviewed, ${int(established)} claims established, ${int(prCount)} pull requests across ${int(prProjects)} Java projects.`,
  });

  out.set('proofs', {
    kicker: `PROOFS · ${suffix}`,
    title: `${int(proofs.changes)} changes reviewed`,
    sub: t.proofsSub ? fill(t.proofsSub, vars) : undefined,
    stats: [
      { value: int(o.established ?? 0), label: 'established', tone: 'accent' },
      { value: int(o.observed ?? 0), label: 'observed', tone: 'muted' },
      { value: int(o.refuted ?? 0), label: 'refuted', tone: 'refuted' },
      { value: int(o.open ?? 0), label: 'left open' },
    ],
    brand,
    tagline,
    cta: 'browse all changes',
    alt: `${int(proofs.changes)} changes reviewed: ${o.established ?? 0} established, ${o.observed ?? 0} observed, ${o.refuted ?? 0} refuted, ${o.open ?? 0} left open.`,
  });

  if (home?.featured) {
    const f = home.featured;
    out.set(`changes/${f.changeKey}`, {
      kicker: `PROOF STORY · ${f.name.toUpperCase()} ${f.ref}`,
      title: plain(f.headline.replace(/\n/g, ' ')),
      titleSize: 50,
      subLead: `${f.name} ${f.ref}`,
      sub: f.date ? longDay(f.date) : undefined,
      body: plain(f.summary),
      stats: [
        { value: int(f.outcomes.established ?? 0), label: 'established', tone: 'accent' },
        { value: int(f.outcomes.observed ?? 0), label: 'observed', tone: 'muted' },
        { value: int(f.outcomes.refuted ?? 0), label: 'refuted', tone: 'refuted' },
        { value: int(f.outcomes.open ?? 0), label: 'left open' },
      ],
      brand,
      tagline,
      cta: 'read the proof',
      alt: `${f.name} ${f.ref}: ${plain(f.headline.replace(/\n/g, ' '))}. ${plain(f.summary)}`,
    });
  }

  const findingsLabel = issues.length === 1 ? 'confirmed external defect' : 'confirmed external defects';
  const fresh = issues.filter((r) => r.kind === 'new').length;
  const prior = issues.filter((r) => r.kind === 'pre-existing').length;
  const otherOrigins = issues.length - fresh - prior;
  const projects = [...new Set(issues.map((r) => (r.owner ? `${r.owner.toLowerCase()}/${r.name}` : r.name)))];
  out.set('issues', {
    kicker: `CONFIRMED FINDINGS · ${suffix}`,
    title: `${int(issues.length)} ${findingsLabel} in open-source pull requests`,
    sub: [`${fresh} newly introduced`, `${prior} pre-existing`, otherOrigins ? `${otherOrigins} mixed or unknown` : null, projects.slice(0, 3).join(', ')].filter(Boolean).join(' · '),
    list: issues.slice(0, 3).map((r) => plain(r.title)),
    brand,
    tagline,
    cta: `see all ${int(issues.length)}`,
    alt: `${issues.length} ${findingsLabel}${projects.length ? ' in ' + projects.join(', ') : ''}.`,
  });

  const usageComplete = !meta.coverage || (meta.coverage.session === 'complete' && meta.coverage['usage-day'] === 'complete');
  const queueComplete = !meta.coverage || (meta.coverage.queue === 'complete' && meta.coverage.family === 'complete' && meta.coverage.case === 'complete');
  out.set('factory', usageComplete ? {
    kicker: `THE FACTORY · SINCE ${longDay(meta.started).toUpperCase()}`,
    title: `${int(sum.jobs)} jobs, ${compact(sum.modelCalls)} model calls, ${int(sum.commits)} commits`,
    sub: t.factorySub ? fill(t.factorySub, vars) : undefined,
    stats: [
      { value: compact(sum.tokensIn), label: 'tokens in' },
      { value: compact(sum.tokensOut), label: 'tokens out' },
      { value: `${Math.round(sum.cacheHitRatio * 100)}%`, label: 'cache hits', tone: 'accent' },
      { value: bytes(sum.traceLogBytes), label: 'trace logs, zipped' },
    ],
    brand,
    tagline,
    cta: 'inside the factory',
    alt: `${brand} since ${longDay(meta.started)}: ${int(sum.jobs)} jobs, ${compact(sum.modelCalls)} model calls, ${int(sum.commits)} commits.`,
  } : {
    kicker: `FACTORY · SNAPSHOT ${snapshotDay.toUpperCase()}`,
    title: 'Inside the proof factory',
    sub: 'Model usage is incomplete for this snapshot.',
    brand, tagline, cta: 'inside the factory', alt: 'Factory snapshot with incomplete model usage.',
  });

  const a = queueComplete ? queue?.active ?? null : null;
  const asOfDay = longDay((queue?.asOf ?? meta.asOf).slice(0, 10)).toUpperCase();
  const asOfTime = (queue?.asOf ?? meta.asOf).slice(11, 16);
  const member = a?.members.find((m) => m.stands === 'running') ?? a?.members[0];
  const steps = member ? Object.values(member.steps).filter((s) => s !== 'skipped') : [];
  const running = member ? Object.entries(member.steps).find(([, s]) => s === 'running')?.[0] : undefined;
  const unordered = (title: string) => title.replace(/^\d+ · /, '');
  const agents = a?.entries.running ?? 0;
  const family = a ? (a.title ?? a.id) : '';
  out.set('live', queueComplete ? {
    kicker: `FACTORY ACTIVITY · SNAPSHOT ${asOfDay}, ${asOfTime} UTC`,
    title: a ? (running ? `Snapshot: the ${running} step on ${unordered(member?.label ?? family)}` : `Snapshot: ${unordered(family)}`) : 'Idle between briefs',
    sub: a ? [family !== member?.label ? unordered(family) : null, a.agent, `${agents} ${agents === 1 ? 'agent' : 'agents'} recorded`].filter(Boolean).join(' · ') : undefined,
    stats: [
      ...(steps.length ? [{ value: `${steps.filter((s) => s === 'done').length}/${steps.length}`, label: 'steps done' }] : []),
      { value: int(queue?.startable ?? 0), label: 'briefs queued' },
      { value: int((queue?.waiting.length ?? 0) + (a ? 1 : 0)), label: 'families' },
    ],
    brand,
    tagline,
    cta: 'view activity',
    alt: a ? `Factory activity as of ${asOfTime} UTC: ${unordered(family)}.` : `${brand} was idle between briefs at ${asOfTime} UTC.`,
  } : {
    kicker: `FACTORY ACTIVITY · SNAPSHOT ${asOfDay}, ${asOfTime} UTC`,
    title: 'Queue information is incomplete',
    brand, tagline, cta: 'view activity', alt: 'Factory snapshot with incomplete queue information.',
  });

  for (const [name, detail] of docs) {
    if (!name.startsWith('regressions/')) continue;
    const r = (detail as RegressionDoc).issue;
    const label = {confirmed: 'Confirmed finding', internal: 'Internal mismatch', question: 'Maintainer question', legacy: 'Legacy classification', history: 'Review history'}[r.status ?? 'history'];
    const lib = r.owner ? `${r.owner.toLowerCase()}/${r.name}` : r.name;
    out.set(`issues/${r.id}`, {
      kicker: `${label.toUpperCase()} · ${suffix}`,
      title: plain(r.title),
      titleSize: 44,
      subLead: r.pr ? `${lib} #${r.pr}` : lib,
      sub: [label, r.decisionAt ? longDay(r.decisionAt) : null].filter(Boolean).join(' · '),
      body: r.why ? plain(r.why) : undefined,
      pair:
        r.before && r.after
          ? [
              { label: 'BEFORE THE PR', value: plain(r.before) },
              { label: 'AFTER THE CHANGE', value: plain(r.after) },
            ]
          : undefined,
      brand,
      cta: `${int(issues.length)} ${findingsLabel} · see all`,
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
const PAPER = '#FBFAF4';
const INK = '#142F29';
const INK2 = '#1F3C35';
const MUTED = '#53655F';
const RULE = '#CFD6CA';
const ACCENT = '#096853';
const REFUTED = '#994D22';
const MONO = 'IBM Plex Mono';
const SERIF = 'Lora';

/** Satori's element tree for one card, in the Style C editorial palette. */
export function cardTree(c: Card): CardNode {
  const body: CardNode[] = [
    el('span', { fontFamily: MONO, fontSize: 16, letterSpacing: 0.9, color: ACCENT }, c.kicker),
    el('span', { fontFamily: SERIF, fontSize: c.titleSize ?? 54, fontWeight: 400, lineHeight: c.titleSize ? 1.14 : 1.08, letterSpacing: -1 }, c.title),
  ];
  if (c.sub || c.subLead) {
    body.push(
      el('div', { display: 'flex', fontSize: 22, lineHeight: 1.4, color: MUTED, maxWidth: 1000 }, [
        ...(c.subLead ? [el('span', { fontWeight: 600, color: INK }, c.subLead), el('span', { whiteSpace: 'pre' }, c.sub ? ' · ' : '')] : []),
        ...(c.sub ? [el('span', {}, c.sub)] : []),
      ]),
    );
  }
  if (c.body) body.push(el('span', { fontSize: 20, lineHeight: 1.45, color: INK2, maxWidth: 1000 }, c.body));
  if (c.stats?.length) {
    body.push(
      el(
        'div',
        { display: 'flex', borderTop: `1px solid ${INK}`, marginTop: 10 },
        c.stats.map((s, i) =>
          el('div', { display: 'flex', flexDirection: 'column', gap: 5, padding: i === 0 ? '16px 30px 0 0' : '16px 30px 0 30px', borderLeft: i === 0 ? 'none' : `1px solid ${RULE}` }, [
            el(
              'span',
              {
                fontFamily: SERIF,
                fontSize: 46,
                fontWeight: 400,
                lineHeight: 1,
                color: s.tone === 'accent' ? ACCENT : s.tone === 'refuted' ? REFUTED : s.tone === 'muted' ? MUTED : INK,
              },
              s.value,
            ),
            el('span', { fontSize: 17, color: MUTED }, s.label),
          ]),
        ),
      ),
    );
  }
  if (c.list?.length) {
    body.push(
      el(
        'div',
        { display: 'flex', flexDirection: 'column', borderTop: `1px solid ${INK}`, marginTop: 8 },
        c.list.map((x) => el('span', { padding: '9px 0', borderBottom: `1px solid ${RULE}`, fontSize: 20 }, x)),
      ),
    );
  }
  if (c.pair?.length) {
    body.push(
      el(
        'div',
        { display: 'flex', borderTop: `1px solid ${INK}`, marginTop: 4 },
        c.pair.map((p, i) =>
          el('div', { display: 'flex', flexDirection: 'column', gap: 4, flex: 1, padding: i === 0 ? '14px 24px 0 0' : '14px 0 0 24px', borderLeft: i === 0 ? 'none' : `1px solid ${RULE}` }, [
            el('span', { fontFamily: MONO, fontSize: 15, color: MUTED }, p.label),
            el('span', { fontSize: 26, fontWeight: 600 }, p.value),
          ]),
        ),
      ),
    );
  }
  return el('div', { width: CARD_SIZE.width, height: CARD_SIZE.height, display: 'flex', flexDirection: 'column', background: PAPER, color: INK, fontFamily: 'IBM Plex Sans', overflow: 'hidden' }, [
    el('div', { flex: 1, display: 'flex', flexDirection: 'column', gap: 16, padding: '52px 72px 0', overflow: 'hidden' }, body),
    el('div', { display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: ACCENT, color: PAPER, padding: '20px 72px' }, [
      el('div', { display: 'flex', alignItems: 'baseline', gap: 16 }, [
        el('span', { fontFamily: SERIF, fontSize: 28, fontWeight: 400 }, c.brand),
        ...(c.tagline ? [el('span', { fontSize: 17, opacity: 0.88 }, c.tagline)] : []),
      ]),
      el('span', { fontSize: 19, fontWeight: 600 }, c.cta),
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
