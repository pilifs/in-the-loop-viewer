/**
 * in-the-loop's raw stream, schema version 1: the elements its publisher emits, in its own terms.
 *
 * This file and raw/in-the-loop/schema/*.json describe the same thing. The JSON Schemas are what the
 * stream ships and what ingest validates against; these types are what the adapter reads.
 *
 * Consumer-driven: every field here is read by some view (docs/trace-table.md). Nothing is pulled that
 * no view needs: metrics and summaries, not transcripts; claim text and outcomes, not proof artefacts.
 */

import type { PooledActivity, Publication } from '@loop/contract';

export const RAW_SCHEMA_VERSION = 2;
export const SUPPORTED_RAW_SCHEMA_VERSIONS = [1, 2] as const;

export type Iso = string;
export type Day = string; // YYYY-MM-DD, UTC

export interface TokenCounts {
  input: number;
  output: number;
  thinking?: number; // dev only
  cacheRead: number;
  cacheWrite: number;
}

/** One agent session, from llm-dlc/traces/<id>/{manifest,metrics}.json and the queue's session table. */
export interface RawSession {
  id: string;
  title: string | null;
  client: string | null; // "claude" | "codex"
  models: string[];
  efforts: string[];
  started: Iso | null;
  ended: Iso | null;
  status: string | null; // "ended" | "running" | …
  prompts?: number; // dev only
  apiCalls: number;
  toolCalls: number;
  toolErrors?: number; // dev only
  compactions?: number; // dev only
  subagents?: number; // dev only
  commits: number;
  peakContextTokens: number | null;
  tokens: TokenCounts;
  /** Dev only, every field. */
  time: { elapsedMs?: number; agentMs?: number; modelMs?: number; toolMs?: number };
  /** The newest redacted log snapshot of this session (logs are cumulative prefixes of one log). */
  log: { lines: number; bytes?: number; gzipBytes: number; sha256?: string } | null;
  /** Verified trace availability (v2). */
  archiveState?: 'available' | 'pending' | 'withheld' | 'unknown';
  /** Verified unfenced public trace URL (v2; resolved on demand, never embedded in immutable docs). */
  publicUrl?: string | null;
  /** From the queue's session table: what it worked on. */
  queue: {
    kind?: string | null; // dev only; "product" | "pull-requests"
    primary?: boolean | null; // dev only
    parent: string | null; // the session it was forked from
    worked: Array<{ entry: string; phase: string; run?: string; started: Iso }>;
  } | null;
}

/** Usage for one UTC day, one model and one effort, summed over sessions. */
export interface RawUsageDay {
  date: Day;
  model: string;
  effort: string;
  apiCalls: number;
  toolCalls: number;
  tokens: TokenCounts;
  sessions?: number; // dev only
  /** False when a session ran several models or efforts that day and the split was apportioned by model calls. */
  exact: boolean;
}

/** Commits on in-the-loop's main line for one UTC day. */
export interface RawCommitDay {
  date: Day;
  /** Every commit. */
  commits: number;
  /** Commits that carry an LLM-Trace trailer, i.e. link to the session that made them. */
  traced: number;
}

export interface RawClaimSide {
  kind: string | null; // "formal proof", "finite original JVM", "open", …
  conclusion: string | null; // "established", "matched", "unexpected difference", "open", …
}

export interface RawClaim {
  id: string;
  role: string | null; // "Intent", "Remaining defect", "Control", …
  statement: string;
  sides: { parent?: RawClaimSide; fix?: RawClaimSide };
}

/** One published Proof Workflow review of a pull request revision pair. */
export interface RawReview {
  path: string; // repository-relative folder of review.json
  kind?: string; // dev only; "landed" | "release" | "proposed" | "fixture"
  state?: string; // dev only; "reported"
  workflow?: string | null; // dev only
  summary: string;
  revisions: { parent: string | null; fix: string | null };
  primaryOutcome?: string | null; // dev only
  claims: RawClaim[];
  /** When review.json first landed on main. */
  addedAt?: Iso | null; // dev only
}

/** One example from examples/: constructed (synthetic) or real-world (an older open-source verification). */
export interface RawExample {
  id: string; // "001"
  path: string;
  title: string;
  summary: string;
  origin: 'constructed' | 'real-world';
  system?: string | null; // dev only; subject system, e.g. "Box Office" or "Spring Framework"
  changeKind?: string | null; // dev only
  verdict: string | null; // result.json: "violation" | "verified" | "unverifiable" | null
  verdictLabel: string | null;
  expectedVerdict?: string | null; // dev only
  /** Whether the project's existing tests passed on the change (true while a violation was found means they missed it). */
  existingTestsPassed: boolean | null;
  addedAt?: Iso | null; // dev only
}

/**
 * A verified change: in-the-loop's reconciled record of one upstream change (a pull request or commit)
 * or one constructed example, with every review and example that verified it.
 *
 * The pull reconciles the older real-world examples with the merged-PR reviews by the upstream URL, so
 * one pull request is one change however many records verified it, and dates come from git history.
 */
export interface RawChange {
  publication?: Publication;
  id: string; // "pr:github.com/apache/commons-pool#452" | "commit:github.com/…@sha" | "example:001"
  origin: 'open-source' | 'constructed';
  upstream: {
    url: string;
    repository: string; // https://github.com/org/repo
    org: string;
    repo: string;
    kind: 'pull-request' | 'commit' | 'other';
    number: number | null;
    commit: string | null;
  } | null;
  system: string | null;
  title: string;
  verifiedAt: Iso | null;
  reviews: RawReview[];
  examples: RawExample[];
}

/** A review candidate: something a review found beyond the PR's own question (verification/review-candidates). */
export interface RawIssue {
  publication?: Publication;
  assessment?: import('@loop/contract').FindingAssessment;
  id: string; // "RC-06f827b619"
  pr: { url: string; org: string; repo: string; number: number } | null;
  change: string | null; // RawChange id
  claimId?: string | null; // dev only
  role?: string | null; // dev only
  /** How the register lists it: "registered as a defect; the two revisions differ", … */
  heading?: string; // dev only
  section: string; // the register section it sits in
  statement: string;
  observed: { parent: { rev: string; value: string } | null; fix: { rev: string; value: string } | null };
  links: { review: string | null; evidence: string | null };
  classification: string | null; // "regression" | "left-in-place" | "artefact" | "intended" | "question" | null
  classifiedAt: Day | null;
  why: string | null;
  register: { finding?: string; entry?: number } | null; // fields dev only
  /** The session that recorded the classification, when one did. */
  classifiedBySession: string | null;
  /** Whether the candidate is current against the latest tree (v2). */
  current?: boolean | null;
  /** Public lifecycle status of the candidate/register entry (v2). */
  publicStatus?: 'registered' | 'candidate' | 'classified' | 'stale' | 'not-observed' | 'unknown';
}

/** A brief document (llm-dlc/loops/*-brief.md or the copy a queue entry names). */
export interface RawBrief {
  name: string; // the queue entry name it belongs to, or the file stem
  path: string;
  title: string;
  /** The bold line under the title, e.g. "Fast-follow implementation brief · 5 December 2026". */
  byline: string | null;
  lead: string[]; // paragraphs before the first section
  sections: Array<{ level: number; heading: string; words: number }>;
  words: number;
  /** Rows of the first table with a "Case" column, when the brief has a cohort. */
  cohort: Array<{ case: string; prUrl: string | null; prLabel: string; title: string }>;
}

/** A queue family (llm-dlc/loop-summaries/queue.json families + rounds). */
export interface RawFamily {
  name: string;
  order: number; // position in the queue's turn order (1 = has the turn)
  state: 'active' | 'parked' | 'ready' | 'done';
  since: Iso | null;
  why: string | null; // why it waits, or why it has the turn
  entries: string[];
  /** Round members, for a family that hands out cases in rounds. */
  rounds: Array<{
    round: string;
    members: Array<{ slot?: string; position: string; entry: string | null; case?: string | null; pr?: string | null }>; // slot, case, pr: dev only
  }>;
}

/** A queue entry: one brief or case with its settings and progress. */
export interface RawCase {
  publication?: Publication;
  lifecycle?: import('@loop/contract').BriefLifecycle;
  name: string;
  kind: string | null; // "pull-requests" | "product" | …
  state: string; // "done" | "setup" | "domain" | "queued" | …
  done: string[]; // steps done: "generate-start", "setup-land", …
  runs: Record<string, string>;
  settings: Record<string, string>;
  added: Iso | null;
  ended: Iso | null;
  family: string | null;
  member: { parent: string; round?: string; slot?: string; position: string } | null; // round, slot: dev only
  generatedBy?: string | null; // dev only
  brief: string | null; // path of the brief copy
  landed?: Record<string, string>; // dev only; run → landing summary
  deadLetter: boolean;
  flagged: string | null; // why a session of it was flagged, if one was
}

/** The queue's own state: assembly limits, the hold, the turn, the landing counter. */
export interface RawQueue {
  earlySetup?: import('@loop/contract').EarlySetupLimits;
  assembly: {
    mode: string | null;
    generate: number | null;
    setup: number | null;
    domain: number | null;
    sessions: number | null;
    cpus: number | null;
    memoryGiB: number | null;
    sessionCPUs: number | null;
    sessionGiB: number | null;
    autoLand: boolean;
  };
  hold: { since: Iso; reason: string } | null;
  turn: { family: string | null; since: Iso | null; why: string | null; epoch?: number | null };
  landings: { n: number; at: Iso | null; run: string | null; commit?: string | null };
  kinds: Record<string, { for: string; settings: Record<string, string> }>;
  order?: string[]; // dev only; family names in turn order
}

/** A verification job and, when it has one, its result. */
export interface RawJob {
  id: string;
  title: string;
  purpose: string | null;
  capabilities: string[];
  submittedAt: Iso | null;
  session: string | null;
  run: string | null;
  status: string | null; // "passed" | "failed" | "running" | null (not run yet)
  startedAt: Iso | null;
  finishedAt: Iso | null;
  /** v2 job lifecycle facets (a passed job alone proves no claim). */
  executionStatus?: string | null;
  fulfillmentStatus?: string | null;
  conclusion?: string | null;
  derived?: boolean;
  wallSeconds?: number | null; // dev only
  summary?: string | null; // dev only
}

/** One landing attempt of a queued run (loop-summaries/<run>/landings.jsonl). */
export interface RawLanding {
  run: string;
  attempt?: string; // dev only
  entry?: string | null; // dev only
  stage: string | null;
  opened: Iso | null;
  closed: Iso | null;
  outcome: string | null; // "landed" | "continued" | …
}

/** Totals of the published trace archive. */
export interface RawTraceArchive {
  sessions: number;
  emptySessions?: number; // dev only
  /** Sum over sessions of the newest log snapshot, gzipped: the size of the archive a reader needs. */
  latestGzipBytes: number;
  /** Sum over every snapshot ever kept. */
  allSnapshotsGzipBytes?: number; // dev only
  snapshots?: number; // dev only
  publicBase: string; // where the redacted logs are served
}

/** What the factory is doing now: published continuously by the live lane, sampled once by the pull. */
export interface RawLiveState {
  activity?: PooledActivity;
  asOf: Iso;
  hold: { since: Iso; reason: string } | null;
  turn: { family: string | null; since: Iso | null };
  running: Array<{
    /** Opaque 32-hex execution leg identifier (v2). */
    streamId?: string;
    entry: string;
    phase: string; // "generate" | "setup" | "domain" | "land"
    run?: string | null; // dev only
    session: string | null;
    client: string | null;
    model: string | null;
    effort: string | null;
    since: Iso | null;
    headless: boolean;
  }>;
  queued: number;
  queuedFamilies: number;
  lastLanding: { at: Iso | null; run: string | null; n: number };
  recentJobs: string[]; // job ids, newest first
}

/** One event of an agent session's log, in the data plan's log schema. */
export interface RawLogEvent {
  /** Opaque 32-hex execution leg identifier (v2). */
  streamId?: string;
  session: string;
  seq: number; // position within the session's log
  at: Iso;
  kind: 'input' | 'reply' | 'tool' | 'error' | 'compaction';
  who: string | null; // "user" | "agent" | a subagent id
  text: string; // short, redacted
  tool: string | null;
  arg: string | null; // always null in v2
  step: string | null; // "generate" | "setup" | "domain" | null
  headless: boolean;
}

/** Page copy: published by the factory with its own records (llm-dlc/site/). */
export interface RawSiteCopy {
  page: string; // "home" | "factory" | "about" | "prompts" | "issue-notes" | …
  slot: string;
  format: 'text' | 'markdown' | 'json';
  text: string;
  /** Where it came from: "llm-dlc/site/…" or "stand-in" while the copy still lives with the viewer. */
  origin: string;
  /** Drafted and not yet approved; a release build fails while any copy is a draft. */
  draft?: boolean;
}

export interface RawElementTypes {
  session: RawSession;
  'usage-day': RawUsageDay;
  'commit-day': RawCommitDay;
  change: RawChange;
  issue: RawIssue;
  brief: RawBrief;
  family: RawFamily;
  case: RawCase;
  queue: RawQueue;
  job: RawJob;
  landing: RawLanding;
  'trace-archive': RawTraceArchive;
  'live-state': RawLiveState;
  'log-event': RawLogEvent;
  'site-copy': RawSiteCopy;
}

export type RawType = keyof RawElementTypes;

export const RECORD_TYPES: RawType[] = [
  'session', 'usage-day', 'commit-day', 'change', 'issue', 'brief', 'family', 'case', 'queue', 'job', 'landing',
  'trace-archive', 'site-copy',
];
export const LIVE_TYPES: RawType[] = ['live-state', 'log-event'];
