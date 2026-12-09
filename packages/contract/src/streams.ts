/**
 * The stream schemas the platform knows, by stream and version. A tenant's publisher ships the same
 * files beside its segments; the collector and ingest refuse segments that don't match these copies.
 */
import envelope from '../schemas/streams/in-the-loop/v1/envelope.schema.json' with { type: 'json' };
import index from '../schemas/streams/in-the-loop/v1/index.json' with { type: 'json' };
import session from '../schemas/streams/in-the-loop/v1/session.schema.json' with { type: 'json' };
import usageDay from '../schemas/streams/in-the-loop/v1/usage-day.schema.json' with { type: 'json' };
import commitDay from '../schemas/streams/in-the-loop/v1/commit-day.schema.json' with { type: 'json' };
import change from '../schemas/streams/in-the-loop/v1/change.schema.json' with { type: 'json' };
import issue from '../schemas/streams/in-the-loop/v1/issue.schema.json' with { type: 'json' };
import brief from '../schemas/streams/in-the-loop/v1/brief.schema.json' with { type: 'json' };
import family from '../schemas/streams/in-the-loop/v1/family.schema.json' with { type: 'json' };
import kase from '../schemas/streams/in-the-loop/v1/case.schema.json' with { type: 'json' };
import queue from '../schemas/streams/in-the-loop/v1/queue.schema.json' with { type: 'json' };
import job from '../schemas/streams/in-the-loop/v1/job.schema.json' with { type: 'json' };
import landing from '../schemas/streams/in-the-loop/v1/landing.schema.json' with { type: 'json' };
import traceArchive from '../schemas/streams/in-the-loop/v1/trace-archive.schema.json' with { type: 'json' };
import siteCopy from '../schemas/streams/in-the-loop/v1/site-copy.schema.json' with { type: 'json' };
import liveState from '../schemas/streams/in-the-loop/v1/live-state.schema.json' with { type: 'json' };
import logEvent from '../schemas/streams/in-the-loop/v1/log-event.schema.json' with { type: 'json' };

export interface StreamSchema {
  stream: string;
  version: number;
  envelope: object;
  elements: Record<string, { lane: 'records' | 'live'; schema: object }>;
}

const lanes = index.elements as Record<string, { lane: 'records' | 'live' }>;
const el = (type: string, schema: object) => [type, { lane: lanes[type]!.lane, schema }] as const;

export const STREAM_SCHEMAS: Record<string, StreamSchema> = {
  'in-the-loop@1': {
    stream: 'in-the-loop',
    version: 1,
    envelope,
    elements: Object.fromEntries([
      el('session', session), el('usage-day', usageDay), el('commit-day', commitDay), el('change', change), el('issue', issue),
      el('brief', brief), el('family', family), el('case', kase), el('queue', queue), el('job', job), el('landing', landing),
      el('trace-archive', traceArchive), el('site-copy', siteCopy), el('live-state', liveState), el('log-event', logEvent),
    ]),
  },
};
