import { describe, expect, it } from 'vitest';
import { findSecrets, redactValue } from '../src/scan.ts';

describe('secret scan', () => {
  const samples = {
    aws: 'key AKIAIOSFODNN7EXAMPLE here',
    github: 'token ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8',
    anthropic: 'sk-ant-api03-' + 'x'.repeat(80),
    pem: '-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----',
  };

  for (const [name, text] of Object.entries(samples)) {
    it(`finds a ${name} secret`, () => expect(findSecrets(text).length).toBeGreaterThan(0));
  }

  it('leaves commit hashes and ordinary prose alone', () => {
    expect(findSecrets('merged 67f2d5fea86c02ef951f1513e29c1c579419de46 into main')).toEqual([]);
    expect(findSecrets('secret = 0bbc66d7d41a0f92f59316b4367fce3b94dca398')).toEqual([]);
    expect(findSecrets('The parent returns its buffer recycler to the pool.')).toEqual([]);
  });

  it('redacts inside nested values without touching the rest', () => {
    const { value, redactions } = redactValue({ a: [`use ${samples.aws}`], b: 'plain' });
    expect(redactions).toBe(1);
    expect(JSON.stringify(value)).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(value.b).toBe('plain');
  });
});
