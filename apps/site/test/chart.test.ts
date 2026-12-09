import { describe, expect, it } from 'vitest';
import { chart } from '../src/lib/chart.ts';

describe('trend charts', () => {
  it('labels the peak and keeps it inside the plot', () => {
    const m = chart('Commits', [0, 1, 9, 2], '2026-10-24');
    expect(m.peakLabel).toBe('peak 9/day · 26 Oct');
    expect(m.peakShift).toBe('center');
    expect(chart('X', [9, 0, 0, 0], '2026-10-24').peakShift).toBe('left');
    expect(chart('X', [0, 0, 0, 9], '2026-10-24').peakShift).toBe('right');
  });
  it('draws a running total that ends at the top', () => {
    const m = chart('X', [1, 1, 2], '2026-10-24');
    expect(m.line.endsWith(' 4.0')).toBe(true);
    expect(m.aria).toContain('4 since 24 Oct');
  });
});
