import { describe, expect, it } from 'vitest';
import { applyEvents, envelopeProblems, parseNdjson, segmentName, toNdjson, type Envelope } from '../src/envelope.ts';

const ev = (seq: number, type: string, key: string, data?: unknown): Envelope => ({
  v: 1, stream: 'in-the-loop', seq, type, key, at: '2026-12-01T00:00:00Z', source: { sha: null },
  ...(data === undefined ? { deleted: true } : { data }),
}) as Envelope;

describe('envelopes', () => {
  it('names segments by zero-padded seq range', () => {
    expect(segmentName(1, 41)).toBe('000000001-000000041.ndjson');
  });

  it('round-trips NDJSON', () => {
    const items = [ev(1, 'session', 'a', { x: 1 }), ev(2, 'session', 'b', { x: 2 })];
    expect(parseNdjson(toNdjson(items))).toEqual(items);
  });

  it('applies full-state upserts: the highest seq wins per key, tombstones delete', () => {
    const state = new Map<string, Map<string, unknown>>();
    applyEvents(state, [ev(1, 'session', 'a', { v: 1 }), ev(3, 'session', 'a', { v: 3 }), ev(2, 'session', 'a', { v: 2 }), ev(4, 'session', 'b', { v: 4 })]);
    expect(state.get('session')!.get('a')).toEqual({ v: 3 });
    applyEvents(state, [ev(5, 'session', 'b')]);
    expect(state.get('session')!.has('b')).toBe(false);
  });

  it('reports malformed envelopes', () => {
    expect(envelopeProblems(ev(1, 'session', 'a', {}))).toEqual([]);
    expect(envelopeProblems({ v: 2 }).length).toBeGreaterThan(0);
  });
});
