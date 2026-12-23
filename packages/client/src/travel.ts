/** Where screens sit relative to each other, so content can move the way the reader is going. */
import type { ViewerRoute, ViewerSection } from '@loop/contract/viewer';

export type Direction = -1 | 0 | 1;

/** Left to right as in the header. Findings belong with Proofs, and the live view with the factory. */
const ORDER: Record<ViewerSection, number> = { home: 0, proofs: 1, issues: 1, factory: 2, live: 2, trends: 3, briefs: 4, queue: 5, about: 6 };
const DEEPER = new Set<ViewerRoute['kind']>(['change', 'issue', 'brief', 'live']);
const TAB: Partial<Record<ViewerRoute['kind'], number>> = { projects: 1, issues: 2, throughput: 1 };

const LIVE_TABS = ['log', 'family', 'settings'];
const tab = (r: ViewerRoute) => (r.kind === 'live' ? LIVE_TABS.indexOf(r.tab) : (TAB[r.kind] ?? 0));

const place = (r: ViewerRoute) => ORDER[r.section] * 100 + (DEEPER.has(r.kind) ? 10 : 0) + tab(r);

/** 1 when the next screen is to the right or deeper, -1 when it is to the left or back out. */
export function direction(from: ViewerRoute | null, to: ViewerRoute): Direction {
  return from ? (Math.sign(place(to) - place(from)) as Direction) : 0;
}

/** The three lists under Proofs, which share one header, toolbar and filter panel. */
export const isList = (r: ViewerRoute | null) => r?.kind === 'proofs' || r?.kind === 'projects' || r?.kind === 'issues';

/** The brief catalogue and its throughput figures, which share one heading and filter form. */
export const isPortfolio = (r: ViewerRoute | null) => r?.kind === 'catalogue' || r?.kind === 'throughput';

/** The same page seen another way: a period, filter, sort or tab. It replaces the last view, so Back leaves the page. */
export function adjusts(from: ViewerRoute | null, to: ViewerRoute): boolean {
  const path = (r: ViewerRoute) => r.canonical.split('?')[0];
  if (!from || path(from) !== path(to)) return false;
  return from.kind !== 'live' || to.kind !== 'live' || from.agent === to.agent;
}

/** Screens with the same frame change in place: a dashboard's periods, and views that share a heading and filters. */
export function sharesFrame(from: ViewerRoute | null, to: ViewerRoute): boolean {
  if (isList(from)) return isList(to);
  if (isPortfolio(from)) return isPortfolio(to);
  return (to.kind === 'home' || to.kind === 'factory' || to.kind === 'live') && from?.kind === to.kind;
}
