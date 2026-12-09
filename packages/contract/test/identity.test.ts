import { describe, expect, it } from 'vitest';
import { canonicalJson, contentHash, hmacHex, snapshotId, timingSafeEqualHex } from '../src/identity.ts';

describe('identity', () => {
  it('canonical JSON sorts keys at every depth and drops undefined', () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: undefined, x: 0 }], c: null } })).toBe('{"a":{"c":null,"d":[2,{"x":0,"z":1}]},"b":1}');
  });

  it('content hashes ignore key order', async () => {
    expect(await contentHash({ a: 1, b: [1, 2] })).toBe(await contentHash({ b: [1, 2], a: 1 }));
    expect(await contentHash({ a: 1 })).not.toBe(await contentHash({ a: 2 }));
    expect(await contentHash('x')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('snapshot ids are deterministic and change with any input', async () => {
    const input = {
      tenant: 'in-the-loop',
      streamSeq: 10,
      sourceSha: 'abc',
      adapter: { name: 'in-the-loop', version: '1.0.0' },
      compiler: { version: '1.0.0' },
      tenantConfigSha256: 'f'.repeat(64),
      documents: { meta: 'a'.repeat(64), copy: 'b'.repeat(64) },
    };
    const a = await snapshotId(input);
    expect(a).toMatch(/^s1-[0-9a-f]{16}$/);
    expect(await snapshotId({ ...input })).toBe(a);
    expect(await snapshotId({ ...input, streamSeq: 11 })).not.toBe(a);
    expect(await snapshotId({ ...input, documents: { ...input.documents, meta: 'c'.repeat(64) } })).not.toBe(a);
  });

  it('HMAC matches a known vector and compares in constant time', async () => {
    // RFC 4231 test case 2
    expect(await hmacHex('Jefe', 'what do ya want for nothing?')).toBe('5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');
    expect(timingSafeEqualHex('abcd', 'abcd')).toBe(true);
    expect(timingSafeEqualHex('abcd', 'abce')).toBe(false);
    expect(timingSafeEqualHex('abcd', 'abc')).toBe(false);
  });
});
