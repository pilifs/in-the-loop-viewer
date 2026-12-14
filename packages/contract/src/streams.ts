/**
 * The stream schemas the platform knows, by stream and version. A tenant's publisher ships the same
 * files beside its segments; the collector and ingest refuse segments that don't match these copies.
 */
import envelopeV1 from '../schemas/streams/in-the-loop/v1/envelope.schema.json' with { type: 'json' };
import indexV1 from '../schemas/streams/in-the-loop/v1/index.json' with { type: 'json' };
import sessionV1 from '../schemas/streams/in-the-loop/v1/session.schema.json' with { type: 'json' };
import usageDayV1 from '../schemas/streams/in-the-loop/v1/usage-day.schema.json' with { type: 'json' };
import commitDayV1 from '../schemas/streams/in-the-loop/v1/commit-day.schema.json' with { type: 'json' };
import changeV1 from '../schemas/streams/in-the-loop/v1/change.schema.json' with { type: 'json' };
import issueV1 from '../schemas/streams/in-the-loop/v1/issue.schema.json' with { type: 'json' };
import briefV1 from '../schemas/streams/in-the-loop/v1/brief.schema.json' with { type: 'json' };
import familyV1 from '../schemas/streams/in-the-loop/v1/family.schema.json' with { type: 'json' };
import kaseV1 from '../schemas/streams/in-the-loop/v1/case.schema.json' with { type: 'json' };
import queueV1 from '../schemas/streams/in-the-loop/v1/queue.schema.json' with { type: 'json' };
import jobV1 from '../schemas/streams/in-the-loop/v1/job.schema.json' with { type: 'json' };
import landingV1 from '../schemas/streams/in-the-loop/v1/landing.schema.json' with { type: 'json' };
import traceArchiveV1 from '../schemas/streams/in-the-loop/v1/trace-archive.schema.json' with { type: 'json' };
import siteCopyV1 from '../schemas/streams/in-the-loop/v1/site-copy.schema.json' with { type: 'json' };
import liveStateV1 from '../schemas/streams/in-the-loop/v1/live-state.schema.json' with { type: 'json' };
import logEventV1 from '../schemas/streams/in-the-loop/v1/log-event.schema.json' with { type: 'json' };

import envelopeV2 from '../schemas/streams/in-the-loop/v2/envelope.schema.json' with { type: 'json' };
import indexV2 from '../schemas/streams/in-the-loop/v2/index.json' with { type: 'json' };
import digestsV2 from '../schemas/streams/in-the-loop/v2/digests.json' with { type: 'json' };
import sessionV2 from '../schemas/streams/in-the-loop/v2/session.schema.json' with { type: 'json' };
import usageDayV2 from '../schemas/streams/in-the-loop/v2/usage-day.schema.json' with { type: 'json' };
import commitDayV2 from '../schemas/streams/in-the-loop/v2/commit-day.schema.json' with { type: 'json' };
import changeV2 from '../schemas/streams/in-the-loop/v2/change.schema.json' with { type: 'json' };
import issueV2 from '../schemas/streams/in-the-loop/v2/issue.schema.json' with { type: 'json' };
import briefV2 from '../schemas/streams/in-the-loop/v2/brief.schema.json' with { type: 'json' };
import familyV2 from '../schemas/streams/in-the-loop/v2/family.schema.json' with { type: 'json' };
import kaseV2 from '../schemas/streams/in-the-loop/v2/case.schema.json' with { type: 'json' };
import queueV2 from '../schemas/streams/in-the-loop/v2/queue.schema.json' with { type: 'json' };
import jobV2 from '../schemas/streams/in-the-loop/v2/job.schema.json' with { type: 'json' };
import landingV2 from '../schemas/streams/in-the-loop/v2/landing.schema.json' with { type: 'json' };
import traceArchiveV2 from '../schemas/streams/in-the-loop/v2/trace-archive.schema.json' with { type: 'json' };
import siteCopyV2 from '../schemas/streams/in-the-loop/v2/site-copy.schema.json' with { type: 'json' };
import liveStateV2 from '../schemas/streams/in-the-loop/v2/live-state.schema.json' with { type: 'json' };
import logEventV2 from '../schemas/streams/in-the-loop/v2/log-event.schema.json' with { type: 'json' };

export interface StreamSchema {
  stream: string;
  version: number;
  schema: string;
  /** Strict wire contract (v2+): rejects undeclared fields, internal seq gaps, bad keys, and non-protocol timestamps. */
  strict: boolean;
  envelope: object;
  elements: Record<string, { lane: 'records' | 'live'; schema: object }>;
}

const lanesV1 = indexV1.elements as Record<string, { lane: 'records' | 'live' }>;
const elV1 = (type: string, schema: object) => [type, { lane: lanesV1[type]!.lane, schema }] as const;

const lanesV2 = indexV2.elements as Record<string, { lane: 'records' | 'live' }>;
const elV2 = (type: string, schema: object) => [type, { lane: lanesV2[type]!.lane, schema }] as const;

export const V2_SCHEMA_DIGESTS = digestsV2;

export const STREAM_SCHEMAS: Record<string, StreamSchema> = {
  'in-the-loop@1': {
    stream: 'in-the-loop',
    version: 1,
    schema: 'in-the-loop@1',
    strict: false,
    envelope: envelopeV1,
    elements: Object.fromEntries([
      elV1('session', sessionV1), elV1('usage-day', usageDayV1), elV1('commit-day', commitDayV1), elV1('change', changeV1), elV1('issue', issueV1),
      elV1('brief', briefV1), elV1('family', familyV1), elV1('case', kaseV1), elV1('queue', queueV1), elV1('job', jobV1), elV1('landing', landingV1),
      elV1('trace-archive', traceArchiveV1), elV1('site-copy', siteCopyV1), elV1('live-state', liveStateV1), elV1('log-event', logEventV1),
    ]),
  },
  'in-the-loop@2': {
    stream: 'in-the-loop',
    version: 2,
    schema: 'in-the-loop@2',
    strict: true,
    envelope: envelopeV2,
    elements: Object.fromEntries([
      elV2('session', sessionV2), elV2('usage-day', usageDayV2), elV2('commit-day', commitDayV2), elV2('change', changeV2), elV2('issue', issueV2),
      elV2('brief', briefV2), elV2('family', familyV2), elV2('case', kaseV2), elV2('queue', queueV2), elV2('job', jobV2), elV2('landing', landingV2),
      elV2('trace-archive', traceArchiveV2), elV2('site-copy', siteCopyV2), elV2('live-state', liveStateV2), elV2('log-event', logEventV2),
    ]),
  },
};

export function streamSchema(id: string): StreamSchema | null {
  return STREAM_SCHEMAS[id] ?? null;
}
