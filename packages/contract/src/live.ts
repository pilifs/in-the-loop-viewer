/**
 * The live protocol and the ingest API, written down as a contract (STRATEGY.md §4.4, §6 seam 4).
 *
 * Read side: pages poll one small state document. Everything else is immutable and named by hash or
 * by range, so it caches for a year:
 *   GET /live/state.json                         2 s at the edge, the only mutable response
 *   GET /f/<section>/<hash>                      an HTML fragment for one live section
 *   GET /live/log/<session>/<from>-<to>          HTML rows of a session's log, a closed range
 *   GET /live/log/<session>/index-<to>.json      where inputs and replies are, up to seq <to>
 *
 * Write side: the collector sends both lanes to one ingest API, signed with the tenant ingest key:
 *   GET  /ingest/high-water                      where to resume from
 *   POST /ingest/records                         one NDJSON record segment
 *   POST /ingest/live                            one NDJSON batch of live events
 */

export const LIVE_PROTOCOL_VERSION = 1 as const;

/** Sections of a page that update in place when their hash changes. */
export const LIVE_SECTIONS = ['now', 'jobs', 'queue-head', 'steps', 'agents'] as const;
export type LiveSection = (typeof LIVE_SECTIONS)[number];

export interface LiveStateDoc {
  v: typeof LIVE_PROTOCOL_VERSION;
  tenant: string;
  /** When the factory last reported (source time). Drives the stale rules. */
  asOf: string | null;
  /** When the server built this document. */
  servedAt: string;
  /** The records snapshot the site is serving; a page on an older one upgrades in place. */
  snapshot: string | null;
  /** Live version: increases with every accepted live batch. */
  liveSeq: number;
  /** Section → content hash of its current HTML fragment. */
  sections: Partial<Record<LiveSection, string>>;
  /** Session → last log seq known. */
  sessions: Record<string, number>;
  /** What runs now, in one line each, for the header chip and menu. */
  now: { label: string | null; run: string | null; step: string | null; agents: number; idle: boolean };
  counters: { queued: number };
  /** Publishing of log text is off (the kill switch); status still flows. */
  logsPaused: boolean;
}

/** Stale rules (canvas note): older than 2 minutes reconnects, older than 15 minutes pauses. */
export const STALE_RECONNECTING_MS = 2 * 60 * 1000;
export const STALE_PAUSED_MS = 15 * 60 * 1000;

export type Freshness = 'live' | 'reconnecting' | 'paused' | 'unknown';

export function freshness(asOf: string | null, now: number): Freshness {
  if (!asOf) return 'unknown';
  const age = now - Date.parse(asOf);
  if (Number.isNaN(age)) return 'unknown';
  if (age > STALE_PAUSED_MS) return 'paused';
  if (age > STALE_RECONNECTING_MS) return 'reconnecting';
  return 'live';
}

/** Poll intervals: fast where something live is on the page, slow where only the chip is. */
export const POLL_FAST_MS = 3000;
export const POLL_SLOW_MS = 30000;

/** Demand-driven freshness: the collector flushes often only while someone watches. */
export const FLUSH_WATCHED_S = 2;
export const FLUSH_IDLE_S = 30;
/** A viewer poll in this window counts as someone watching. */
export const WATCH_WINDOW_MS = 60_000;

/** Log ranges are sealed at this many events or after this long, whichever comes first. */
export const LOG_RANGE_EVENTS = 500;
export const LOG_RANGE_MS = 15 * 60 * 1000;
/** The Live page renders this many of the newest events inline. */
export const LOG_INLINE_EVENTS = 200;

export function fragmentUrl(section: LiveSection, hash: string): string {
  return `/f/${section}/${hash}`;
}

export function logRangeUrl(session: string, from: number, to: number): string {
  return `/live/log/${encodeURIComponent(session)}/${from}-${to}`;
}

export function logIndexUrl(session: string, to: number): string {
  return `/live/log/${encodeURIComponent(session)}/index-${to}.json`;
}

/** The index the ↑↓ navigator walks: positions of inputs and replies up to a seq. */
export interface LogIndexDoc {
  v: 1;
  session: string;
  to: number;
  /** seq of every input and reply, ascending. */
  io: number[];
  first: number | null;
}

// ---- ingest API ------------------------------------------------------------------------------------

export const SIGNATURE_HEADER = 'x-loop-signature';
export const TIMESTAMP_HEADER = 'x-loop-timestamp';
export const TENANT_HEADER = 'x-loop-tenant';
export const SEGMENT_HEADER = 'x-loop-segment';
/** A signed request older or newer than this is refused (replay protection). */
export const SIGNATURE_WINDOW_MS = 5 * 60 * 1000;

/** What is signed: tenant, timestamp, method, path and the body's sha256, one per line. */
export function signingString(tenant: string, timestamp: string, method: string, path: string, bodySha256: string): string {
  return [tenant, timestamp, method.toUpperCase(), path, bodySha256].join('\n');
}

export interface HighWater {
  v: 1;
  tenant: string;
  records: { received: number; published: number; snapshot: string | null };
  live: { received: number };
}

export interface IngestReply {
  ok: boolean;
  /** The segment was already received: nothing changed. */
  duplicate?: boolean;
  /** The segment failed validation or the scan and went to quarantine. */
  quarantined?: string;
  problems?: string[];
  highWater: HighWater;
  /** Live lane only: how often the collector should flush, in seconds. */
  flushEvery?: number;
}

// ---- what FactoryLive hands the site ----------------------------------------------------------------

import type { LiveStateRecord, LogEventRecord } from './records.ts';

export interface LiveSessionInfo {
  firstSeq: number;
  lastSeq: number;
  lastAt: string | null;
  step: string | null;
  headless: boolean;
}

/** The live view model the FactoryLive Durable Object serves (RPC `view()`). Render-agnostic. */
export interface LiveView {
  v: 1;
  tenant: string;
  asOf: string | null;
  liveSeq: number;
  state: LiveStateRecord | null;
  sessions: Record<string, LiveSessionInfo>;
  logsPaused: boolean;
  /** Whether a viewer poll reached the object recently. */
  watched: boolean;
}

/** The RPC surface of FactoryLive that the site uses. */
export interface FactoryLiveRpc {
  view(opts?: { viewer?: boolean }): Promise<LiveView>;
  log(session: string, from: number, to: number): Promise<LogEventRecord[]>;
  logIndex(session: string, to: number): Promise<{ io: number[]; first: number | null }>;
}
