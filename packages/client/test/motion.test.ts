import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Period } from '@loop/contract/browse';
import { claimPath, PITCH } from '../src/claim-grid.ts';
import { EASE, MOTION } from '../src/motion.ts';
import { renderHomeScreen } from '../src/screens/home.ts';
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
    // Nothing can move when only text and attribute values differ.
    const shape = (html: string) => [...html.matchAll(/<(\/?[a-z][a-z0-9]*)/gi)].map((m) => m[1]).join(' ');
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

  it('uses one set of timings in styles and scripts', () => {
    const css = readFileSync(new URL('../../../apps/site/src/styles/site.css', import.meta.url), 'utf8');
    for (const name of ['press', 'quick', 'base', 'enter', 'exit'] as const) expect(css).toContain(`--t-${name}: ${MOTION[name]}ms;`);
    expect(css).toContain(`--ease: ${EASE};`);
  });
});
