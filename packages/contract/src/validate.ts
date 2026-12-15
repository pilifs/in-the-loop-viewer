/**
 * Validation of stream segments against a stream schema. Uses @cfworker/json-schema, which needs no
 * eval and so runs inside Workers as well as Node.
 *
 * Strict schemas (v2+) enforce:
 *  - exact envelope fields, protocol timestamps, 40-hex source.sha (non-null on records),
 *    records-only tombstones, and element key/delimiter integrity;
 *  - contiguous sequences with no internal gaps, single element type per segment, row/byte limits,
 *    UTF-8 without BOM, trailing LF, and UTF-8 byte ordering on records;
 *  - rejection of undeclared object fields, validation of permitted maps, secret scanning on both
 *    lanes, post-strip re-validation, and separate transport vs stored digests.
 */
import { Validator } from '@cfworker/json-schema';
import { envelopeProblems, parseNdjson, type Envelope, type Lane } from './envelope.ts';
import type { StreamSchema } from './streams.ts';
import { hasDevOnly, stripDevOnly } from './devonly.ts';
import { canonicalJson, sha256Hex } from './identity.ts';
import { scanValue } from './scan.ts';
import {
  decodeUtf8NoBom,
  MAX_SEGMENT_BYTES,
  MAX_SEGMENT_ROWS,
  utf8RowCompare,
  validateLiveKey,
  validateRecordKey,
} from './wire.ts';

const encoder = new TextEncoder();

export interface SegmentReport {
  ok: boolean;
  events: number;
  lane: Lane | null;
  type: string | null;
  firstSeq: number | null;
  lastSeq: number | null;
  bytes: number;
  /** At most 20 problems, each with the event's line number when applicable. */
  problems: string[];
  /** Distinct secret kinds detected when secret scanning is enabled. */
  secretKinds: string[];
}

export interface CheckEventOptions {
  expectedLane?: Lane;
  expectedSourceSha?: string | null;
  /** When true, forbid any x-dev-only field from being present. */
  forbidDevOnly?: boolean;
  /** Override schema.strict for envelope/key rules. */
  strict?: boolean;
}

export interface CheckSegmentOptions {
  expectedLane?: Lane;
  expectedType?: string;
  expectedFrom?: number;
  expectedTo?: number;
  expectedCount?: number;
  expectedBytes?: number;
  expectedSha256?: string;
  expectedSourceSha?: string | null;
  /** Reject internal sequence gaps (defaults to true for strict schemas). */
  requireContiguous?: boolean;
  /** Require one element type per segment (defaults to true for strict schemas). */
  singleType?: boolean;
  /** Enforce UTF-8 byte order and key uniqueness on records lane (defaults to true for strict schemas). */
  checkRecordsOrder?: boolean;
  /** Scan payloads for secrets on both lanes (defaults to true for strict schemas). */
  scanSecrets?: boolean;
  /** Reject x-dev-only fields. */
  forbidDevOnly?: boolean;
  /** Override max rows / bytes (defaults to MAX_SEGMENT_ROWS / MAX_SEGMENT_BYTES for strict schemas). */
  maxRows?: number;
  maxBytes?: number;
}

export interface PreparedStoredSegment {
  ok: boolean;
  report: SegmentReport;
  transportSha256: string;
  storedSha256: string;
  storedNdjson: string;
  storedBytes: number;
  problems: string[];
}

// Called after schema validation. Idle is an empty roster with no summary.
export function isPooledState(env: Envelope): boolean {
  if (env.type !== 'live-state' || env.source.sha !== null || env.key !== 'live') return false;
  const data = env.data as { activity?: { asOf: string }; asOf: string };
  const asOf = data.activity?.asOf ?? data.asOf;
  if (!/T\d{2}:\d{2}:00Z$/.test(asOf) || env.at !== asOf.replace(/Z$/, '.000Z')) return false;
  const neutral = {
    asOf, ...(data.activity && { activity: data.activity }), hold: null, turn: { family: null, since: null },
    running: [], queued: 0, queuedFamilies: 0, lastLanding: { at: null, run: null, n: 0 }, recentJobs: [],
  };
  return canonicalJson(data) === canonicalJson(neutral);
}

export class StreamValidator {
  readonly schema: StreamSchema;
  private readonly validators = new Map<string, Validator>();

  constructor(schema: StreamSchema) {
    this.schema = schema;
    for (const [type, el] of Object.entries(schema.elements)) {
      this.validators.set(type, new Validator(el.schema as any, '2020-12', false));
    }
  }

  laneOf(type: string): Lane | null {
    return this.schema.elements[type]?.lane ?? null;
  }

  /** Problems with one event, or an empty list. */
  check(e: unknown, opts: CheckEventOptions = {}): string[] {
    const strict = opts.strict ?? this.schema.strict;
    const rawType = e && typeof e === 'object' ? (e as Record<string, unknown>).type : undefined;
    const rowLane = typeof rawType === 'string' ? this.laneOf(rawType) : null;
    const p = envelopeProblems(e, {
      strict,
      allowNullSha: rowLane === 'records' ? false : true,
    });
    if (p.length) return p;

    const env = e as Envelope;
    if (env.stream !== this.schema.stream) return [`stream ${env.stream} is not ${this.schema.stream}`];
    const v = this.validators.get(env.type);
    if (!v || !rowLane) return [`unknown element type ${env.type}`];
    if (opts.expectedLane && rowLane !== opts.expectedLane) {
      return [`type ${env.type} belongs to lane ${rowLane}, not ${opts.expectedLane}`];
    }
    if (env.deleted && rowLane !== 'records') {
      return [`only records lane envelopes may carry deleted:true`];
    }
    if (opts.expectedSourceSha !== undefined && env.source.sha !== opts.expectedSourceSha) {
      return [`envelope source.sha ${JSON.stringify(env.source.sha)} != expected ${JSON.stringify(opts.expectedSourceSha)}`];
    }

    const problems: string[] = [];
    if (strict) {
      const dataObj = env.deleted ? null : (env.data as Record<string, unknown>);
      const keyErrs = rowLane === 'records' ? validateRecordKey(env.type, env.key, dataObj) : validateLiveKey(env.type, env.key, dataObj);
      if (keyErrs.length) return keyErrs;
    }

    if (env.deleted) return [];

    const r = v.validate(env.data);
    if (!r.valid) {
      problems.push(...r.errors.slice(0, 5).map((x) => `${env.type} ${x.instanceLocation}: ${x.error}`));
      return problems;
    }

    // A summary replaces the whole roster. A closed activity object on its own
    // leaves every identifying field of the surrounding v2 record available.
    if (this.schema.strict && env.type === 'live-state' &&
        'activity' in (env.data as object) && !isPooledState(env)) {
      return ['pooled activity must replace all roster data and use a neutral source and minute timestamp'];
    }
    if (this.schema.strict && ['case', 'change', 'issue'].includes(env.type)) {
      const { publication } = env.data as { publication?: { occurredAt: string; publishedAt: string } };
      if (publication && !(Date.parse(publication.occurredAt) <= Date.parse(publication.publishedAt))) {
        return ['publication cannot precede the original event'];
      }
    }

    if (opts.forbidDevOnly) {
      const elSchema = this.schema.elements[env.type]!.schema;
      const devErrs = findPresentDevOnly(env.data, elSchema, env.type);
      if (devErrs.length) problems.push(...devErrs.slice(0, 5));
    }
    return problems;
  }

  /** Validate a whole NDJSON segment string. */
  checkSegment(ndjson: string, opts: CheckSegmentOptions = {}): SegmentReport {
    const rawBytes = encoder.encode(ndjson);
    return this.checkDecodedSegment(ndjson, rawBytes.length, opts);
  }

  /** Validate exact segment bytes, including UTF-8 without BOM, byte length, and optional SHA-256 digest. */
  async checkSegmentBytes(rawBytes: Uint8Array, opts: CheckSegmentOptions = {}): Promise<SegmentReport & { transportSha256: string }> {
    const transportSha256 = await sha256Hex(rawBytes);
    const strict = this.schema.strict;
    const preProblems: string[] = [];

    if (opts.expectedBytes !== undefined && rawBytes.length !== opts.expectedBytes) {
      preProblems.push(`segment byte length ${rawBytes.length} != expected ${opts.expectedBytes}`);
    }
    const maxBytes = opts.maxBytes ?? (strict ? MAX_SEGMENT_BYTES : undefined);
    if (maxBytes !== undefined && rawBytes.length > maxBytes) {
      preProblems.push(`segment byte length ${rawBytes.length} exceeds limit ${maxBytes}`);
    }
    if (opts.expectedSha256 && transportSha256 !== opts.expectedSha256) {
      preProblems.push(`segment sha256 ${transportSha256} != expected ${opts.expectedSha256}`);
    }
    const decoded = decodeUtf8NoBom(rawBytes, 'segment');
    if (!decoded.ok) {
      return {
        ok: false,
        events: 0,
        lane: null,
        type: null,
        firstSeq: null,
        lastSeq: null,
        bytes: rawBytes.length,
        problems: [...preProblems, decoded.error].slice(0, 20),
        secretKinds: [],
        transportSha256,
      };
    }

    const report = this.checkDecodedSegment(decoded.text, rawBytes.length, {
      ...opts,
      maxBytes: undefined, // already checked above
    });
    if (preProblems.length) {
      return {
        ...report,
        ok: false,
        problems: [...preProblems, ...report.problems].slice(0, 20),
        transportSha256,
      };
    }
    return { ...report, transportSha256 };
  }

  private checkDecodedSegment(ndjson: string, byteLength: number, opts: CheckSegmentOptions): SegmentReport {
    const strict = this.schema.strict;
    const requireContiguous = opts.requireContiguous ?? strict;
    const singleType = opts.singleType ?? strict;
    const checkRecordsOrder = opts.checkRecordsOrder ?? strict;
    const scan = opts.scanSecrets ?? strict;
    const maxRows = opts.maxRows ?? (strict ? MAX_SEGMENT_ROWS : undefined);
    const maxBytes = opts.maxBytes ?? (strict ? MAX_SEGMENT_BYTES : undefined);

    const problems: string[] = [];
    const secretKinds = new Set<string>();

    if (opts.expectedBytes !== undefined && byteLength !== opts.expectedBytes) {
      problems.push(`segment byte length ${byteLength} != expected ${opts.expectedBytes}`);
    }
    if (maxBytes !== undefined && byteLength > maxBytes) {
      problems.push(`segment byte length ${byteLength} exceeds limit ${maxBytes}`);
    }

    let events: unknown[] = [];
    if (strict) {
      if (!ndjson || !ndjson.endsWith('\n')) {
        return {
          ok: false,
          events: 0,
          lane: null,
          type: null,
          firstSeq: null,
          lastSeq: null,
          bytes: byteLength,
          problems: [...problems, ndjson ? 'segment must end with a single LF' : 'empty segment'].slice(0, 20),
          secretKinds: [],
        };
      }
      const lines = ndjson.slice(0, -1).split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (line === '') {
          problems.push(`line ${i + 1}: empty line not allowed`);
          if (problems.length >= 20) break;
          continue;
        }
        try {
          events.push(JSON.parse(line));
        } catch (err) {
          return {
            ok: false,
            events: 0,
            lane: null,
            type: null,
            firstSeq: null,
            lastSeq: null,
            bytes: byteLength,
            problems: [...problems, `line ${i + 1}: not valid JSON: ${(err as Error).message}`].slice(0, 20),
            secretKinds: [],
          };
        }
      }
    } else {
      try {
        events = parseNdjson(ndjson);
      } catch (err) {
        return {
          ok: false,
          events: 0,
          lane: null,
          type: null,
          firstSeq: null,
          lastSeq: null,
          bytes: byteLength,
          problems: [`not NDJSON: ${(err as Error).message}`],
          secretKinds: [],
        };
      }
    }

    if (events.length === 0) {
      return {
        ok: false,
        events: 0,
        lane: null,
        type: null,
        firstSeq: null,
        lastSeq: null,
        bytes: byteLength,
        problems: problems.length ? problems.slice(0, 20) : ['empty segment'],
        secretKinds: [],
      };
    }

    if (maxRows !== undefined && events.length > maxRows) {
      problems.push(`segment row count ${events.length} exceeds limit ${maxRows}`);
    }
    if (opts.expectedCount !== undefined && events.length !== opts.expectedCount) {
      problems.push(`segment row count ${events.length} != expected ${opts.expectedCount}`);
    }

    let lane: Lane | null = null;
    let segType: string | null = null;
    let prevSeq: number | null = null;
    let prevRow: { type: string; key: string } | null = null;
    const seenKeys = new Set<string>();

    for (let i = 0; i < events.length; i++) {
      if (problems.length >= 20) break;
      const e = events[i];
      for (const p of this.check(e, {
        expectedLane: opts.expectedLane,
        expectedSourceSha: opts.expectedSourceSha,
        forbidDevOnly: opts.forbidDevOnly,
      })) {
        problems.push(`line ${i + 1}: ${p}`);
        if (problems.length >= 20) break;
      }
      if (problems.length >= 20) break;

      const env = e as Envelope;
      const l = typeof env?.type === 'string' ? this.laneOf(env.type) : null;
      if (l && lane && l !== lane) {
        problems.push(`line ${i + 1}: a segment holds one lane, found ${lane} and ${l}`);
      }
      lane ??= l;

      if (typeof env?.type === 'string') {
        if (opts.expectedType && env.type !== opts.expectedType) {
          problems.push(`line ${i + 1}: expected type ${opts.expectedType}, got ${env.type}`);
        } else if (singleType && segType && env.type !== segType) {
          problems.push(`line ${i + 1}: a segment holds one type, found ${segType} and ${env.type}`);
        }
        segType ??= env.type;
      }

      if (typeof env?.seq === 'number' && Number.isSafeInteger(env.seq)) {
        if (prevSeq !== null) {
          if (env.seq <= prevSeq) {
            problems.push(`line ${i + 1}: seq ${env.seq} does not increase (after ${prevSeq})`);
          } else if (requireContiguous && env.seq !== prevSeq + 1) {
            problems.push(`line ${i + 1}: internal sequence gap (${prevSeq} -> ${env.seq})`);
          }
        }
        prevSeq = env.seq;
      }

      if (checkRecordsOrder && lane === 'records' && typeof env?.type === 'string' && typeof env?.key === 'string') {
        const pairId = `${env.type}\u0000${env.key}`;
        if (seenKeys.has(pairId)) {
          problems.push(`line ${i + 1}: duplicate key ${env.type}/${env.key} in segment`);
        } else {
          seenKeys.add(pairId);
        }
        const curRow = { type: env.type, key: env.key };
        if (prevRow && utf8RowCompare(curRow, prevRow) < 0) {
          problems.push(`line ${i + 1}: records must be sorted by (type, key) in UTF-8 byte order`);
        }
        prevRow = curRow;
      }

      if (scan && !env?.deleted && env?.data !== undefined) {
        const findings = scanValue(env.data);
        if (findings.length) {
          for (const f of findings) secretKinds.add(f.kind);
          const kinds = [...new Set(findings.map((f) => f.kind))].join(', ');
          problems.push(`line ${i + 1}: possible secret (${kinds}) at ${findings[0]!.path}`);
        }
      }
    }

    const first = events[0] as Envelope | undefined;
    const last = events.at(-1) as Envelope | undefined;
    const firstSeq = typeof first?.seq === 'number' ? first.seq : null;
    const lastSeq = typeof last?.seq === 'number' ? last.seq : null;

    if (opts.expectedFrom !== undefined && firstSeq !== opts.expectedFrom) {
      problems.push(`first seq ${String(firstSeq)} != expected ${opts.expectedFrom}`);
    }
    if (opts.expectedTo !== undefined && lastSeq !== opts.expectedTo) {
      problems.push(`last seq ${String(lastSeq)} != expected ${opts.expectedTo}`);
    }
    if (requireContiguous && firstSeq !== null && lastSeq !== null && lastSeq - firstSeq + 1 !== events.length) {
      problems.push(`count ${events.length} does not cover contiguous range ${firstSeq}..${lastSeq}`);
    }

    return {
      ok: problems.length === 0 && events.length > 0,
      events: events.length,
      lane,
      type: segType,
      firstSeq,
      lastSeq,
      bytes: byteLength,
      problems: problems.slice(0, 20),
      secretKinds: [...secretKinds].sort(),
    };
  }

  /** One event without its dev-only fields (devonly.ts). On strict schemas, undeclared fields are dropped too. */
  strip(e: Envelope): Envelope {
    const el = this.schema.elements[e.type];
    if (!el || e.deleted || e.data === undefined) return e;
    if (!this.schema.strict && !hasDevOnly(el.schema)) return e;
    return {
      ...e,
      data: stripDevOnly(e.data, el.schema, { dropUndeclared: this.schema.strict }),
    };
  }

  /** A valid segment without its dev-only fields, as NDJSON (one event per line, in order). */
  stripSegment(ndjson: string): string {
    const serializeLine = this.schema.strict ? canonicalJson : JSON.stringify;
    return parseNdjson(ndjson)
      .map((e) => `${serializeLine(this.strip(e as Envelope))}\n`)
      .join('');
  }

  /**
   * Validate exact incoming transport bytes, optionally strip dev-only fields, re-validate the
   * stored representation after stripping, and return separate transport and stored SHA-256 digests.
   */
  async prepareForStorage(
    rawBytes: Uint8Array,
    opts: CheckSegmentOptions & { stripDevOnly?: boolean } = {},
  ): Promise<PreparedStoredSegment> {
    const { stripDevOnly: shouldStrip = false, ...checkOpts } = opts;
    const checked = await this.checkSegmentBytes(rawBytes, checkOpts);
    const decoded = decodeUtf8NoBom(rawBytes, 'segment');
    if (!checked.ok || !decoded.ok) {
      return {
        ok: false,
        report: checked,
        transportSha256: checked.transportSha256,
        storedSha256: await sha256Hex(''),
        storedNdjson: '',
        storedBytes: 0,
        problems: checked.problems,
      };
    }

    const storedNdjson = shouldStrip ? this.stripSegment(decoded.text) : decoded.text;
    const storedBuf = encoder.encode(storedNdjson);
    const storedSha256 = storedNdjson === decoded.text ? checked.transportSha256 : await sha256Hex(storedBuf);

    if (shouldStrip) {
      // Re-validate the stored representation after stripping (forbidDevOnly=true, same range/lane/type, without expecting original bytes/sha).
      const post = this.checkDecodedSegment(storedNdjson, storedBuf.length, {
        ...checkOpts,
        expectedBytes: undefined,
        expectedSha256: undefined,
        forbidDevOnly: true,
      });
      if (!post.ok) {
        return {
          ok: false,
          report: post,
          transportSha256: checked.transportSha256,
          storedSha256: await sha256Hex(''),
          storedNdjson: '',
          storedBytes: 0,
          problems: post.problems.map((p) => `post-strip validation failed: ${p}`),
        };
      }
    }

    return {
      ok: true,
      report: checked,
      transportSha256: checked.transportSha256,
      storedSha256,
      storedNdjson,
      storedBytes: storedBuf.length,
      problems: [],
    };
  }
}

type SchemaNode = {
  type?: string | string[];
  properties?: Record<string, SchemaNode>;
  additionalProperties?: SchemaNode | boolean;
  items?: SchemaNode;
  anyOf?: SchemaNode[];
  oneOf?: SchemaNode[];
  'x-dev-only'?: boolean;
};

function findPresentDevOnly(value: unknown, schema: object, path: string, out: string[] = []): string[] {
  if (out.length >= 10 || value === null || typeof value !== 'object') return out;
  const s = schema as SchemaNode;
  const branches = s.anyOf ?? s.oneOf ?? [s];
  if (Array.isArray(value)) {
    const itemSchema = branches.find((b) => b.items)?.items;
    if (itemSchema) {
      for (let i = 0; i < value.length && out.length < 10; i++) {
        findPresentDevOnly(value[i], itemSchema, `${path}[${i}]`, out);
      }
    }
    return out;
  }
  for (const [k, v] of Object.entries(value)) {
    if (out.length >= 10) break;
    let prop: SchemaNode | undefined;
    for (const b of branches) {
      if (b.properties && Object.hasOwn(b.properties, k)) {
        prop = b.properties[k];
        break;
      }
      if (typeof b.additionalProperties === 'object' && b.additionalProperties !== null) {
        prop = b.additionalProperties;
        break;
      }
    }
    if (!prop) continue;
    if (prop['x-dev-only']) {
      out.push(`${path}.${k}: dev-only field must be omitted`);
      continue;
    }
    findPresentDevOnly(v, prop, `${path}.${k}`, out);
  }
  return out;
}
