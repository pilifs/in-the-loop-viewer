/**
 * Validation of stream segments against a stream schema. Uses @cfworker/json-schema, which needs no
 * eval and so runs inside Workers as well as Node.
 */
import { Validator } from '@cfworker/json-schema';
import { envelopeProblems, parseNdjson, type Envelope, type Lane } from './envelope.ts';
import type { StreamSchema } from './streams.ts';
import { hasDevOnly, stripDevOnly } from './devonly.ts';

export interface SegmentReport {
  ok: boolean;
  events: number;
  lane: Lane | null;
  firstSeq: number | null;
  lastSeq: number | null;
  /** At most 20 problems, each with the event's line number. */
  problems: string[];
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
  check(e: unknown): string[] {
    const p = envelopeProblems(e);
    if (p.length) return p;
    const env = e as Envelope;
    if (env.stream !== this.schema.stream) return [`stream ${env.stream} is not ${this.schema.stream}`];
    const v = this.validators.get(env.type);
    if (!v) return [`unknown element type ${env.type}`];
    if (env.deleted) return [];
    const r = v.validate(env.data);
    return r.valid ? [] : r.errors.slice(0, 3).map((x) => `${env.type} ${x.instanceLocation}: ${x.error}`);
  }

  /** Validate a whole NDJSON segment: every event valid, one lane, seq strictly increasing. */
  checkSegment(ndjson: string): SegmentReport {
    const problems: string[] = [];
    let events: unknown[] = [];
    try {
      events = parseNdjson(ndjson);
    } catch (err) {
      return { ok: false, events: 0, lane: null, firstSeq: null, lastSeq: null, problems: [`not NDJSON: ${(err as Error).message}`] };
    }
    let lane: Lane | null = null;
    let prev = 0;
    events.forEach((e, i) => {
      if (problems.length >= 20) return;
      for (const p of this.check(e)) problems.push(`line ${i + 1}: ${p}`);
      const env = e as Envelope;
      const l = this.laneOf(env?.type);
      if (l && lane && l !== lane) problems.push(`line ${i + 1}: a segment holds one lane, found ${lane} and ${l}`);
      lane ??= l;
      if (typeof env?.seq === 'number') {
        if (env.seq <= prev) problems.push(`line ${i + 1}: seq ${env.seq} does not increase`);
        prev = env.seq;
      }
    });
    const first = events[0] as Envelope | undefined;
    const last = events.at(-1) as Envelope | undefined;
    return { ok: problems.length === 0 && events.length > 0, events: events.length, lane, firstSeq: first?.seq ?? null, lastSeq: last?.seq ?? null, problems: events.length ? problems : ['empty segment'] };
  }

  /** One event without its dev-only fields (devonly.ts). Tombstones and unknown types pass unchanged. */
  strip(e: Envelope): Envelope {
    const el = this.schema.elements[e.type];
    if (!el || e.deleted || e.data === undefined || !hasDevOnly(el.schema)) return e;
    return { ...e, data: stripDevOnly(e.data, el.schema) };
  }

  /** A valid segment without its dev-only fields, as NDJSON (one event per line, in order). */
  stripSegment(ndjson: string): string {
    return parseNdjson(ndjson).map((e) => `${JSON.stringify(this.strip(e as Envelope))}\n`).join('');
  }
}
