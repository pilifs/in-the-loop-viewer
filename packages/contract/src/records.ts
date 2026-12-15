/**
 * Factory records v1: the general contract every tenant's adapter projects its raw stream into.
 *
 * The chain: factory → run (a brief or a case) → step → session (agent, model, effort) → event →
 * artifact (commit, change, job). Outcomes sit on top, in the tenant's own vocabulary, which its
 * tenant manifest names. Nothing here mentions any one factory's terms.
 */

import type { CoverageMap } from './wire.ts';

export const RECORDS_VERSION = 1 as const;

export type ArchiveState = 'available' | 'pending' | 'withheld' | 'unknown';

export interface TraceLocation {
  archiveState: ArchiveState;
  publicUrl: string | null;
}

export type Iso = string;
export type Day = string;

export interface Publication {
  v: 1;
  occurredAt: Iso;
  publishedAt: Iso;
  gitAvailable: boolean;
}

export interface Usage {
  apiCalls: number;
  toolCalls: number;
  /** Fresh input tokens (not from cache). */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface SessionRecord {
  id: string;
  title: string | null;
  client: string | null;
  models: string[];
  efforts: string[];
  started: Iso | null;
  ended: Iso | null;
  /** "running" while it has no end. */
  status: 'running' | 'ended' | 'unknown';
  usage: Usage;
  peakContextTokens: number | null;
  commits: number;
  forkOf: string | null;
  /** Which runs and steps it worked on. */
  work: Array<{ run: string; step: string; started: Iso }>;
  /** Verified trace availability (v2); URLs are resolved on demand and never embedded in immutable docs. */
  archiveState?: ArchiveState;
  log: { lines: number; gzipBytes: number; url: string | null } | null;
}

/** Usage for one UTC day, model and effort. */
export interface UsageRecord extends Usage {
  day: Day;
  model: string;
  effort: string;
  /** False when sessions that day ran several models or efforts and the split was apportioned by model calls. */
  exact: boolean;
}

/** Version-control activity for one UTC day. */
export interface ActivityRecord {
  day: Day;
  commits: number;
  /** Commits linked to the session that made them. */
  tracedCommits: number;
}

export interface ClaimRecord {
  id: string;
  role: string | null;
  statement: string;
  /** One key of the tenant's outcome vocabulary. */
  outcome: string;
  /** Pinned parent/fix revisions when this claim came from a revision-pair review. */
  revisions?: { parent: string | null; fix: string | null };
  /** True when a historical example's title stands in for original per-claim statements. */
  fromTitle?: true;
}

export interface ProjectRef {
  /** Stable id: "github.com/org/repo" for open source, "synthetic/<slug>" for a mock project. */
  id: string;
  name: string;
  owner: string | null;
  url: string | null;
}

/** A change the factory verified. */
export interface ChangeRecord {
  publication?: Publication;
  id: string;
  source: 'open-source' | 'synthetic';
  /** True when the upstream change is explicitly an open-source pull request. */
  isPr: boolean;
  project: ProjectRef;
  /** How the change is referred to: "#452", "@1a2b3c4", "ex 196". */
  ref: { label: string; number: number | null; url: string | null };
  title: string;
  /** What the change does, in a paragraph or two (inline markdown: `code`). */
  summary: string | null;
  /** Its separate assessments' own titles, when they say more than the change's title. */
  assessments: string[];
  /** Repository-relative path to the record's evidence directory, when available. */
  path: string;
  /** Where its record lives (the evidence a reader can open). */
  url: string;
  verifiedAt: Iso | null;
  /** Claim counts per outcome key. */
  outcomes: Record<string, number>;
  claims: ClaimRecord[];
  /** Confirmed findings linked to this change. */
  findings: number;
  /** The project's existing tests passed although a claim was refuted. */
  testsMissed: boolean;
}

export type FindingKind = 'new' | 'pre-existing' | 'unknown' | 'mixed' | 'proposal-only';

/** The public decision only. The original verdict, any draft and filing decisions remain independent. */
export interface FindingAssessment {
  version: 1;
  status: 'external' | 'internal' | 'question' | 'explained' | 'unresolved' | 'proposal' | 'fixed' | 'legacy' | 'withdrawn';
  title: string;
  summary: string;
  scope: string;
  at: Day;
  reviewedAt?: Day;
  lastTested: Day | null;
  primary: string;
  members: string[];
  review: 'pending' | 'in-progress' | 'blocked' | 'reviewed' | 'needs-review';
  interpretation: 'breach' | 'ambiguous' | 'intended' | 'claim-error' | 'artefact' | 'out-of-domain' | 'unresolved';
  surface: 'public-api' | 'extension' | 'internal' | 'model-only' | 'none';
  impact: 'demonstrated' | 'plausible' | 'not-demonstrated' | 'excluded-in-scope' | 'unknown';
  origin: 'introduced' | Exclude<FindingKind, 'new'>;
  upstream: 'unchecked' | 'unavailable' | 'no-match' | 'tracked' | 'fix-proposed' | 'fix-merged' | 'verified-fixed';
  action: 'draft-issue' | 'draft-question' | 'link-only' | 'hold' | 'correct-local' | 'archive';
  choice: 'pending' | 'reported' | 'declined' | 'handled';
  obligation: string;
  control: string;
  history: { at: string; summary: string }[];
  issues: string[];
  fixes: string[];
  checks: { target: string; result: 'reproduced' | 'absent' | 'source-only' | 'blocked' | 'not-run' | 'inconclusive'; detail: string }[];
  receipts: { parent: string | null; fix: string | null };
  role: string;
  expected: { parent: string | null; fix: string | null };
  polarity: 'matched-defect' | 'contradicted' | 'other';
  discoverySession?: string;
  confirmationSession?: string;
}

/** Something a verification found beyond the change's own question. */
export interface FindingRecord {
  publication?: Publication;
  id: string;
  change: string | null;
  project: ProjectRef;
  ref: { label: string; number: number | null; url: string | null };
  kind: FindingKind;
  status: 'confirmed' | 'internal' | 'question' | 'legacy' | 'history' | 'candidate' | 'dismissed';
  assessment?: FindingAssessment;
  eligible: boolean | null;
  decisionAt: Day | null;
  /** Only one row represents a grouped report in lists and counts. */
  representative: boolean;
  /** The factory's own grouping, e.g. "Questions for the maintainers". */
  section: string | null;
  title: string;
  statement: string;
  before: { rev: string; value: string } | null;
  after: { rev: string; value: string } | null;
  confirmedAt: Day | null;
  why: string | null;
  links: { review: string | null; evidence: string | null; change: string | null; session: string | null };
}

export type StepState = 'done' | 'running' | 'next' | 'waiting' | 'skipped' | 'archived';

export interface StepRecord {
  name: string;
  state: StepState;
  /** The agent settings for the step: "client · model · effort". */
  agent: { client: string | null; model: string | null; effort: string | null } | null;
}

/** A run: one brief or case making its way through the factory's steps. */
export interface RunRecord {
  publication?: Publication;
  lifecycle?: import('./portfolio.ts').BriefLifecycle;
  /** Explicit public phase assignments as recorded by the queue. */
  runNames?: string[];
  observedState?: string;
  id: string;
  kind: string | null;
  title: string;
  group: string | null;
  state: 'queued' | 'running' | 'done' | 'removed' | 'set-aside' | 'archived';
  steps: StepRecord[];
  /** Fine-grained progress, e.g. "setup-land", in the order they happened. */
  progress: string[];
  added: Iso | null;
  ended: Iso | null;
  member: { parent: string; position: string } | null;
  document: string | null;
  briefPending?: boolean;
  /** Settings, flattened ("domain.model" → "claude-fable-5-2"). */
  settings: Record<string, string>;
  setAside: string | null;
}

/** A group of runs that take turns together (a family). */
export interface GroupRecord {
  id: string;
  order: number;
  state: 'active' | 'parked' | 'ready' | 'done';
  since: Iso | null;
  why: string | null;
  runs: string[];
  rounds: Array<{ round: string; members: Array<{ slot: string; position: string; run: string | null; label: string | null }> }>;
}

export interface QueueRecord {
  earlySetup?: import('./portfolio.ts').EarlySetupLimits;
  limits: {
    perStep: Record<string, number>;
    sessions: number | null;
    cpus: number | null;
    memoryGiB: number | null;
    sessionCPUs: number | null;
    sessionGiB: number | null;
    autoLand: boolean;
    mode: string | null;
  };
  hold: { since: Iso; reason: string } | null;
  turn: { group: string | null; since: Iso | null; why: string | null };
  landings: { n: number; at: Iso | null; run: string | null };
  /** Default settings per kind of run. */
  kinds: Record<string, { for: string; settings: Record<string, string> }>;
}

export interface DocumentRecord {
  id: string;
  title: string;
  kind: string | null;
  date: string | null;
  byline: string | null;
  lead: string[];
  sections: Array<{ level: number; heading: string; words: number }>;
  words: number;
  url: string;
  cohort: Array<{ position: string; label: string; url: string | null; title: string }>;
}

export interface JobRecord {
  id: string;
  title: string;
  kind: string;
  /** A short name for what it ran on. */
  subject: string;
  submittedAt: Iso | null;
  startedAt: Iso | null;
  finishedAt: Iso | null;
  status: 'queued' | 'running' | 'passed' | 'failed' | 'other';
  executionStatus?: string | null;
  fulfillmentStatus?: string | null;
  conclusion?: string | null;
  derived?: boolean;
  session: string | null;
  run: string | null;
}

export interface LandingRecord {
  run: string;
  at: Iso | null;
  outcome: string | null;
  step: string | null;
}

export interface ArchiveRecord {
  sessions: number;
  gzipBytes: number;
  url: string;
}

export interface CopyBlock {
  format: 'text' | 'markdown' | 'json';
  text: string;
  origin: string;
  /** Drafted, not yet approved: a release compile fails while any remains, as for a placeholder. */
  draft?: true;
}

export interface FactoryRecords {
  v: typeof RECORDS_VERSION;
  tenant: string;
  /** The adapter that produced them, which is part of the snapshot identity. */
  adapter: { name: string; version: string };
  source: { sha: string | null; seq: number; at: Iso };
  /** Per-record-type inventory coverage (v2), when reported by the producer. */
  coverage?: CoverageMap;
  /** Private on-demand trace URL index (never written into immutable public documents). */
  traceIndex?: Record<string, TraceLocation>;
  copy: Record<string, CopyBlock>;
  sessions: SessionRecord[];
  usage: UsageRecord[];
  activity: ActivityRecord[];
  changes: ChangeRecord[];
  findings: FindingRecord[];
  runs: RunRecord[];
  groups: GroupRecord[];
  queue: QueueRecord;
  documents: DocumentRecord[];
  jobs: JobRecord[];
  landings: LandingRecord[];
  archive: ArchiveRecord;
}

// ---- live records ----------------------------------------------------------------------------------

export interface LiveAgent {
  /** Opaque 32-hex stream ID per execution leg (v2). */
  streamId?: string;
  step: string;
  run: string;
  session: string | null;
  client: string | null;
  model: string | null;
  effort: string | null;
  since: Iso | null;
  headless: boolean;
}

export interface LiveStateRecord {
  activity?: import('./live.ts').PooledActivity;
  asOf: Iso;
  hold: { since: Iso; reason: string } | null;
  turn: { group: string | null; since: Iso | null };
  agents: LiveAgent[];
  queued: number;
  queuedGroups: number;
  lastLanding: { at: Iso | null; run: string | null; n: number };
  recentJobs: string[];
}

export type LogKind = 'input' | 'reply' | 'tool' | 'error' | 'compaction';

export interface LogEventRecord {
  /** Opaque 32-hex stream ID per execution leg (v2). */
  streamId?: string;
  session: string;
  seq: number;
  at: Iso;
  kind: LogKind;
  who: string | null;
  text: string;
  tool: string | null;
  arg: string | null;
  step: string | null;
  headless: boolean;
}

/** What a tenant adapter must provide. Pure: no I/O. */
export interface TenantAdapter<Raw = unknown> {
  name: string;
  version: string;
  /** Raw states by type and key → factory records. */
  toRecords(raw: RawState, ctx: { tenant: TenantManifest; source: { sha: string | null; seq: number; at: Iso }; coverage?: CoverageMap }): FactoryRecords;
  /** One raw live-lane event → live records (ingest runs this on /ingest/live). */
  toLive(type: string, data: Raw): { state?: LiveStateRecord; event?: LogEventRecord } | null;
}

/** The current state of a raw stream: type → key → data. */
export type RawState = Map<string, Map<string, unknown>>;

/** A tenant's settings: hostname, name, links, outcome vocabulary, day boundary. */
export interface TenantManifest {
  v: 1;
  id: string;
  name: string;
  hostnames: string[];
  repository: { url: string; branch: string };
  /** Where a repository path is linked to: `${blobBase}${path}`. */
  links: { blobBase: string; treeBase: string; traces: string; data: string };
  outcomes: Array<{ key: string; label: string; color: 'established' | 'observed' | 'refuted' | 'open' | string }>;
  dayBoundary: 'UTC';
  started: Day;
  timeZone: 'UTC';
}
