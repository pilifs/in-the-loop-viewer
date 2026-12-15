/**
 * Shared wire protocol v2 (ITL viewer handoff 1): types, strict validators, key rules, and codecs
 * for ready-directory batches (itl-viewer-batch/1), destination receipts (itl-viewer-receipt/1),
 * private seeds (itl-viewer-seed/1), and internal v2 ingest transport.
 *
 * Pure TypeScript — zero DOM, Node, or Worker imports beyond WebCrypto.
 */
import type { Lane } from './envelope.ts';
import { canonicalJson, sha256Hex } from './identity.ts';

export const WIRE_STREAM = 'in-the-loop' as const;
export const WIRE_SCHEMA_V2 = 'in-the-loop@2' as const;
export const WIRE_ENVELOPE_VERSION = 1 as const;

export const SEED_FORMAT = 'itl-viewer-seed/1' as const;
export const BATCH_FORMAT = 'itl-viewer-batch/1' as const;
export const RECEIPT_FORMAT = 'itl-viewer-receipt/1' as const;

export const RECORD_TYPES = [
  'brief',
  'case',
  'change',
  'commit-day',
  'family',
  'issue',
  'job',
  'landing',
  'queue',
  'session',
  'site-copy',
  'trace-archive',
  'usage-day',
] as const;
export type WireRecordType = (typeof RECORD_TYPES)[number];
export const RECORD_TYPE_SET: ReadonlySet<string> = new Set(RECORD_TYPES);

export const LIVE_TYPES = ['live-state', 'log-event'] as const;
export type WireLiveType = (typeof LIVE_TYPES)[number];
export const LIVE_TYPE_SET: ReadonlySet<string> = new Set(LIVE_TYPES);

export const ALL_WIRE_TYPES = [...RECORD_TYPES, ...LIVE_TYPES] as const;
export type WireElementType = (typeof ALL_WIRE_TYPES)[number];
export const ALL_WIRE_TYPE_SET: ReadonlySet<string> = new Set(ALL_WIRE_TYPES);

export const COVERAGE_VALUES = ['complete', 'partial', 'unavailable'] as const;
export type CoverageValue = (typeof COVERAGE_VALUES)[number];
export const COVERAGE_VALUE_SET: ReadonlySet<string> = new Set(COVERAGE_VALUES);

export type CoverageMap = Record<WireRecordType, CoverageValue>;

export const MAX_SEGMENT_ROWS = 2000;
export const MAX_SEGMENT_BYTES = 524_288;

const HEX32_RE = /^[0-9a-f]{32}$/;
const HEX40_RE = /^[0-9a-f]{40}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PROTOCOL_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ISO_DT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const LOG_EVENT_KEY_RE = /^([0-9a-f]{32})#([1-9][0-9]*)$/;
const SEGMENT_PATH_RE = /^segments\/(records|live)\/([a-z][a-z0-9-]{0,40})\/(\d{9,})-(\d{9,})\.ndjson$/;
const SETTING_VALUE_RE = /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,79}$/;

const PUBLIC_SETTING_PREFIXES = new Set(['generate', 'setup', 'domain', 'review']);
const PUBLIC_SETTING_NAMES = new Set([
  'client',
  'model',
  'effort',
  'cycles',
  'proofMode',
  'kind',
  'setup',
  'setupClient',
  'setupEffort',
  'generate',
  'generateClient',
  'generateEffort',
  'review',
  'reviewClient',
  'reviewEffort',
  'reviewCycles',
]);

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// ---- Primitives & canonical encoding ----------------------------------------------------------------

export function isHex32(v: unknown): v is string {
  return typeof v === 'string' && HEX32_RE.test(v);
}

export function isHex40(v: unknown): v is string {
  return typeof v === 'string' && HEX40_RE.test(v);
}

export function isHex64(v: unknown): v is string {
  return typeof v === 'string' && HEX64_RE.test(v);
}

export function isSlug(v: unknown): v is string {
  return typeof v === 'string' && SLUG_RE.test(v);
}

export function isDateStr(v: unknown): v is string {
  if (typeof v !== 'string' || !DATE_RE.test(v)) return false;
  const [y, m, d] = v.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m! - 1 && dt.getUTCDate() === d;
}

export function isProtocolTimestamp(v: unknown): v is string {
  if (typeof v !== 'string' || !PROTOCOL_TS_RE.test(v)) return false;
  const ms = Date.parse(v);
  if (Number.isNaN(ms)) return false;
  return new Date(ms).toISOString() === v;
}

export function isIsoDateTime(v: unknown): v is string {
  if (typeof v !== 'string' || !ISO_DT_RE.test(v)) return false;
  return !Number.isNaN(Date.parse(v));
}

export function isPositiveSafeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
}

export function isNonNegSafeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

/** Deterministic compact JSON followed by a single LF, UTF-8 without BOM. */
export function canonicalBytes(value: unknown): Uint8Array {
  return encoder.encode(`${canonicalJson(value)}\n`);
}

/** Deterministic compact NDJSON: one LF after each object including the last. */
export function canonicalNdjsonBytes(items: readonly unknown[]): Uint8Array {
  if (!items.length) return new Uint8Array(0);
  return encoder.encode(items.map((item) => `${canonicalJson(item)}\n`).join(''));
}

export function hasUtf8Bom(raw: Uint8Array): boolean {
  return raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
}

export function decodeUtf8NoBom(raw: Uint8Array, label = 'file'): { ok: true; text: string } | { ok: false; error: string } {
  if (hasUtf8Bom(raw)) return { ok: false, error: `${label} must be UTF-8 without BOM` };
  try {
    return { ok: true, text: decoder.decode(raw) };
  } catch (err) {
    return { ok: false, error: `${label} is not valid UTF-8: ${(err as Error).message}` };
  }
}

/** UTF-8 byte-order comparator (matches Python str.encode('utf-8')). */
export function utf8ByteCompare(a: string, b: string): number {
  if (a === b) return 0;
  const ba = encoder.encode(a);
  const bb = encoder.encode(b);
  const len = Math.min(ba.length, bb.length);
  for (let i = 0; i < len; i++) {
    if (ba[i] !== bb[i]) return ba[i]! - bb[i]!;
  }
  return ba.length - bb.length;
}

export function utf8RowCompare(a: { type: string; key: string }, b: { type: string; key: string }): number {
  return utf8ByteCompare(a.type, b.type) || utf8ByteCompare(a.key, b.key);
}

/** Hash of a logical value independent of envelope seq/at/source. */
export async function logicalHash(value: unknown): Promise<string> {
  return sha256Hex(canonicalJson(value));
}

function exactKeys(obj: Record<string, unknown>, expected: readonly string[]): string[] {
  const actual = Object.keys(obj);
  const expSet = new Set(expected);
  const actSet = new Set(actual);
  const missing = expected.filter((k) => !actSet.has(k));
  const extra = actual.filter((k) => !expSet.has(k));
  const problems: string[] = [];
  if (missing.length) problems.push(`missing required keys: ${missing.join(', ')}`);
  if (extra.length) problems.push(`undeclared keys rejected: ${extra.join(', ')}`);
  return problems;
}

// ---- Segment paths ----------------------------------------------------------------------------------

export function segmentRelPath(lane: Lane, type: string, from: number, to: number): string {
  return `segments/${lane}/${type}/${String(from).padStart(9, '0')}-${String(to).padStart(9, '0')}.ndjson`;
}

export interface ParsedSegmentPath {
  lane: Lane;
  type: string;
  from: number;
  to: number;
}

export function parseSegmentRelPath(rel: unknown): { ok: true; value: ParsedSegmentPath } | { ok: false; error: string } {
  if (typeof rel !== 'string' || !rel || rel.startsWith('/') || rel.includes('\\') || rel.includes('..')) {
    return { ok: false, error: `invalid segment relative path ${JSON.stringify(rel)}` };
  }
  const parts = rel.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) {
    return { ok: false, error: `path traversal rejected in ${JSON.stringify(rel)}` };
  }
  const m = SEGMENT_PATH_RE.exec(rel);
  if (!m) {
    return { ok: false, error: `segment path must match segments/<lane>/<type>/<from>-<to>.ndjson (9+ digits), got ${JSON.stringify(rel)}` };
  }
  const lane = m[1] as Lane;
  const type = m[2]!;
  const from = Number(m[3]!);
  const to = Number(m[4]!);
  if (!ALL_WIRE_TYPE_SET.has(type)) {
    return { ok: false, error: `unknown element type in segment path: ${type}` };
  }
  const expectedLane: Lane = RECORD_TYPE_SET.has(type) ? 'records' : 'live';
  if (lane !== expectedLane) {
    return { ok: false, error: `segment path type ${type} belongs to lane ${expectedLane}, not ${lane}` };
  }
  if (!isPositiveSafeInt(from) || !isPositiveSafeInt(to) || from > to) {
    return { ok: false, error: `invalid segment path range ${from}..${to}` };
  }
  return { ok: true, value: { lane, type, from, to } };
}

// ---- Record and live key validation -----------------------------------------------------------------

export function isPublicSetting(key: string, value: unknown): boolean {
  if (key === 'earlySetup') return value === 'yes' || value === 'no';
  const parts = key.split('.');
  if (parts.length > 2) return false;
  if (parts.length === 2 && !PUBLIC_SETTING_PREFIXES.has(parts[0]!)) return false;
  if (!PUBLIC_SETTING_NAMES.has(parts[parts.length - 1]!)) return false;
  if (typeof value !== 'string' && typeof value !== 'number') return false;
  return SETTING_VALUE_RE.test(String(value));
}

export function deriveRecordKey(rowType: string, data: Record<string, unknown>, attempt?: string): { ok: true; key: string } | { ok: false; error: string } {
  const reqStr = (field: string): string | null => {
    const v = data[field];
    return typeof v === 'string' && v.length > 0 ? v : null;
  };
  let key: string | null = null;
  if (rowType === 'session' || rowType === 'change' || rowType === 'issue' || rowType === 'job') {
    key = reqStr('id');
    if (!key) return { ok: false, error: `${rowType}.id must be a non-empty string` };
  } else if (rowType === 'brief' || rowType === 'family' || rowType === 'case') {
    key = reqStr('name');
    if (!key) return { ok: false, error: `${rowType}.name must be a non-empty string` };
  } else if (rowType === 'commit-day') {
    key = reqStr('date');
    if (!key || !isDateStr(key)) return { ok: false, error: `commit-day.date must match YYYY-MM-DD` };
  } else if (rowType === 'usage-day') {
    const date = reqStr('date');
    const model = reqStr('model');
    const effort = reqStr('effort');
    if (!date || !model || !effort) return { ok: false, error: 'usage-day requires date, model, effort' };
    if (!isDateStr(date)) return { ok: false, error: 'usage-day.date must match YYYY-MM-DD' };
    if (date.includes('|') || model.includes('|') || effort.includes('|')) {
      return { ok: false, error: 'usage-day key parts cannot contain delimiter "|"' };
    }
    key = `${date}|${model}|${effort}`;
  } else if (rowType === 'landing') {
    const run = reqStr('run');
    const att = attempt ?? (typeof data.attempt === 'string' && data.attempt ? data.attempt : null);
    if (!run || !att) return { ok: false, error: 'landing key requires non-empty run and attempt' };
    if (run.includes('#') || att.includes('#')) {
      return { ok: false, error: 'landing key parts cannot contain delimiter "#"' };
    }
    key = `${run}#${att}`;
  } else if (rowType === 'site-copy') {
    const page = reqStr('page');
    const slot = reqStr('slot');
    if (!page || !slot) return { ok: false, error: 'site-copy requires page and slot' };
    if (page.includes('.')) return { ok: false, error: 'site-copy.page cannot contain delimiter "."' };
    key = `${page}.${slot}`;
  } else if (rowType === 'trace-archive') {
    key = 'archive';
  } else if (rowType === 'queue') {
    key = 'queue';
  } else {
    return { ok: false, error: `unknown record type ${JSON.stringify(rowType)}` };
  }
  if (key.length > 512) return { ok: false, error: `key for ${rowType} exceeds 512 chars` };
  return { ok: true, key };
}

export function validateRecordKey(rowType: string, key: unknown, data?: Record<string, unknown> | null): string[] {
  const problems: string[] = [];
  if (typeof key !== 'string' || key.length === 0 || key.length > 512) {
    return [`invalid key length for ${rowType}`];
  }
  if (!RECORD_TYPE_SET.has(rowType)) return [`unknown record type ${JSON.stringify(rowType)}`];

  if (rowType === 'trace-archive') {
    if (key !== 'archive') problems.push(`trace-archive key must be "archive", got ${JSON.stringify(key)}`);
  } else if (rowType === 'queue') {
    if (key !== 'queue') problems.push(`queue key must be "queue", got ${JSON.stringify(key)}`);
  } else if (rowType === 'commit-day') {
    if (!isDateStr(key)) problems.push(`commit-day key must be YYYY-MM-DD, got ${JSON.stringify(key)}`);
  } else if (rowType === 'usage-day') {
    const parts = key.split('|');
    if (parts.length !== 3 || parts.some((p) => !p) || !isDateStr(parts[0])) {
      problems.push(`usage-day key must be YYYY-MM-DD|model|effort without extra "|", got ${JSON.stringify(key)}`);
    }
  } else if (rowType === 'landing') {
    const parts = key.split('#');
    if (parts.length !== 2 || parts.some((p) => !p)) {
      problems.push(`landing key must be run#attempt without extra "#", got ${JSON.stringify(key)}`);
    }
  } else if (rowType === 'site-copy') {
    const dot = key.indexOf('.');
    if (dot <= 0 || dot === key.length - 1) {
      problems.push(`site-copy key must be page.slot, got ${JSON.stringify(key)}`);
    }
  }

  if (problems.length || !data) return problems;

  // Enforce the producer's allowlist on new lifecycle-bearing rows. Older
  // snapshots remain readable and the compiler filters all settings again.
  if (rowType === 'case' && data.lifecycle && data.settings && typeof data.settings === 'object') {
    if (Object.entries(data.settings).some(([key, value]) => !isPublicSetting(key, value))) {
      problems.push('case lifecycle contains a nonpublic setting');
    }
  }

  if (rowType === 'landing') {
    const [runPart, attPart] = key.split('#');
    if (data.run !== runPart) {
      problems.push(`landing key run ${JSON.stringify(runPart)} disagrees with data.run ${JSON.stringify(data.run)}`);
    }
    if (data.attempt !== undefined && data.attempt !== attPart) {
      problems.push(`landing key attempt ${JSON.stringify(attPart)} disagrees with data.attempt ${JSON.stringify(data.attempt)}`);
    }
    return problems;
  }

  const derived = deriveRecordKey(rowType, data);
  if (!derived.ok) {
    problems.push(derived.error);
  } else if (derived.key !== key) {
    problems.push(`${rowType} key ${JSON.stringify(key)} disagrees with derived key ${JSON.stringify(derived.key)}`);
  }
  return problems;
}

export function validateLiveKey(rowType: string, key: unknown, data?: Record<string, unknown> | null): string[] {
  if (typeof key !== 'string' || key.length === 0 || key.length > 512) {
    return [`invalid key length for ${rowType}`];
  }
  if (rowType === 'live-state') {
    return key === 'live' ? [] : [`live-state key must be "live", got ${JSON.stringify(key)}`];
  }
  if (rowType === 'log-event') {
    const m = LOG_EVENT_KEY_RE.exec(key);
    if (!m) {
      return [`log-event key must be <32hex>#<unpadded-pos-int>, got ${JSON.stringify(key)}`];
    }
    if (data) {
      const expected = `${String(data.streamId ?? '')}#${String(data.seq ?? '')}`;
      if (key !== expected) {
        return [`log-event key ${JSON.stringify(key)} disagrees with data (${JSON.stringify(expected)})`];
      }
    }
    return [];
  }
  return [`unknown live type ${JSON.stringify(rowType)}`];
}

// ---- Batch manifest (A -> B) ------------------------------------------------------------------------

export interface BatchSource {
  sha: string | null;
  at: string;
}

export interface BatchSegmentRef {
  path: string;
  from: number;
  to: number;
  count: number;
  bytes: number;
  sha256: string;
}

export interface BatchManifest {
  format: typeof BATCH_FORMAT;
  stream: string;
  schema: string;
  epoch: string;
  lane: Lane;
  kind: 'snapshot' | 'changes' | 'live';
  source: BatchSource;
  coverage: CoverageMap | null;
  previous: string | null;
  from: number;
  to: number;
  segments: BatchSegmentRef[];
}

const MANIFEST_KEYS = [
  'format',
  'stream',
  'schema',
  'epoch',
  'lane',
  'kind',
  'source',
  'coverage',
  'previous',
  'from',
  'to',
  'segments',
] as const;

const SEGMENT_REF_KEYS = ['path', 'from', 'to', 'count', 'bytes', 'sha256'] as const;

export interface ManifestCheckOptions {
  expectedStream?: string;
  expectedSchema?: string;
  expectedEpoch?: string;
  expectedLane?: Lane;
}

export function validateSource(value: unknown, allowNullSha: boolean): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ['source must be an object'];
  const obj = value as Record<string, unknown>;
  const problems = exactKeys(obj, ['sha', 'at']).map((p) => `source: ${p}`);
  if (problems.length) return problems;
  if (obj.sha === null) {
    if (!allowNullSha) problems.push('source.sha must be 40 lowercase hex chars (null not allowed on records)');
  } else if (!isHex40(obj.sha)) {
    problems.push(`source.sha must be 40 lowercase hex chars, got ${JSON.stringify(obj.sha)}`);
  }
  if (!isProtocolTimestamp(obj.at)) {
    problems.push(`source.at must be UTC ISO 8601 with milliseconds and Z, got ${JSON.stringify(obj.at)}`);
  }
  return problems;
}

export function validateCoverage(value: unknown): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ['coverage must be an object'];
  const obj = value as Record<string, unknown>;
  const problems = exactKeys(obj, RECORD_TYPES).map((p) => `coverage: ${p}`);
  if (problems.length) return problems;
  for (const type of RECORD_TYPES) {
    if (!COVERAGE_VALUE_SET.has(String(obj[type]))) {
      problems.push(`coverage[${type}] must be complete|partial|unavailable, got ${JSON.stringify(obj[type])}`);
    }
  }
  return problems;
}

export function validateBatchManifest(
  raw: unknown,
  opts: ManifestCheckOptions = {},
): { ok: true; manifest: BatchManifest } | { ok: false; problems: string[] } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, problems: ['manifest must be a JSON object'] };
  }
  const m = raw as Record<string, unknown>;
  const problems = exactKeys(m, MANIFEST_KEYS);
  if (problems.length) return { ok: false, problems };

  if (m.format !== BATCH_FORMAT) problems.push(`manifest.format must be ${JSON.stringify(BATCH_FORMAT)}`);
  if (!isSlug(m.stream)) problems.push(`manifest.stream must be a lowercase slug`);
  if (opts.expectedStream && m.stream !== opts.expectedStream) {
    problems.push(`manifest.stream ${JSON.stringify(m.stream)} != expected ${JSON.stringify(opts.expectedStream)}`);
  }
  if (typeof m.schema !== 'string' || !m.schema) problems.push('manifest.schema must be a non-empty string');
  if (opts.expectedSchema && m.schema !== opts.expectedSchema) {
    problems.push(`manifest.schema ${JSON.stringify(m.schema)} != expected ${JSON.stringify(opts.expectedSchema)}`);
  }
  if (!isHex32(m.epoch)) problems.push('manifest.epoch must be 32 lowercase hex chars');
  if (opts.expectedEpoch && m.epoch !== opts.expectedEpoch) {
    problems.push(`manifest.epoch ${JSON.stringify(m.epoch)} != expected ${JSON.stringify(opts.expectedEpoch)}`);
  }
  if (m.lane !== 'records' && m.lane !== 'live') {
    problems.push(`manifest.lane must be "records" or "live", got ${JSON.stringify(m.lane)}`);
  }
  if (opts.expectedLane && m.lane !== opts.expectedLane) {
    problems.push(`manifest.lane ${JSON.stringify(m.lane)} != expected ${JSON.stringify(opts.expectedLane)}`);
  }

  if (m.lane === 'records') {
    if (m.kind !== 'snapshot' && m.kind !== 'changes') {
      problems.push(`records manifest.kind must be "snapshot" or "changes", got ${JSON.stringify(m.kind)}`);
    }
    if (m.kind === 'snapshot' && m.previous !== null) {
      problems.push('snapshot manifest must have previous=null');
    }
    if (m.kind === 'changes' && !isHex64(m.previous)) {
      problems.push('changes manifest.previous must be a 64-hex batchId');
    }
    problems.push(...validateSource(m.source, false));
    problems.push(...validateCoverage(m.coverage));
  } else if (m.lane === 'live') {
    if (m.kind !== 'live') problems.push(`live manifest.kind must be "live", got ${JSON.stringify(m.kind)}`);
    if (m.previous !== null) problems.push('live manifest must have previous=null');
    if (m.coverage !== null) problems.push('live manifest must have coverage=null');
    problems.push(...validateSource(m.source, true));
  }

  const from = m.from;
  const to = m.to;
  if (!isPositiveSafeInt(from) || !isPositiveSafeInt(to) || from > to) {
    problems.push(`invalid manifest range ${String(from)}..${String(to)}`);
  } else if (m.lane === 'records' && m.kind === 'snapshot' && from !== 1) {
    problems.push(`snapshot manifest must start at from=1, got ${from}`);
  }

  if (!Array.isArray(m.segments) || m.segments.length === 0) {
    problems.push('manifest.segments must be a non-empty array');
  } else if (isPositiveSafeInt(from) && isPositiveSafeInt(to)) {
    let cursor = from;
    for (let i = 0; i < m.segments.length; i++) {
      const seg = m.segments[i];
      if (!seg || typeof seg !== 'object' || Array.isArray(seg)) {
        problems.push(`segments[${i}] must be an object`);
        continue;
      }
      const s = seg as Record<string, unknown>;
      const kErrs = exactKeys(s, SEGMENT_REF_KEYS);
      if (kErrs.length) {
        problems.push(...kErrs.map((e) => `segments[${i}]: ${e}`));
        continue;
      }
      const parsedPath = parseSegmentRelPath(s.path);
      if (!parsedPath.ok) {
        problems.push(`segments[${i}]: ${parsedPath.error}`);
      } else {
        if (m.lane === 'records' || m.lane === 'live') {
          if (parsedPath.value.lane !== m.lane) {
            problems.push(`segments[${i}] lane ${parsedPath.value.lane} != manifest.lane ${m.lane}`);
          }
        }
        if (parsedPath.value.from !== s.from || parsedPath.value.to !== s.to) {
          problems.push(`segments[${i}] path range ${parsedPath.value.from}-${parsedPath.value.to} != ${String(s.from)}-${String(s.to)}`);
        }
      }
      if (!isPositiveSafeInt(s.from) || !isPositiveSafeInt(s.to) || s.from > s.to) {
        problems.push(`segments[${i}] invalid range ${String(s.from)}..${String(s.to)}`);
        continue;
      }
      if (s.from !== cursor) {
        problems.push(`segments[${i}] gap or overlap: expected from=${cursor}, got ${s.from}`);
      }
      if (!isPositiveSafeInt(s.count) || s.count !== s.to - s.from + 1 || s.count > MAX_SEGMENT_ROWS) {
        problems.push(`segments[${i}] invalid count ${String(s.count)}`);
      }
      if (!isPositiveSafeInt(s.bytes) || s.bytes > MAX_SEGMENT_BYTES) {
        problems.push(`segments[${i}] invalid bytes ${String(s.bytes)}`);
      }
      if (!isHex64(s.sha256)) {
        problems.push(`segments[${i}].sha256 must be 64 lowercase hex chars`);
      }
      cursor = s.to + 1;
    }
    if (cursor - 1 !== to) {
      problems.push(`segments end at ${cursor - 1}, expected manifest.to=${to}`);
    }
  }

  if (problems.length) return { ok: false, problems };
  return { ok: true, manifest: m as unknown as BatchManifest };
}

export async function verifyManifestBytes(
  rawBytes: Uint8Array,
  expectedBatchId: string,
  opts: ManifestCheckOptions = {},
): Promise<{ ok: true; manifest: BatchManifest; batchId: string } | { ok: false; problems: string[] }> {
  if (!isHex64(expectedBatchId)) {
    return { ok: false, problems: [`invalid batchId ${JSON.stringify(expectedBatchId)}`] };
  }
  const actualId = await sha256Hex(rawBytes);
  if (actualId !== expectedBatchId) {
    return { ok: false, problems: [`manifest sha256 ${actualId} != batchId ${expectedBatchId}`] };
  }
  const decoded = decodeUtf8NoBom(rawBytes, 'manifest.json');
  if (!decoded.ok) return { ok: false, problems: [decoded.error] };
  if (!decoded.text.endsWith('\n')) {
    return { ok: false, problems: ['manifest.json must end with a single LF'] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded.text);
  } catch (err) {
    return { ok: false, problems: [`manifest.json is not valid JSON: ${(err as Error).message}`] };
  }
  const res = validateBatchManifest(parsed, opts);
  if (!res.ok) return res;
  return { ok: true, manifest: res.manifest, batchId: actualId };
}

// ---- Destination receipts (B -> A) ------------------------------------------------------------------

export interface BatchReceipt {
  format: typeof RECEIPT_FORMAT;
  stream: string;
  epoch: string;
  destination: string;
  lane: Lane;
  batchId: string;
  through: number;
  status: 'complete' | 'accepted';
  acceptedAt: string;
}

const RECEIPT_KEYS = [
  'format',
  'stream',
  'epoch',
  'destination',
  'lane',
  'batchId',
  'through',
  'status',
  'acceptedAt',
] as const;

export interface ReceiptCheckOptions {
  expectedStream?: string;
  expectedEpoch?: string;
  expectedDestination?: string;
  expectedLane?: Lane;
  expectedBatchId?: string;
  expectedThrough?: number;
}

export function validateBatchReceipt(
  raw: unknown,
  opts: ReceiptCheckOptions = {},
): { ok: true; receipt: BatchReceipt } | { ok: false; problems: string[] } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, problems: ['receipt must be a JSON object'] };
  }
  const r = raw as Record<string, unknown>;
  const problems = exactKeys(r, RECEIPT_KEYS);
  if (problems.length) return { ok: false, problems };

  if (r.format !== RECEIPT_FORMAT) problems.push(`receipt.format must be ${JSON.stringify(RECEIPT_FORMAT)}`);
  if (!isSlug(r.stream)) problems.push('receipt.stream must be a lowercase slug');
  if (opts.expectedStream && r.stream !== opts.expectedStream) {
    problems.push(`receipt.stream ${JSON.stringify(r.stream)} != ${JSON.stringify(opts.expectedStream)}`);
  }
  if (!isHex32(r.epoch)) problems.push('receipt.epoch must be 32 lowercase hex chars');
  if (opts.expectedEpoch && r.epoch !== opts.expectedEpoch) {
    problems.push(`receipt.epoch ${JSON.stringify(r.epoch)} != ${JSON.stringify(opts.expectedEpoch)}`);
  }
  if (!isSlug(r.destination)) problems.push('receipt.destination must be a lowercase slug');
  if (opts.expectedDestination && r.destination !== opts.expectedDestination) {
    problems.push(`receipt.destination ${JSON.stringify(r.destination)} != ${JSON.stringify(opts.expectedDestination)}`);
  }
  if (r.lane !== 'records' && r.lane !== 'live') {
    problems.push(`receipt.lane must be "records" or "live"`);
  }
  if (opts.expectedLane && r.lane !== opts.expectedLane) {
    problems.push(`receipt.lane ${JSON.stringify(r.lane)} != ${JSON.stringify(opts.expectedLane)}`);
  }
  if (!isHex64(r.batchId)) problems.push('receipt.batchId must be 64 lowercase hex chars');
  if (opts.expectedBatchId && r.batchId !== opts.expectedBatchId) {
    problems.push(`receipt.batchId ${JSON.stringify(r.batchId)} != ${JSON.stringify(opts.expectedBatchId)}`);
  }
  if (!isPositiveSafeInt(r.through)) problems.push('receipt.through must be a positive safe integer');
  if (opts.expectedThrough !== undefined && r.through !== opts.expectedThrough) {
    problems.push(`receipt.through ${String(r.through)} != ${opts.expectedThrough}`);
  }
  const expectedStatus = r.lane === 'records' ? 'complete' : r.lane === 'live' ? 'accepted' : null;
  if (expectedStatus && r.status !== expectedStatus) {
    problems.push(`receipt.status must be ${JSON.stringify(expectedStatus)} for ${String(r.lane)}, got ${JSON.stringify(r.status)}`);
  }
  if (!isProtocolTimestamp(r.acceptedAt)) {
    problems.push(`receipt.acceptedAt must be UTC ISO 8601 with milliseconds and Z`);
  }
  if (problems.length) return { ok: false, problems };
  return { ok: true, receipt: r as unknown as BatchReceipt };
}

// ---- Private seed descriptor (C -> A, for contract tests & validation) ------------------------------

export interface SeedResume {
  repository: string;
  baseline: string;
  journal: string;
  eventSeq: number;
  eventId: string;
}

export interface SeedDescriptor {
  format: typeof SEED_FORMAT;
  stream: string;
  schema: string;
  epoch: string;
  source: BatchSource;
  coverage: CoverageMap;
  rows: number;
  rowsSha256: string;
  resume: SeedResume | null;
}

const SEED_KEYS = ['format', 'stream', 'schema', 'epoch', 'source', 'coverage', 'rows', 'rowsSha256', 'resume'] as const;
const RESUME_KEYS = ['repository', 'baseline', 'journal', 'eventSeq', 'eventId'] as const;

export function validateSeedDescriptor(raw: unknown): { ok: true; seed: SeedDescriptor } | { ok: false; problems: string[] } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, problems: ['seed.json must be a JSON object'] };
  }
  const s = raw as Record<string, unknown>;
  const problems = exactKeys(s, SEED_KEYS);
  if (problems.length) return { ok: false, problems };
  if (s.format !== SEED_FORMAT) problems.push(`seed.format must be ${JSON.stringify(SEED_FORMAT)}`);
  if (!isSlug(s.stream)) problems.push('seed.stream must be a lowercase slug');
  if (typeof s.schema !== 'string' || !s.schema) problems.push('seed.schema must be a non-empty string');
  if (!isHex32(s.epoch)) problems.push('seed.epoch must be 32 lowercase hex chars');
  problems.push(...validateSource(s.source, false));
  problems.push(...validateCoverage(s.coverage));
  if (!isPositiveSafeInt(s.rows)) problems.push('seed.rows must be a positive safe integer');
  if (!isHex64(s.rowsSha256)) problems.push('seed.rowsSha256 must be 64 lowercase hex chars');
  if (s.resume !== null) {
    if (!s.resume || typeof s.resume !== 'object' || Array.isArray(s.resume)) {
      problems.push('seed.resume must be null or an object');
    } else {
      const r = s.resume as Record<string, unknown>;
      problems.push(...exactKeys(r, RESUME_KEYS).map((p) => `seed.resume: ${p}`));
      for (const k of ['repository', 'baseline', 'journal', 'eventId'] as const) {
        if (typeof r[k] !== 'string' || !r[k]) problems.push(`seed.resume.${k} must be a non-empty string`);
      }
      if (!isNonNegSafeInt(r.eventSeq)) problems.push('seed.resume.eventSeq must be a non-negative safe integer');
    }
  }
  if (problems.length) return { ok: false, problems };
  return { ok: true, seed: s as unknown as SeedDescriptor };
}

// ---- V2 internal ingest API responses (lane-isolated, no cross-DO reads) ----------------------------

export interface AcceptedRange {
  from: number;
  to: number;
  batchId: string;
  transportSha256: string;
}

export interface V2RecordsHighWater {
  v: 2;
  tenant: string;
  destination: string;
  epoch: string;
  lane: 'records';
  schema: string;
  received: number;
  complete: number;
  published: number;
  generation: number;
  snapshot: string | null;
  lastBatchId: string | null;
  acceptedRanges: AcceptedRange[];
  receipt?: BatchReceipt | null;
}

export interface V2LiveHighWater {
  v: 2;
  tenant: string;
  destination: string;
  epoch: string;
  lane: 'live';
  schema: string;
  received: number;
  complete: number;
  liveSeq: number;
  lastBatchId: string | null;
  acceptedRanges: AcceptedRange[];
  flushEvery: number;
  receipt?: BatchReceipt | null;
}

export type V2HighWater = V2RecordsHighWater | V2LiveHighWater;

export interface V2SegmentReply {
  ok: boolean;
  duplicate?: boolean;
  conflict?: boolean;
  diagnosticId?: string;
  problems?: string[];
  transportSha256?: string;
  storedSha256?: string;
  highWater: V2HighWater;
}

export interface V2CommitReply {
  ok: boolean;
  duplicate?: boolean;
  conflict?: boolean;
  diagnosticId?: string;
  problems?: string[];
  receipt?: BatchReceipt;
  highWater: V2HighWater;
}
