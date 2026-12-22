/** Projection rules shared by server entry, SPA navigation and in-place updates. */
import { hhmm } from '@loop/contract/format';
import { STALE_PAUSED_MS } from '@loop/contract/live';
import type { MetaDoc, QueueDoc } from '@loop/contract';

export const PENDING_BRIEF = 'Brief pending publication';
export const STALE_QUEUE = 'Queue update overdue';

type Evidence = Pick<MetaDoc, 'coverage' | 'asOf' | 'usageSessions'>;

export function queueAvailability(meta: Evidence, now = Date.now()) {
  const c = meta.coverage;
  const until = c ? (Date.parse(meta.asOf) || 0) + STALE_PAUSED_MS : undefined;
  const scopes = c ? [c.queue, c.family, c.case] : [];
  const unavailable = scopes.includes('unavailable');
  const partial = scopes.includes('partial');
  const stale = until !== undefined && now >= until;
  const notice = unavailable ? 'Queue unavailable'
    : stale ? STALE_QUEUE
    : partial ? 'Partial queue · observed entries only' : '';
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

/** The Live status line, in the same words whether a page change or a live update writes it. */
export function liveStatusLine(o: { offline: boolean; running: boolean; asOf: string | null; snapAsOf: string | null; workspace: boolean }): string {
  const at = (iso: string, name: string) => `<span data-${name}asof-hhmm>${hhmm(iso)}</span> UTC`;
  if (o.offline) return o.workspace ? 'Offline · live updates paused' : 'Offline · showing cached snapshot';
  if (o.running) return o.asOf ? `Live · as of ${at(o.asOf, '')}` : 'Live · running';
  if (o.workspace) return o.asOf ? `Ended · last activity ${at(o.asOf, '')}` : 'Viewing recorded stream';
  if (o.asOf) return `Nothing running · last activity ${at(o.asOf, '')}`;
  return `Live status unavailable${o.snapAsOf ? ` · snapshot ${at(o.snapAsOf, 'snap-')}` : ''}`;
}

export function usageCoverage(meta: Evidence) {
  const c = meta.coverage;
  const scopes = c ? [c.session, c['usage-day']] : [];
  const counts = meta.usageSessions;
  const unavailable = scopes.includes('unavailable');
  const partial = scopes.includes('partial');
  const measured = !unavailable && (!partial || Boolean(counts?.included));
  const notice = unavailable ? 'Usage unavailable' : partial
    ? 'Partial usage · ' + (counts ? `${counts.included} of ${counts.eligible ?? 'unknown'} sessions included` : 'metrics pending')
    : '';
  return { measured, notice, partial };
}
