/**
 * Server-rendered trend charts, as the designs draw them: a bar per day (grey) and the running total
 * (a black line), in a 260 × 64 viewBox stretched to the container. No client code.
 */
import { compact, dayMonth } from './format.ts';

export interface ChartModel {
  bars: string;
  line: string;
  peakLabel: string;
  peakLeft: string;
  peakShift: 'left' | 'center' | 'right';
  aria: string;
}

export function chart(name: string, daily: number[], from: string, fmt: (v: number) => string = (v) => compact(v), opts: { w?: number; h?: number } = {}): ChartModel {
  const W = opts.w ?? 260;
  const H = opts.h ?? 58;
  const base = H + 4;
  const n = daily.length || 1;
  const step = W / n;
  let run = 0;
  const cum = daily.map((v) => (run += v));
  const maxCum = cum[cum.length - 1] || 1;
  const maxDay = Math.max(0, ...daily) || 1;
  let line = '';
  let bars = '';
  for (let i = 0; i < daily.length; i++) {
    const x = (i + 0.5) * step;
    line += `${i ? ' L' : 'M'}${x.toFixed(1)} ${(base - (cum[i]! / maxCum) * H).toFixed(1)}`;
    if (daily[i]! > 0) bars += ` M${x.toFixed(1)} ${base} V${(base - (daily[i]! / maxDay) * H * 0.55).toFixed(1)}`;
  }
  const iMax = daily.indexOf(Math.max(0, ...daily));
  const pct = ((iMax + 0.5) * step) / W * 100;
  const day = new Date(Date.parse(`${from}T00:00:00Z`) + Math.max(0, iMax) * 86_400_000).toISOString().slice(0, 10);
  const peakLabel = `peak ${fmt(Math.max(0, ...daily))}/day · ${dayMonth(day)}`;
  return {
    bars: bars.trim(),
    line,
    peakLabel,
    peakLeft: `${pct.toFixed(1)}%`,
    peakShift: pct > 70 ? 'right' : pct < 30 ? 'left' : 'center',
    aria: `${name}: ${fmt(cum[cum.length - 1] ?? 0)} since ${dayMonth(from)}; ${peakLabel}`,
  };
}
