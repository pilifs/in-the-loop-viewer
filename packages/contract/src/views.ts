/**
 * View documents v1: one JSON document per view, compiled from factory records and read by the site.
 * Every document carries "v": 1. Numbers are raw; the site formats them. Times are UTC ISO strings.
 *
 * Names (the keys of a snapshot): meta, copy, summary/{period}, proofs/{period}, reviews, projects,
 * regressions, regressions/<id>, trends, queue, briefs/<name>, cases/<run>, prompts, highlights,
 * sessions/<id>.
 */

import type { ArchiveState, Publication, Day, FindingAssessment, FindingKind, Iso, StepState } from './records.ts';
import type { BrowseDoc, HomeDoc } from './browse.ts';
import type { ViewerDocV1 } from './viewer.ts';
import type { CoverageMap } from './wire.ts';

export const VIEWS_VERSION = 1 as const;
export const PERIODS = ['day', 'week', 'month', 'all'] as const;
export type Period = (typeof PERIODS)[number];

export interface Doc {
  v: typeof VIEWS_VERSION;
}

export interface PeriodWindow {
  period: Period;
  /** First and last UTC day included. */
  from: Day;
  to: Day;
  days: number;
}

/** meta: what every page needs about the tenant and the snapshot. */
export interface MetaDoc extends Doc {
  tenant: { id: string; name: string; tagline: string; repository: string; links: { blobBase: string; treeBase: string; traces: string; data: string } };
  outcomes: Array<{ key: string; label: string; color: string }>;
  started: Day;
  asOf: Iso;
  source: { sha: string | null; seq: number };
  periods: Record<Period, PeriodWindow>;
  /** Counters the header and the phone menu show. */
  nav: { issues: number; mergedPrs: number; tokensIn: number; queued: number };
  /** Bracketed placeholders still in the copy (a release compile fails while any remains). */
  placeholders: string[];
  /** Copy slots still marked draft (a release compile fails while any remains). */
  drafts: string[];
  /** Per-record-type inventory coverage (v2), so unavailable domains stay visibly unknown. */
  coverage?: CoverageMap;
  usageSessions?: { included: number; eligible: number | null };
}

export interface CopyDoc extends Doc {
  blocks: Record<string, { format: 'text' | 'markdown' | 'json'; text: string; origin: string }>;
}

export interface ModelTokens {
  model: string;
  tokensIn: number;
  tokensOut: number;
  apiCalls: number;
}

/** summary/{period}: Home and Factory figures. */
export interface SummaryDoc extends Doc {
  window: PeriodWindow;
  tokensIn: number;
  tokensOut: number;
  /** Cache reads over all tokens in, 0–1. */
  cacheHitRatio: number;
  modelCalls: number;
  toolCalls: number;
  commits: number;
  tracedCommits: number;
  changesVerified: number;
  jobs: number;
  /** The whole archive, whatever the period. */
  traceLogBytes: number;
  byModel: ModelTokens[];
  /** Tokens in from days whose split by model was apportioned by model calls, not measured. */
  apportionedTokensIn: number;
}

/** proofs/{period}: what the proofs found. */
export interface ProofsDoc extends Doc {
  window: PeriodWindow;
  changes: number;
  withClaims: number;
  withoutClaims: number;
  openSource: number;
  synthetic: number;
  /** Open-source pull requests (same predicate as ReviewRow.isPr). */
  mergedPrs: number;
  pullRequests: number;
  projects: { all: number; openSource: number; pullRequests: number; synthetic: number };
  outcomes: Record<string, number>;
  issues: { all: number; projects: string[] };
}

/** One row of the Proofs table. */
export interface ReviewRow {
  publication?: Publication;
  /** Stable URL-safe route key for /proofs/changes/<key>. */
  key: string;
  id: string;
  src: 'os' | 'syn';
  /** True when the upstream change is explicitly an open-source pull request. */
  isPr: boolean;
  /** Project key: the URL slug used by ?project= (e.g. "jackson-core", "box-office"). */
  project: string;
  name: string; // project display name
  owner: string | null;
  ref: string; // "#452"
  title: string;
  /** What the change does (inline markdown), and its assessments' titles when they add to the title. */
  summary: string | null;
  assessments: string[];
  path: string;
  href: string;
  date: Day | null;
  outcomes: Record<string, number>;
  issues: number;
  missed: boolean;
}

/** reviews: every verified change, newest first. */
export interface ReviewsDoc extends Doc {
  rows: ReviewRow[];
  /** Project options for the filter, most changes first. */
  projects: Array<{ key: string; name: string; owner: string | null; src: 'os' | 'syn'; changes: number }>;
}

export interface ProjectRow {
  /** Project key: the URL slug used by ?project=. */
  key: string;
  src: 'os' | 'syn';
  name: string;
  owner: string | null;
  href: string;
  changes: number;
  claims: number;
  outcomes: Record<string, number>;
  issues: number;
  lastVerified: Day | null;
}

export interface ProjectsDoc extends Doc {
  rows: ProjectRow[];
}

export type FindingSection = 'confirmed' | 'internal' | 'question' | 'legacy' | 'history';

export interface IssueRow {
  publication?: Publication;
  /** Missing only in snapshots built before confirmation decisions were available. */
  status?: FindingSection;
  decisionAt?: Day | null;
  scope?: string;
  witnesses?: number;
  disposition?: FindingAssessment['status'];
  id: string;
  kind: FindingKind;
  /** Project key: the URL slug used by ?project=. */
  project: string;
  name: string;
  owner: string | null;
  pr: number | null;
  prUrl: string | null;
  /** The factory's own grouping, e.g. "Questions for the maintainers". */
  section: string | null;
  title: string;
  before: string | null;
  after: string | null;
  confirmedAt: Day | null;
}

/** regressions: the confirmed issues found in open-source projects. */
export interface RegressionsDoc extends Doc {
  rows: IssueRow[];
  candidates: number;
  sections?: Record<Exclude<FindingSection, 'confirmed'>, IssueRow[]>;
  coverage?: {
    eligible: number;
    excluded: number;
    reviewed: number;
    unresolved: number;
    blocked: number;
    confirmedWitnesses: number;
    demonstrated: number;
    breaches: number;
    reported: number;
    repairs: number;
    verifiedFixes: number;
  };
}

/** regressions/<id>: one issue. */
export interface RegressionDoc extends Doc {
  issue: IssueRow & {
    assessment?: Pick<FindingAssessment,
      'primary' | 'members' | 'review' | 'interpretation' | 'surface' | 'impact' | 'upstream' | 'choice' |
      'lastTested' | 'obligation' | 'scope' | 'control' | 'history' | 'checks' | 'role' | 'expected' | 'polarity'>;
    evidenceLinks?: { label: string; href: string }[];
    statement: string;
    why: string | null;
    beforeRev: string | null;
    afterRev: string | null;
    note: string | null;
    /** The change it was found in: its title, what it does (inline markdown) and its assessments. */
    change: { title: string; summary: string | null; assessments: string[] } | null;
    links: { pr: string | null; review: string | null; evidence: string | null; change: string | null; session: string | null };
  };
  related: Array<{ id: string; kind: FindingKind; title: string }>;
}

export interface Series {
  key: 'commits' | 'modelCalls' | 'tokensIn' | 'tokensOut';
  name: string;
  /** One value per day from `from`. */
  daily: number[];
  total: number;
  last7: number;
  peak: { value: number; day: Day };
}

/** trends: daily series since the factory started. */
export interface TrendsDoc extends Doc {
  from: Day;
  to: Day;
  series: Series[];
}

export interface MemberRow {
  slot: string; // "T1"
  run: string | null;
  label: string; // "Commons Pool #452"
  title: string | null;
  url: string | null;
  steps: Record<'generate' | 'setup' | 'domain' | 'land', StepState>;
  /** One word for where it stands: done, running now, waiting, set aside. */
  stands: 'done' | 'running' | 'waiting' | 'set-aside' | 'archived';
  briefPending?: boolean;
  note: string | null;
}

export interface QueueFamilyRow {
  briefPending?: boolean;
  id: string;
  order: number;
  state: 'active' | 'parked' | 'ready' | 'done';
  title: string | null;
  entries: { startable: number; landing: number; running: number; total: number };
  why: string | null;
  runs: string[];
}

/** queue: families in turn order, and the one with the turn. */
export interface QueueDoc extends Doc {
  earlySetup?: import('./portfolio.ts').EarlySetupLimits;
  preparing?: Array<{ name: string; title: string; state: import('./portfolio.ts').Preparation['state'] | null; draining?: boolean }>;
  asOf: Iso;
  hold: { since: Iso; reason: string } | null;
  active: (QueueFamilyRow & { since: Iso | null; document: string | null; round: string | null; agent: string | null; members: MemberRow[] }) | null;
  waiting: QueueFamilyRow[];
  startable: number;
  /** The kinds of work the queue runs, each with the factory's one-line description. */
  kinds: Array<{ id: string; about: string }>;
}

/** briefs/<name>. */
export interface BriefDoc extends Doc {
  name: string;
  title: string;
  byline: string | null;
  lead: string[];
  sections: Array<{ heading: string; words: number }>;
  words: number;
  url: string;
  status: { label: string; since: Iso | null; started: number; total: number; agent: string | null };
  family: string | null;
  cohort: MemberRow[];
}

export interface AgentSettings {
  step: string;
  client: string | null;
  model: string | null;
  effort: string | null;
  session: string | null;
}

/** cases/<run>: a case's settings and family, for the Live page's tabs. */
export interface CaseDoc extends Doc {
  publication?: Publication;
  briefPending?: boolean;
  run: string;
  title: string;
  kind: string | null;
  workflow: string;
  family: string | null;
  slot: string | null;
  position: string | null;
  roundSize: number | null;
  steps: Array<{ name: string; state: StepState }>;
  progress: string[];
  agents: AgentSettings[];
  settings: Array<{ label: string; value: string }>;
  factory: Array<{ label: string; value: string }>;
  parent: {
    run: string;
    title: string;
    since: Iso | null;
    summary: string | null;
    counts: { cases: number; inDomain: number; waiting: number; setAside: number };
    members: MemberRow[];
  } | null;
}

export interface PromptsDoc extends Doc {
  prompts: Array<{ title: string; text: string }>;
}

export interface Highlight {
  label: string;
  num: number;
  text: string;
  href: string;
  short: string;
}

export interface HighlightsDoc extends Doc {
  slides: Highlight[];
}

/** sessions/<id>: one session's facts, for the Live page and finished logs. */
export interface SessionDoc extends Doc {
  id: string;
  title: string | null;
  client: string | null;
  models: string[];
  efforts: string[];
  started: Iso | null;
  ended: Iso | null;
  tokensIn: number;
  tokensOut: number;
  peakContextTokens: number | null;
  work: Array<{ run: string; step: string; started: Iso }>;
  /** Verified trace availability; resolved on demand via /live/trace/<id> rather than embedded. */
  archiveState?: ArchiveState;
  logUrl: string | null;
}

/** recent: the newest sessions and jobs, for idle states and the jobs list. */
export interface RecentDoc extends Doc {
  /** Only cleared records. No association to a live stream or pooled activity. */
  publications?: Array<{ key: string; title: string; publishedAt: Iso }>;
  sessions: Array<{ id: string; run: string | null; step: string | null; label: string; ended: Iso | null }>;
  jobs: Array<{
    id: string;
    kind: string;
    subject: string;
    status: string;
    at: Iso | null;
    executionStatus?: string | null;
    fulfillmentStatus?: string | null;
    conclusion?: string | null;
    derived?: boolean;
  }>;
}

/** og: the link-preview card for each page, by key (home, live, proofs, issues, factory, issues/<id>). */
export interface OgDoc {
  v: 1;
  /** The image is og/<hash>.png on the static host, 1200×630. */
  cards: Record<string, { hash: string; alt: string }>;
}

export interface DocTypes {
  portfolio: import('./portfolio.ts').PortfolioDoc;
  og: OgDoc;
  meta: MetaDoc;
  copy: CopyDoc;
  home: HomeDoc;
  browse: BrowseDoc;
  viewer: ViewerDocV1;
  summary: SummaryDoc;
  proofs: ProofsDoc;
  reviews: ReviewsDoc;
  projects: ProjectsDoc;
  regressions: RegressionsDoc;
  regression: RegressionDoc;
  trends: TrendsDoc;
  queue: QueueDoc;
  brief: BriefDoc;
  case: CaseDoc;
  prompts: PromptsDoc;
  highlights: HighlightsDoc;
  session: SessionDoc;
  recent: RecentDoc;
}

/** A snapshot: document name → content hash. The pointer names the current snapshot. */
export interface SnapshotDoc {
  v: 1;
  id: string;
  tenant: string;
  epoch?: string;
  generation?: number;
  createdFrom: { seq: number; sha: string | null; at: Iso };
  adapter: { name: string; version: string };
  compiler: { version: string };
  documents: Record<string, string>;
}

export interface Pointer {
  guarded?: true;
  v: 1;
  tenant: string;
  epoch?: string;
  generation?: number;
  snapshot: string;
  seq: number;
  at: Iso;
}
