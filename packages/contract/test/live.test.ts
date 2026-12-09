import { describe, expect, it } from 'vitest';
import { freshness, signingString, STALE_PAUSED_MS, STALE_RECONNECTING_MS } from '../src/live.ts';

describe('live protocol', () => {
  const now = Date.parse('2026-12-09T12:00:00Z');
  it('applies the stale rules', () => {
    expect(freshness(null, now)).toBe('unknown');
    expect(freshness(new Date(now - 5_000).toISOString(), now)).toBe('live');
    expect(freshness(new Date(now - STALE_RECONNECTING_MS - 1).toISOString(), now)).toBe('reconnecting');
    expect(freshness(new Date(now - STALE_PAUSED_MS - 1).toISOString(), now)).toBe('paused');
  });

  it('signs tenant, time, method, path and body hash, one per line', () => {
    expect(signingString('t', '2026-12-09T12:00:00Z', 'post', '/ingest/live', 'ab')).toBe('t\n2026-12-09T12:00:00Z\nPOST\n/ingest/live\nab');
  });
});
