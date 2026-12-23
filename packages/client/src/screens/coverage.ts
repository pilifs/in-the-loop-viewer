/** Projection rules shared by server entry, SPA navigation and in-place updates. */
import { dayMonth, hhmm } from '@loop/contract/format';
import { STALE_PAUSED_MS } from '@loop/contract/live';
import { isStale, NO_USAGE } from './empty.ts';
import type { MetaDoc, QueueDoc } from '@loop/contract';

/** For small spots. The brief's own page says it in full. */
export const PENDING_BRIEF = 'Not published yet';
export const STALE_QUEUE = 'Queue out of date';

type Evidence = Pick<MetaDoc, 'coverage' | 'asOf' | 'usageSessions'>;

export function queueAvailability(meta: Evidence, now = Date.now()) {
  const c = meta.coverage;
  const until = c ? (Date.parse(meta.asOf) || 0) + STALE_PAUSED_MS : undefined;
  const scopes = c ? [c.queue, c.family, c.case] : [];
  const unavailable = scopes.includes('unavailable');
  const partial = scopes.includes('partial');
  const stale = until !== undefined && now >= until;
  const notice = unavailable ? 'Queue not in this snapshot'
    : stale ? STALE_QUEUE
    : partial ? 'Part of the queue is missing' : '';
  return { until, notice, current: !notice, partial, unavailable, stale };
}

/** Expire the *rendered* observation even when polling is offline or a new version was deferred. */
export function expireQueueClaims(root: ParentNode, now = Date.now()): void {
  for (const node of root.querySelectorAll<HTMLElement>('[data-queue-until]')) {
    if (now < Number(node.dataset.queueUntil)) continue;
    node.removeAttribute('data-queue-until');
    node.removeAttribute('data-hint-title');
    node.removeAttribute('data-hint-body');
    node.textContent = STALE_QUEUE;
  }
}

/** A run goes by its title in its family. The live label is in capitals and repeats the step, so it only stands in. */
export function runTitle(now: { run: string | null; label: string | null }, active: QueueDoc['active'] | undefined): string | null {
  return active?.members.find((m) => m.run && m.run === now.run)?.label ?? now.label ?? now.run;
}

/** The status line beside an agent's log, in the same words whether the server, a page change or a live update writes it. */
export function liveStatusLine(o: { offline: boolean; running: boolean; asOf: string | null }): string {
  if (o.offline) return 'Offline · live updates paused';
  if (!o.asOf) return o.running ? 'Live · running' : 'No live connection';
  if (isStale(o.asOf)) return `Paused. Last update ${dayMonth(o.asOf)}, ${hhmm(o.asOf)} UTC`;
  return `${o.running ? 'Live · as of' : 'Ended · last activity'} <span data-asof-hhmm>${hhmm(o.asOf)}</span> UTC`;
}

export function usageCoverage(meta: Evidence) {
  const c = meta.coverage;
  const scopes = c ? [c.session, c['usage-day']] : [];
  const counts = meta.usageSessions;
  const unavailable = scopes.includes('unavailable');
  const partial = scopes.includes('partial');
  const measured = !unavailable && (!partial || Boolean(counts?.included));
  const notice = unavailable ? NO_USAGE : partial
    ? 'Partial usage · ' + (counts ? `${counts.included} of ${counts.eligible ?? 'unknown'} sessions included` : 'metrics pending')
    : '';
  return { measured, notice, partial };
}
