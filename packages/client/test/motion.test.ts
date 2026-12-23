import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Period } from '@loop/contract/browse';
import { parseViewerRoute } from '@loop/contract/viewer';
import { claimPath, PITCH } from '../src/claim-grid.ts';
import { EASE, MOTION } from '../src/motion.ts';
import { renderHomeScreen } from '../src/screens/home.ts';
import { renderProofsAllScreen } from '../src/screens/proofs.ts';
import { renderJobsList } from '../src/screens/shared.ts';
import { adjusts, direction, sharesFrame } from '../src/travel.ts';
import { nextStep, waitingBody } from '../src/waiting.ts';

const at = '2026-12-09T13:00:00.000Z';
const outcomes = (established: number, observed: number, refuted: number, open: number) => ({ established, observed, refuted, open });
const proofs = (o: Record<string, number>) => ({
  outcomes: o, changes: 5, withClaims: 4, withoutClaims: 1, openSource: 3, synthetic: 2, mergedPrs: 3, projects: { all: 2, openSource: 2 },
});
const summary = { window: { from: at, to: at }, jobs: 12, commits: 34, modelCalls: 118805, tokensIn: 27e9, tokensOut: 1e6, cacheHitRatio: 0.99, byModel: [] };
const index = {
  t: (_: string, fallback: string) => fallback,
  doc: {
    meta: { asOf: at, started: at, tenant: { name: 'Test', tagline: '' }, coverage: {} },
    summaries: { day: summary, week: summary, month: summary, all: summary },
    proofs: { day: proofs(outcomes(0, 0, 0, 0)), week: proofs(outcomes(7, 197, 38, 46)), month: proofs(outcomes(23, 1345, 95, 373)), all: proofs(outcomes(84, 1345, 198, 380)) },
    home: { featured: null, recent: [] },
    trends: { series: [] },
    queue: { asOf: at, startable: 0, active: null },
  },
} as unknown as Parameters<typeof renderHomeScreen>[1];
const home = (period: Period) => renderHomeScreen({ kind: 'home', canonical: '/', section: 'home', hash: '', period } as Parameters<typeof renderHomeScreen>[0], index).html;

describe('motion', () => {
  it('keeps the home page the same shape in every period, even an empty one', () => {
    // Nothing can move when only text and attribute values differ. The note over an empty board takes no room of its own.
    const shape = (html: string) => [...html.replace(/(<p class="plot-note[^>]*>).*?<\/p>/s, '$1</p>').matchAll(/<(\/?[a-z][a-z0-9]*)/gi)].map((m) => m[1]).join(' ');
    const board = (html: string) => html.match(/<svg class="claim-matrix" viewBox="[^"]+"/)?.[0];
    for (const period of ['day', 'week', 'month'] as const) {
      expect(shape(home(period))).toBe(shape(home('all')));
      expect(board(home(period))).toBe(board(home('all')));
    }
  });

  it('gives every claim exactly one square, wherever its outcome starts', () => {
    const squares = (d: string) =>
      [...d.matchAll(/h(\d+)v(\d+)/g)].reduce((n, [, w, h]) => n + (Number(w) / PITCH) * (Number(h) / PITCH), 0);
    for (const start of [0, 5, 28, 84]) for (const count of [0, 1, 23, 28, 29, 1345]) expect(squares(claimPath(start, count, 28))).toBe(count);
  });

  it('answers an early choice with its real title, and only gives up when it must', () => {
    expect(waitingBody('list', '84 established claims')).toContain('<h2 id="ed-title">84 established claims</h2>');
    expect(nextStep(true, true)).toBe('show');
    expect(nextStep(false, true)).toBe('load'); // slow or failed: load the page itself
    expect(nextStep(false, false)).toBe('explain'); // offline: say so, and stay put
  });

  it('holds the Proofs frame still while filters change', () => {
    const change = (key: string, established: number) => ({ key, name: key, ref: '#1', src: 'os', owner: 'o', assessments: [], title: key, date: '2026-12-01', outcomes: outcomes(established, 1, 0, 0), claims: [], issues: 0 });
    const lists = {
      ...index, projectNames: new Map(),
      doc: { ...index.doc, meta: { ...index.doc.meta, periods: { day: { from: '2026-12-09' }, week: { from: '2026-12-03' }, month: { from: '2026-11-10' } } }, changes: [change('a', 1), change('b', 0)], projects: [], projectLabels: [], regressions: { rows: [] }, proofs: { all: { ...index.doc.proofs.all, issues: { all: 0, projects: [] } } } },
    } as unknown as Parameters<typeof renderProofsAllScreen>[1];
    const html = (url: string) => renderProofsAllScreen(parseViewerRoute(url, 'https://x.test') as Parameters<typeof renderProofsAllScreen>[0], lists).html;
    for (const url of ['/proofs', '/proofs?outcome=formal', '/proofs?outcome=refuted']) {
      const page = html(url);
      expect(page).toContain('class="match-bar"'); // even with no matches
      expect(page).toContain('class="legend"');
      expect(Number(page.includes('class="chips"')) + Number(page.includes('label count'))).toBe(1); // one takes the other's place
    }
    expect(html('/proofs?outcome=formal')).toContain('data-row="a"');
    expect(html('/proofs?outcome=formal')).not.toContain('data-row="b"');
  });

  it('moves content the way the reader is going', () => {
    const at = (url: string) => parseViewerRoute(url, 'https://x.test')!;
    expect(direction(at('/'), at('/proofs'))).toBe(1);
    expect(direction(at('/trends'), at('/proofs'))).toBe(-1);
    expect(direction(at('/proofs/projects'), at('/proofs/changes/a-1'))).toBe(1); // deeper
    expect(direction(at('/proofs?outcome=formal'), at('/proofs'))).toBe(0);
    expect(sharesFrame(at('/proofs'), at('/issues'))).toBe(true);
    expect(sharesFrame(at('/'), at('/factory'))).toBe(false);
    expect(direction(at('/live'), at('/live?tab=settings'))).toBe(1);
    expect(sharesFrame(at('/live'), at('/live?tab=family'))).toBe(true);
    expect(sharesFrame(at('/briefs'), at('/throughput'))).toBe(true);
  });

  it('knows each live row again when news arrives', () => {
    // Rows without a key would be rebuilt every few seconds, losing focus and drawing the eye for nothing.
    const job = (id: string, status: string) => ({ id, kind: 'verify', subject: id, status, at });
    expect(renderJobsList([job('a', 'running'), job('b', 'done')]).match(/data-row="[^"]+"/g)).toEqual(['data-row="a"', 'data-row="b"']);
  });

  it('uses one set of timings in styles and scripts', () => {
    const css = readFileSync(new URL('../../../apps/site/src/styles/site.css', import.meta.url), 'utf8');
    for (const name of ['press', 'quick', 'base', 'enter', 'exit'] as const) expect(css).toContain(`--t-${name}: ${MOTION[name]}ms;`);
    expect(css).toContain(`--ease: ${EASE};`);
  });

  it('gives Back a step for each page, never for a period, filter, sort or amount shown', () => {
    const at = (url: string) => parseViewerRoute(url);
    const same = (from: string, to: string) => adjusts(at(from), at(to)!);
    expect(same('/', '/?period=week')).toBe(true);
    expect(same('/proofs', '/proofs?outcome=refuted&show=40')).toBe(true);
    expect(same('/proofs/projects?sort=az', '/proofs/projects')).toBe(true);
    expect(same('/live?agent=a1', '/live?agent=a1&tab=family')).toBe(true);
    expect(same('/live?agent=a1', '/live?agent=b2')).toBe(false);
    expect(same('/proofs', '/proofs/projects')).toBe(false);
    expect(same('/proofs/changes/a', '/proofs/changes/b')).toBe(false);
  });
});
