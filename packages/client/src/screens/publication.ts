/** Shared server and client presentation. Activity never names, links or numbers a case. */
import type { Publication, RecentDoc } from '@loop/contract';
import { dayMonthYear, dayTime, escHtml, hhmm } from '@loop/contract/format';
import { activityLabel, type PooledActivity } from '@loop/contract/live';

export function publicationHistory(publication?: Publication): string {
  if (!publication) return '';
  const time = (iso: string) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return `<time datetime="${escHtml(iso)}">${escHtml(iso)}</time>`;
    return `<time datetime="${escHtml(iso)}">${dayMonthYear(iso)}, ${d.toISOString().slice(11, 19)} UTC</time>`;
  };
  return `<p class="note" data-publication>Occurred ${time(publication.occurredAt)} · Published ${time(publication.publishedAt)}</p>`;
}

export function activityHeader(activity: PooledActivity | undefined): string {
  const heading = activity ? activityLabel(activity) : 'The factory is between briefs';
  const phase = activity?.phase;
  const description = phase === 'preparing'
    ? 'Setting up the inputs used to check the code.'
    : phase === 'checking' ? 'Comparing the observations with the claims and their controls.'
    : 'Checking how the code behaves against the claims in the proof plan.';
  return `<span class="label">${activity ? `Factory activity · ${hhmm(activity.asOf)} UTC` : 'Factory activity'}</span>
    <h1 class="title big" aria-live="polite">${heading}</h1>
    ${activity ? `<p class="lead">${description}</p>` : ''}
  `;
}

export function activityPanel(activity: PooledActivity | undefined, releases: RecentDoc['publications']): string {
  return `<div class="idle">
    <div data-activity-header>${activityHeader(activity)}</div>
    <section class="sec">
      <div class="sec-h"><h2>Recently published proofs</h2><a href="/proofs">All proofs ›</a></div>
      ${releases?.length ? releases.map(row => `<a class="link-row" href="/proofs/changes/${escHtml(row.key)}">
        <span><b>${escHtml(row.title)}</b><span class="label block">Published ${dayTime(row.publishedAt)} UTC</span></span>
        <span class="ar" aria-hidden="true">›</span></a>`).join('') :
        '<p class="note">Browse the proof board for results and evidence.</p>'}
    </section>
  </div>`;
}
