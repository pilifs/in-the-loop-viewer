import { describe, expect, it } from 'vitest';
import type { FilterData } from '@loop/contract/viewer';
import { liveStatusLine } from '../src/screens/coverage.ts';
import { brewing, idleHead, logNote, logTail, noFindings, noMatches, quietBoard } from '../src/screens/empty.ts';

const words = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

describe('empty states', () => {
  it('tells a quiet day from an idle one, and always offers a wider window', () => {
    const day = (commits: number, jobs: number) => ({ window: { period: 'day', from: '2026-12-09', to: '2026-12-09', days: 1 }, commits, jobs }) as Parameters<typeof quietBoard>[1];
    expect(words(quietBoard('day', day(180, 1), 0, '2026-12-08'))).toBe('No changes reviewed on 9 Dec. 180 commits and 1 job so far. Last review: 8 Dec. Week · Month · All time');
    expect(words(quietBoard('day', day(0, 0), 0, '2026-12-08'))).toBe('Even the garbage collector had the day off. No commits, jobs or reviews on 9 Dec. Week · Month · All time');
    expect(words(quietBoard('day', day(5, 5), 2, null))).toContain('2 changes reviewed on 9 Dec, none with claims.');
    expect(words(quietBoard('month', { ...day(5, 5) }, 0, null))).toMatch(/All time$/);
  });

  it('offers to drop the filter that brings the most back', () => {
    const change = (project: string, date: string, open: number) => ({ key: `${project}-${date}`, project, name: project, owner: null, src: 'os', isPr: true, date, outcomes: { open }, claims: [], issues: 0 });
    const data = {
      meta: { periods: { day: { from: '2026-12-09' }, week: { from: '2026-12-03' }, month: { from: '2026-11-10' }, all: { from: '2026-10-24' } } },
      changes: [change('cli', '2026-12-04', 0), change('io', '2026-12-04', 2), change('io', '2026-12-05', 1)],
      projects: [], regressions: { rows: [] },
    } as unknown as FilterData;
    const html = noMatches('proofs', new URL('https://x.test/proofs?project=cli&outcome=open'), { project: 'cli', outcome: 'open' }, data, (k) => k);
    expect(words(html)).toBe('No changes match these 2 filters Drop “cli” to see 2 Clear all filters');
    expect(html).toContain('href="/proofs?outcome=open"');
  });

  it('never jokes about findings, and points at what is listed below', () => {
    expect(words(noFindings(false, 8, 8))).toBe('No confirmed findings in this snapshot. 8 earlier findings and corrections are below.');
    expect(words(noFindings(false, 0, 0))).toBe('No confirmed findings in this snapshot.');
  });

  it('stops saying "live" and "working" once the feed has gone quiet', () => {
    const old = '2026-12-09T13:27:31Z';
    expect(liveStatusLine({ offline: false, running: true, asOf: old })).toBe('Paused. Last update 9 Dec, 13:27 UTC');
    expect(words(liveStatusLine({ offline: false, running: true, asOf: ago(1) }))).toMatch(/^Live · as of/);
    expect(words(logTail({ running: true, stale: true, lastAt: '2026-12-09T12:56:47Z' }))).toBe('LAST SEEN WORKING 9 DEC, 12:56');
    expect(idleHead({ asOf: null, snapAsOf: old }).lead).toBe('Last seen 9 Dec, 13:27 UTC. It may be hard at work; we can’t tell from here.');
    expect(idleHead({ asOf: ago(1), snapAsOf: old, next: 'Will it hold?' })).toMatchObject({ title: 'The factory is between briefs', lead: expect.stringMatching(/Up next: Will it hold\?$/) });
  });

  it('only waits for a log that can still come', () => {
    const stream = { running: true, lastSeq: 0, since: ago(3) };
    expect(logNote({ chosen: true, stream })).toMatch(/^<brew-wait since=/);
    expect(logNote({ chosen: true, stream, stale: true })).toBe('There’s no log to show for this session.');
    expect(logNote({ chosen: true, stream: null, ended: '2026-12-09T04:40:00Z' })).toBe('There’s no log to show for this session. It ended 9 Dec, 04:40 UTC.');
    expect(logNote({ chosen: true, stream: undefined })).toContain('Loading the log…'); // the feed hasn't answered yet
    expect(logNote({ chosen: false, others: true })).toBe('Pick an agent to read its log.');
    expect(logNote({ chosen: true, stream, paused: true })).toMatch(/^Publishing of agent logs is paused/);
  });

  it('brews in step with the clock, however often it is drawn again', () => {
    expect([4000, 6000, 180_000, 3_900_000].map(brewing)).toEqual(['Grinding… 4 s.', 'Tamping… 6 s.', 'Brewing… 3 min.', 'Grinding… 1 h 5 min.']);
    expect(brewing(-500)).toBe('Grinding… 0 s.');
  });
});
