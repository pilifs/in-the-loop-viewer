/**
 * What the site says where there is nothing to show. The server and the app both take their words from
 * here, so an empty page reads the same however it was reached.
 *
 * A headline may be playful. The line after it states a fact and, where there is one, offers a way out, so
 * nothing is lost if the joke falls flat. Findings, refuted claims, security records, removed records,
 * paused logs and money stay plain, and no joke claims to know what an agent is doing.
 */
import type { Period, PeriodWindow } from '@loop/contract';
import { dayMonth, escHtml, hhmm, int, plural } from '@loop/contract/format';
import { freshness } from '@loop/contract/live';
import { chips, FILTER_KEYS, listed, VIEW_PATH, type FilterData, type Filters, type View } from '@loop/contract/viewer';

type Way = [label: string, href: string];

const link = ([label, url]: Way) => `<a href="${escHtml(url)}">${escHtml(label)}</a>`;
/** With more than one, the first is the one most likely wanted. */
const button = ([label, url]: Way, i: number, all: Way[]) => `<a class="btn${i || all.length < 2 ? '' : ' solid'}" href="${escHtml(url)}">${escHtml(label)}</a>`;

/** Ways out, as buttons under a message. */
export const waysOut = (ways: Way[]) => (ways.length ? `<div class="ways">${ways.map(button).join('')}</div>` : '');

/** A message that stands in for a whole list or page. `facts` is HTML. */
function block(headline: string, facts: string, ways: Way[] = []): string {
  return `<div class="empty"><h2>${headline}</h2>${facts ? `<p class="note">${facts}</p>` : ''}${waysOut(ways)}</div>`;
}

/** A message in one line of a section that has more in it. `facts` is HTML. */
const line = (headline: string, facts: string) => `<p class="note"><b>${headline}</b> ${facts}</p>`;

/** What the reader typed, short enough to repeat back. */
export const quoted = (text: string) => `“${escHtml(text.length > 40 ? `${text.slice(0, 39).trimEnd()}…` : text)}”`;

/** "9 Dec, 13:27", or just the time when it is today's. */
export function when(iso: string, now = Date.now()): string {
  const today = new Date(now).toISOString().slice(0, 10) === new Date(iso).toISOString().slice(0, 10);
  return today ? hhmm(iso) : dated(iso);
}
const dated = (iso: string) => `${dayMonth(iso)}, ${hhmm(iso)}`;

/** A family's title without its number in the queue. */
export const briefTitle = (f: { id: string; title: string | null }) => (f.title ?? f.id).replace(/^\d+\s·\s/, '');
const sentence = (s: string) => (/[.?!…]$/.test(s) ? s : `${s}.`);

// ---- Overview and Factory ---------------------------------------------------------------------------

const OFF: Record<Period, string> = { day: 'the day', week: 'the week', month: 'the month', all: '' };
const WIDER: Array<[Period, string, string]> = [['week', 'Week', '/?period=week'], ['month', 'Month', '/?period=month'], ['all', 'All time', '/']];
const during = (period: Period, w: PeriodWindow) =>
  period === 'all' ? '' : period === 'day' ? ` on ${dayMonth(w.to)}` : ` from ${dayMonth(w.from)} to ${dayMonth(w.to)}`;

/** Over the claim board, for a period that has nothing to light. */
export function quietBoard(
  period: Period,
  { window: w, commits, jobs }: { window: PeriodWindow; commits: number; jobs: number },
  changes: number,
  lastReview: string | null | undefined,
): string {
  const from = (['day', 'week', 'month', 'all'] as const).indexOf(period);
  const wider = WIDER.slice(from).map(([, label, url]) => link([label, url])).join(' · ');
  const ways = wider ? `<span class="ways-in">${wider}</span>` : '';
  if (changes) return `${plural(changes, 'change')} reviewed${during(period, w)}, none with claims. ${ways}`;
  if (!commits && !jobs) {
    if (period === 'all') return 'Nothing recorded yet.';
    return `<b>Even the garbage collector had ${OFF[period]} off.</b> No commits, jobs or reviews${during(period, w)}. ${ways}`;
  }
  const done = `${plural(commits, 'commit')} and ${plural(jobs, 'job')} so far.`;
  return `No changes reviewed${during(period, w)}. ${done}${lastReview ? ` Last review: ${dayMonth(lastReview)}.` : ''} ${ways}`;
}

export const noModelCalls = (period: Period, w: PeriodWindow) =>
  period === 'all' ? '<p class="note">No model calls yet.</p>' : line(`Every model had ${OFF[period]} off.`, `No model calls${during(period, w)}.`);

export const NO_JOBS = line('The machine is enjoying the quiet.', 'No recent jobs.');
export const NO_USAGE = 'Token and model figures aren’t in this snapshot';

// ---- Proofs and Findings ----------------------------------------------------------------------------

/** The filters leave nothing. Offers to drop whichever one brings the most back. */
export function noMatches(view: Exclude<View, 'issues'>, url: URL, f: Filters, d: FilterData, projectName: (key: string) => string): string {
  const noun = view === 'proofs' ? 'changes' : 'projects';
  const chosen = FILTER_KEYS.filter((k) => f[k]);
  if (!chosen.length) return block(`No ${noun} yet`, '');
  const dropped = chips(view, url, f, projectName).map((chip, i) => ({ ...chip, n: listed(view, { ...f, [chosen[i]!]: undefined }, d) }));
  const best = dropped.reduce((a, b) => (b.n > a.n ? b : a));
  const clear: Way = [chosen.length === 1 ? 'Clear filter' : 'Clear all filters', VIEW_PATH[view]];
  return block(
    `No ${noun} match ${chosen.length === 1 ? 'this filter' : `these ${chosen.length} filters`}`,
    '',
    chosen.length > 1 && best.n ? [[`Drop “${best.label.replace(/^Project: /, '')}” to see ${int(best.n)}`, best.href], clear] : [clear],
  );
}

/** A search in one of the Overview panels finds nothing. */
export function noneFound(what: 'change' | 'project', typed: string): string {
  const text = typed.trim();
  if (!text) return `<p>No ${what}s here.</p>`;
  const exception = `NoSuch${what === 'change' ? 'Change' : 'Project'}Exception.`;
  const hint = what === 'change' ? 'Try a project, a PR number or a word from the title.' : 'Try part of a name.';
  return `<div class="ed-none"><b class="thrown">${exception}</b><p>No ${what}s match ${quoted(text)}. ${hint}</p></div>`;
}

export const noClaims = (evidence: string | null | undefined) =>
  `No claims are recorded for this change.${evidence ? ` The evidence is <a href="${escHtml(evidence)}" target="_blank" rel="noopener">on GitHub</a>.` : ''}`;

const OUTCOME_CLAIMS: Record<string, string> = { established: 'established claims', observed: 'observed claims', refuted: 'refuted claims', open: 'claims left open' };
export const noneWithOutcome = (outcome: string) => `No ${OUTCOME_CLAIMS[outcome] ?? 'such claims'} on this change.`;

/** `below` counts the rows in the sections after the confirmed ones; `earlier` those that are history. */
export function noFindings(filtered: boolean, below: number, earlier: number): string {
  if (filtered) return `<p class="note">No confirmed findings match these filters. ${link(['Clear filters', '/issues'])}</p>`;
  const rest = below > earlier
    ? `${int(below)} other ${below === 1 ? 'finding is' : 'findings are'} below.`
    : below === 1 ? '1 earlier finding is below.' : `${int(below)} earlier findings and corrections are below.`;
  return `<p class="note">No confirmed findings in this snapshot.${below ? ` ${rest}` : ''}</p>`;
}

type Kept = 'proof' | 'finding' | 'brief';
/** Said in place of a record that the latest snapshot no longer has, or doesn't have yet. */
export const removed = (what: Kept, pending = false) => (pending ? `This ${what} hasn’t been published yet` : `This ${what} is no longer in the latest snapshot`);
export function removedPage(what: Kept, pending = false): string {
  const [label, url] = { proof: ['All proofs', '/proofs'], finding: ['All findings', '/issues'], brief: ['All briefs', '/briefs'] }[what] as Way;
  return `<div class="empty"><h1 class="title">${removed(what, pending)}</h1>${waysOut([[label, url]])}</div>`;
}

// ---- Briefs and Queue -------------------------------------------------------------------------------

export const NO_BRIEFS_LIST = block('The briefs list isn’t in this snapshot', '', [['See the queue', '/queue'], ['Browse proofs', '/proofs']]);

export const QUEUE_EMPTY = block('The agents have run out of briefs', 'New ones appear here as soon as they’re queued.', [['How the factory has grown', '/trends']]);
export const NO_LINE = line('No line.', 'Nobody else is waiting.');
export const NO_TURN = (next: { id: string; title: string | null } | null | undefined) =>
  block('No family has the turn', next ? `Next in line: ${escHtml(sentence(briefTitle(next)))}` : '');

// ---- Live -------------------------------------------------------------------------------------------

/** After this long without news, what a feed last said is history and no longer "now". */
export const isStale = (asOf: string | null | undefined, now = Date.now()) => freshness(asOf ?? null, now) === 'paused';

/** The head of the Live page while no agent runs. */
export function idleHead(o: { asOf: string | null; snapAsOf: string | null; next?: string | null; offline?: boolean; connecting?: boolean }): {
  status: string;
  title: string;
  lead: string;
} {
  if (o.connecting && !o.offline) {
    return { status: `Connecting${o.snapAsOf ? ` · snapshot from ${dated(o.snapAsOf)} UTC` : ''}`, title: 'Connecting to the factory', lead: '' };
  }
  if (o.asOf && !isStale(o.asOf)) {
    return {
      status: o.offline ? 'Offline · live updates paused' : 'Nothing running',
      title: 'The factory is between briefs',
      lead: `Last activity ${when(o.asOf)} UTC.${o.next ? ` Up next: ${escHtml(sentence(o.next))}` : ''}`,
    };
  }
  const seen = o.asOf ?? o.snapAsOf;
  return {
    status: o.offline ? 'Offline · live updates paused' : o.asOf ? 'Paused' : 'No live connection',
    title: 'We’ve lost sight of the factory',
    lead: `${seen ? `Last seen ${dated(seen)} UTC. ` : ''}It may be hard at work; we can’t tell from here.`,
  };
}

export const NO_AGENTS = '<p class="am">No agents are running.</p>';
export const LOGS_PAUSED = 'Publishing of agent logs is paused. Status still updates.';
export const NO_INPUTS = 'No inputs or replies here yet.';

export interface LogSituation {
  paused?: boolean;
  offline?: boolean;
  /** The reader chose an agent or a session, or one is running. */
  chosen: boolean;
  /** Its stream as the live feed knows it, null if the feed doesn't have it, undefined before the feed has answered. */
  stream?: { running: boolean; lastSeq: number; since: string | null } | null;
  /** The feed has gone quiet, so "running" is only what it last said. */
  stale?: boolean;
  ended?: string | null;
  /** There is an agent to pick. */
  others?: boolean;
}

/** What stands in for the rows of a log, as HTML. */
export function logNote({ paused, offline, chosen, stream, stale, ended, others }: LogSituation): string {
  if (paused) return LOGS_PAUSED;
  if (offline) return 'You’re offline. The log carries on here when you reconnect.';
  if (!chosen) return others ? 'Pick an agent to read its log.' : 'No agents are running.';
  if (stream === undefined || (stream && stream.lastSeq > 0)) return '<brew-wait then="Still loading.">Loading the log…</brew-wait>';
  if (stream?.running && !stale) return `<brew-wait since="${escHtml(stream.since ?? '')}">Nothing from this agent yet. Its log starts here.</brew-wait>`;
  return `There’s no log to show for this session.${ended ? ` It ended ${dated(ended)} UTC.` : ''}`;
}

/** The line under a log: when it last moved, and whether it still does. */
export function logTail(o: { running: boolean; lastAt: string | null; offline?: boolean; stale?: boolean; missing?: boolean }): string {
  const dot = (on: boolean) => `<span class="dot${on ? ' on' : ''}"></span>`;
  if (o.offline) return `${dot(false)}OFFLINE`;
  if (o.missing) return '';
  const at = o.lastAt ? `<time datetime="${escHtml(o.lastAt)}">${when(o.lastAt).toUpperCase()}</time>` : '';
  if (o.running && o.stale) return `${dot(false)}<span>LAST SEEN WORKING ${at}</span>`;
  if (o.running) return `${dot(true)}${at ? `${at} · WORKING` : 'WORKING'}`;
  return `${dot(false)}${at ? `${at} · ENDED` : 'ENDED'}`;
}

/** Beside an agent or a stream. */
export const runState = (running: boolean, stale: boolean, words: [on: string, off: string]) =>
  `<span class="st"><span class="dot${running && !stale ? ' on' : ''}"></span>${running ? (stale ? `was ${words[0]}` : words[0]) : words[1]}</span>`;

/** Sessions the snapshot knows of whose logs can't be read, so they aren't links. */
export function sessionsWithoutLogs(sessions: Array<{ id: string; step: string | null; label: string; ended: string | null }>): string {
  const head = (title: string) => `<div class="sec-h"><h2>${title}</h2><a href="/live?tab=family">Family view</a></div>`;
  if (!sessions.length) return `${head('Most recent logs')}<p class="note">No logs are published yet.</p>`;
  return `${head('Most recent sessions')}${sessions
    .map((s) => `<div class="link-row"><span><b class="mono">${escHtml(s.id.slice(0, 8))}</b><span class="label block">${s.step ? `${escHtml(s.step)} step · ` : ''}${escHtml(s.label)}${s.ended ? ` · ended ${dated(s.ended)} UTC` : ''}</span></span></div>`)
    .join('')}<p class="note">There are no logs to show for these sessions.</p>`;
}

// ---- Waiting ----------------------------------------------------------------------------------------

/** Java is coffee. None of these could be mistaken for something the factory reported. */
const VERBS = ['Grinding', 'Tamping', 'Brewing', 'Steeping', 'Frothing', 'Stirring', 'Pouring', 'Decanting'];

/** "Grinding… 4 s", "Brewing… 3 min". The word follows from the time alone: a new one every five seconds, then every minute. */
export function brewing(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  const word = VERBS[(m ? m - 1 : Math.floor(s / 5)) % VERBS.length];
  const time = !m ? `${s} s` : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
  return `${word}… ${time}.`;
}

// ---- Pages that aren't there ------------------------------------------------------------------------

/** An address nothing answers to, judged like any other claim. */
export const NOT_FOUND = `<div class="empty pg-lost">
  <span class="label">Claim</span>
  <h1 class="title">“This page exists.”</h1>
  <p class="verdict"><span class="swatch" aria-hidden="true"></span><strong>Refuted</strong></p>
  <p class="note">The address may be mistyped, or the record removed.</p>
  ${waysOut([['Overview', '/'], ['Proofs', '/proofs'], ['Briefs', '/briefs']])}
</div>`;
