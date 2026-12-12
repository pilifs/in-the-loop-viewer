import { describe, expect, it } from 'vitest';
import { hasDevOnly, stripDevOnly } from '../src/devonly.ts';
import { STREAM_SCHEMAS } from '../src/streams.ts';
import { StreamValidator } from '../src/validate.ts';

const schema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    secret: { type: 'number', 'x-dev-only': true },
    time: { type: 'object', properties: { elapsed: { type: 'number', 'x-dev-only': true }, started: { type: 'string' } } },
    rows: { type: 'array', items: { type: 'object', properties: { kind: { type: 'string', 'x-dev-only': true }, n: { type: 'number' } } } },
    landed: { type: 'object', additionalProperties: { type: 'string' }, 'x-dev-only': true },
    hold: { anyOf: [{ type: 'object', properties: { since: { type: 'string' }, note: { type: 'string', 'x-dev-only': true } } }, { type: 'null' }] },
  },
};

describe('dev-only fields', () => {
  it('strips tagged properties at any depth: nested, in arrays, whole maps, inside anyOf', () => {
    const data = { id: 'a', secret: 1, time: { elapsed: 5, started: 't' }, rows: [{ kind: 'x', n: 1 }], landed: { r: 's' }, hold: { since: 's', note: 'n' }, extra: true };
    expect(stripDevOnly(data, schema)).toEqual({ id: 'a', time: { started: 't' }, rows: [{ n: 1 }], hold: { since: 's' }, extra: true });
    expect(stripDevOnly({ id: 'a', hold: null }, schema)).toEqual({ id: 'a', hold: null });
    expect(data.secret).toBe(1); // the input is not changed
  });

  it('knows which schemas tag anything', () => {
    expect(hasDevOnly(schema)).toBe(true);
    expect(hasDevOnly({ type: 'object', properties: { id: { type: 'string' } } })).toBe(false);
  });

  it('strips whole segments the way production ingest does, and the result still validates', () => {
    const v = new StreamValidator(STREAM_SCHEMAS['in-the-loop@1']!);
    const event = {
      v: 1, stream: 'in-the-loop', seq: 1, type: 'trace-archive', key: 'archive', at: '2026-12-09T00:00:00Z', source: { sha: null },
      data: { sessions: 3, emptySessions: 1, latestGzipBytes: 10, allSnapshotsGzipBytes: 99, snapshots: 4, publicBase: 'https://example/' },
    };
    const before = `${JSON.stringify(event)}\n`;
    const report = v.checkSegment(before);
    const after = v.stripSegment(before);
    const data = JSON.parse(after).data;
    expect(data).not.toHaveProperty('emptySessions');
    expect(data).not.toHaveProperty('snapshots');
    expect(data).toHaveProperty('latestGzipBytes', 10);
    expect(report.ok).toBe(true);
    expect(v.checkSegment(after).ok).toBe(true);
    expect(v.stripSegment(after)).toBe(after); // idempotent, so a re-sent segment hashes the same
  });
});
