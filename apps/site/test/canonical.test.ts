import { describe, expect, it } from 'vitest';
import { canonicalRedirect, href } from '../src/lib/canonical.ts';

const u = (s: string) => new URL(s, 'https://loop.terminalvalue.net');

describe('canonical URLs', () => {
  it('leaves canonical URLs alone', () => {
    expect(canonicalRedirect(u('/'))).toBeNull();
    expect(canonicalRedirect(u('/proofs?source=synthetic&outcome=refuted'))).toBeNull();
  });
  it('orders parameters and drops unknown, invalid and default ones', () => {
    expect(canonicalRedirect(u('/proofs?outcome=refuted&utm_source=x&source=synthetic'))).toBe('/proofs?source=synthetic&outcome=refuted');
    expect(canonicalRedirect(u('/proofs?outcome=bogus'))).toBe('/proofs');
    expect(canonicalRedirect(u('/?period=all'))).toBe('/');
    expect(canonicalRedirect(u('/about?x=1'))).toBe('/about');
  });
  it('strips trailing slashes', () => {
    expect(canonicalRedirect(u('/proofs/'))).toBe('/proofs');
  });
  it('builds canonical hrefs', () => {
    expect(href('/proofs', { outcome: 'refuted' }, { source: 'open-source' })).toBe('/proofs?source=open-source&outcome=refuted');
    expect(href('/proofs', { outcome: 'refuted' }, { outcome: null })).toBe('/proofs');
  });
});
