import { describe, expect, it } from 'vitest';
import { STREAM_SCHEMAS } from '../src/streams.ts';
import { StreamValidator } from '../src/validate.ts';
import { toNdjson } from '../src/envelope.ts';

const v = new StreamValidator(STREAM_SCHEMAS['in-the-loop@1']!);
const commitDay = (seq: number, data: unknown) => ({ v: 1, stream: 'in-the-loop', seq, type: 'commit-day', key: `d${seq}`, at: '2026-12-01T00:00:00Z', source: { sha: 'abc' }, data });

describe('stream validation', () => {
  it('accepts a valid single-lane segment', () => {
    const r = v.checkSegment(toNdjson([commitDay(1, { date: '2026-12-01', commits: 3, traced: 2 }), commitDay(2, { date: '2026-12-02', commits: 1, traced: 1 })]));
    expect(r.ok).toBe(true);
    expect([r.lane, r.firstSeq, r.lastSeq, r.events]).toEqual(['records', 1, 2, 2]);
  });

  it('rejects schema violations with line numbers', () => {
    const r = v.checkSegment(toNdjson([commitDay(1, { date: 'yesterday', commits: -1, traced: 0 })]));
    expect(r.ok).toBe(false);
    expect(r.problems[0]).toMatch(/^line 1:/);
  });

  it('rejects seq that does not increase', () => {
    const d = { date: '2026-12-01', commits: 1, traced: 1 };
    expect(v.checkSegment(toNdjson([commitDay(2, d), commitDay(2, d)])).ok).toBe(false);
  });

  it('rejects unknown element types', () => {
    const r = v.checkSegment(toNdjson([{ ...commitDay(1, {}), type: 'nonsense' }]));
    expect(r.ok).toBe(false);
  });
});
