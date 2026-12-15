import type { BriefHistory, Preparation } from '@loop/contract';

export function elapsed(a?: string | null, b?: string | null): number | null {
  if (!a || !b) return null;
  const d = Date.parse(b) - Date.parse(a);
  return Number.isFinite(d) && d >= 0 ? d : null;
}

export function optedIn(row: BriefHistory) {
  return row.planned.some(({ setting, value }) => setting === 'earlySetup' && value === 'yes');
}

export function preparationLabel(state?: Preparation['state'] | null): string {
  if (!state) return 'opted in';
  if (state === 'stopped') return 'awaiting watcher';
  if (state === 'stale') return 'invalidated';
  return state;
}

/** Split start-to-readiness at the foreground boundary. A ready attempt
 * can sit unused for hours, which contributes to neither interval. */
export function preparationTiming(p: Preparation) {
  const duration = elapsed(p.started, p.readyAt);
  const started = p.started ? Date.parse(p.started) : NaN;
  const foreground = p.foregroundAt ? Date.parse(p.foregroundAt) : NaN;
  const ready = p.readyAt ? Date.parse(p.readyAt) : NaN;
  const handoff = p.consumedAt ? Date.parse(p.consumedAt) - Math.max(ready, foreground) : NaN;
  if (
    !Number.isFinite(foreground) ||
    !Number.isFinite(started) ||
    foreground < started ||
    duration === null ||
    (p.consumedAt && !(handoff >= 0))
  ) {
    return { before: null, remaining: null, handoff: null };
  }
  const remaining = Math.max(0, ready - foreground);
  return {
    before: Math.max(0, duration - remaining),
    remaining,
    handoff: Number.isFinite(handoff) ? handoff : null,
  };
}

/** Only count priced, finished setup legs that belong to an unused attempt.
 * Never divide a shared session bill, double charge a run or price partial turns. */
export function withdrawnWork(rows: BriefHistory[]) {
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  for (const row of rows) {
    for (const p of row.lifecycle?.preparations ?? []) {
      if (!p.run) continue;
      if (seen.has(p.run)) ambiguous.add(p.run);
      seen.add(p.run);
    }
  }
  return rows.flatMap((row) => {
    const unused = new Set(
      row.lifecycle?.preparations
        ?.filter((p) => !p.draining && !p.consumedAt && (p.state === 'stale' || p.state === 'cancelled') && p.run)
        .map((p) => p.run as string),
    );
    return (row.lifecycle?.executions ?? [])
      .filter((e) => e.phase === 'setup' && e.run !== null && unused.has(e.run) && !ambiguous.has(e.run))
      .map((e) => ({
        duration: e.timeSource !== 'unknown' ? elapsed(e.started, e.ended) : null,
        usd: e.costSource === 'turns' && e.ended ? e.usd : null,
      }));
  });
}
