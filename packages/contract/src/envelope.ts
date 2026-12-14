/**
 * The raw change stream: one envelope per element state.
 *
 * A tenant's publisher emits states, not diffs. Each event carries the full current state of one
 * element under a stable key. When an element goes away the event is a tombstone. Full-state upserts
 * make every consumer idempotent and tolerant of order within a key.
 */

export const ENVELOPE_VERSION = 1 as const;

/** The two lanes of one stream. Records change per commit; live events change per second. */
export type Lane = 'records' | 'live';

export interface Envelope<T = unknown> {
  v: typeof ENVELOPE_VERSION;
  /** The tenant's stream name, e.g. "in-the-loop". */
  stream: string;
  /** Position in the stream, strictly increasing within a lane. */
  seq: number;
  /** The element type, in the tenant's own terms (e.g. "session", "change"). */
  type: string;
  /** Stable key of the element within its type. */
  key: string;
  /** When the publisher observed this state (ISO 8601, UTC). */
  at: string;
  /** Where the state came from in the tenant's world. */
  source: { sha: string | null };
  /** The full state. Absent on a tombstone. */
  data?: T;
  /** True when the element no longer exists. */
  deleted?: true;
}

export interface SegmentRef {
  /** Path relative to the stream root, e.g. "segments/records/session/000001-000734.ndjson". */
  path: string;
  lane: Lane;
  /** Element type held by this segment, or "*" for a mixed live segment. */
  type: string;
  from: number;
  to: number;
  count: number;
  bytes: number;
  sha256: string;
}

export interface ElementSummary {
  count: number;
  tombstones: number;
  /** sha256 over the canonical JSON of every state of this type, in key order. */
  sha256: string;
}

/**
 * The manifest beside the segments. It describes a snapshot or a run of change segments, and is what
 * the collector reads to know what to send.
 */
export interface StreamManifest {
  v: 1;
  stream: string;
  schema: { version: number; path: string };
  kind: 'snapshot' | 'changes';
  source: {
    /** The tenant commit the records lane was read at. */
    sha: string;
    /** When the publisher (or the ad hoc pull) ran. */
    at: string;
    /** What produced it, and the hash of its code. */
    producer: { name: string; sha256: string };
  };
  /** Per lane, the highest seq written. */
  highWater: Record<Lane, number>;
  /** Per element type, counts and content hashes. Live-lane elements are listed but excluded from the reproducibility hash. */
  elements: Record<string, ElementSummary & { lane: Lane }>;
  /** sha256 over the records lane only: equal pulls at equal SHAs give equal hashes. */
  recordsSha256: string;
  segments: SegmentRef[];
  /** Free-form notes on reconciliation and known gaps, for the people reading it. */
  notes: string[];
}

export function isTombstone(e: Envelope): boolean {
  return e.deleted === true;
}

const ENVELOPE_ALLOWED_KEYS = new Set(['v', 'stream', 'seq', 'type', 'key', 'at', 'source', 'data', 'deleted']);
const PROTOCOL_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const HEX40_RE = /^[0-9a-f]{40}$/;

/** Validate the envelope's own shape (not the element data). Returns a list of problems. */
export function envelopeProblems(e: unknown, opts: { strict?: boolean; allowNullSha?: boolean } = {}): string[] {
  const p: string[] = [];
  if (!e || typeof e !== 'object' || Array.isArray(e)) return ['not an object'];
  const x = e as Record<string, unknown>;
  if (opts.strict) {
    for (const k of Object.keys(x)) {
      if (!ENVELOPE_ALLOWED_KEYS.has(k)) p.push(`undeclared envelope field ${JSON.stringify(k)}`);
    }
  }
  if (x.v !== ENVELOPE_VERSION) p.push(`v must be ${ENVELOPE_VERSION}`);
  if (typeof x.stream !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(x.stream)) p.push('stream must be a lowercase slug');
  if (!Number.isSafeInteger(x.seq) || (x.seq as number) < 1) p.push('seq must be a positive integer');
  if (typeof x.type !== 'string' || !/^[a-z][a-z0-9-]{0,40}$/.test(x.type)) p.push('type must be a lowercase slug');
  if (typeof x.key !== 'string' || x.key.length === 0 || x.key.length > 512) p.push('key must be a non-empty string up to 512 characters');
  if (opts.strict) {
    if (typeof x.at !== 'string' || !PROTOCOL_TS_RE.test(x.at) || Number.isNaN(Date.parse(x.at)) || new Date(Date.parse(x.at)).toISOString() !== x.at) {
      p.push('at must be UTC ISO 8601 with milliseconds and Z');
    }
  } else if (typeof x.at !== 'string' || Number.isNaN(Date.parse(x.at))) {
    p.push('at must be an ISO timestamp');
  }
  if (!x.source || typeof x.source !== 'object' || Array.isArray(x.source)) {
    p.push('source must be an object');
  } else if (opts.strict) {
    const src = x.source as Record<string, unknown>;
    const srcKeys = Object.keys(src);
    if (srcKeys.length !== 1 || srcKeys[0] !== 'sha') {
      p.push('source must have exact key {sha}');
    } else if (src.sha === null) {
      if (opts.allowNullSha === false) p.push('source.sha must be 40 lowercase hex chars');
    } else if (typeof src.sha !== 'string' || !HEX40_RE.test(src.sha)) {
      p.push('source.sha must be 40 lowercase hex chars or null');
    }
  }
  if (x.deleted !== undefined && x.deleted !== true) p.push('deleted, when present, must be true');
  if (x.deleted === true && x.data !== undefined) p.push('a tombstone carries no data');
  if (x.deleted !== true && x.data === undefined) p.push('an upsert carries data');
  if (opts.strict && x.deleted !== true && (x.data === null || typeof x.data !== 'object' || Array.isArray(x.data))) {
    p.push('data must be a JSON object');
  }
  return p;
}

/** Segment file name: zero-padded stream positions, so a listing sorts in stream order. */
export function segmentName(from: number, to: number): string {
  return `${String(from).padStart(9, '0')}-${String(to).padStart(9, '0')}.ndjson`;
}

export function parseNdjson(text: string): unknown[] {
  const out: unknown[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    out.push(JSON.parse(line));
  }
  return out;
}

export function toNdjson(items: readonly unknown[]): string {
  return items.map((i) => JSON.stringify(i)).join('\n') + (items.length ? '\n' : '');
}

/**
 * Apply events to a state (type → key → data). Full-state upserts and tombstones make this idempotent:
 * applying the same events twice, or a later snapshot over earlier changes, gives the same state.
 * Within a key the highest seq wins, so events may arrive out of order across keys.
 */
export function applyEvents(state: Map<string, Map<string, unknown>>, events: Iterable<Envelope>, seqs?: Map<string, number>): number {
  const seen = seqs ?? new Map<string, number>();
  let applied = 0;
  for (const e of events) {
    const id = `${e.type}\u0000${e.key}`;
    const prev = seen.get(id);
    if (prev !== undefined && prev >= e.seq) continue;
    seen.set(id, e.seq);
    let byKey = state.get(e.type);
    if (!byKey) state.set(e.type, (byKey = new Map()));
    if (e.deleted) byKey.delete(e.key);
    else byKey.set(e.key, e.data);
    applied += 1;
  }
  return applied;
}
