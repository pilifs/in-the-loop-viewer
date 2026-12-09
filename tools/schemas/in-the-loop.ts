/**
 * Generates the JSON Schemas of in-the-loop's raw stream, v1, into
 * packages/contract/schemas/streams/in-the-loop/v1/. The adapter's raw.ts is the TypeScript view of
 * the same shapes; keep both in step (tools/schemas/check.ts compares them against snapshot 0).
 *
 * Changes within v1 are additive: new optional fields only. Anything else is v2.
 *
 *   node tools/schemas/in-the-loop.ts
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

type S = Record<string, unknown>;
const str: S = { type: 'string' };
const iso: S = { type: 'string', format: 'date-time' };
const day: S = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' };
const int: S = { type: 'integer', minimum: 0 };
const num: S = { type: 'number' };
const bool: S = { type: 'boolean' };
const nul = (s: S): S => ({ anyOf: [s, { type: 'null' }] });
const arr = (items: S): S => ({ type: 'array', items });
const map = (values: S): S => ({ type: 'object', additionalProperties: values });
/** An object whose listed fields are all required; more fields may be added within v1. */
const obj = (props: Record<string, S>, optional: string[] = []): S => ({
  type: 'object',
  properties: props,
  required: Object.keys(props).filter((k) => !optional.includes(k)),
});
const enumOf = (...v: string[]): S => ({ type: 'string', enum: v });

const tokens = obj({ input: int, output: int, thinking: int, cacheRead: int, cacheWrite: int });
const side = obj({ kind: nul(str), conclusion: nul(str) });

export const ELEMENTS: Record<string, { lane: 'records' | 'live'; description: string; schema: S }> = {
  session: {
    lane: 'records',
    description: 'One agent session, from llm-dlc/traces/<id>/{manifest,metrics}.json and the queue session table.',
    schema: obj({
      id: str, title: nul(str), client: nul(str), models: arr(str), efforts: arr(str), started: nul(iso), ended: nul(iso), status: nul(str),
      prompts: int, apiCalls: int, toolCalls: int, toolErrors: int, compactions: int, subagents: int, commits: int, peakContextTokens: nul(int),
      tokens, time: obj({ elapsedMs: int, agentMs: int, modelMs: int, toolMs: int }),
      log: nul(obj({ lines: int, bytes: int, gzipBytes: int, sha256: str })),
      queue: nul(obj({ kind: nul(str), primary: nul(bool), parent: nul(str), worked: arr(obj({ entry: str, phase: str, run: str, started: iso })) })),
    }),
  },
  'usage-day': {
    lane: 'records',
    description: 'Usage for one UTC day, model and effort, summed over sessions.',
    schema: obj({ date: day, model: str, effort: str, apiCalls: int, toolCalls: int, tokens, sessions: int, exact: bool }),
  },
  'commit-day': {
    lane: 'records',
    description: 'Commits on the main line for one UTC day; traced = with an LLM-Trace trailer.',
    schema: obj({ date: day, commits: int, traced: int }),
  },
  change: {
    lane: 'records',
    description: 'A verified change, reconciled: every review and example of one upstream change or one constructed example.',
    schema: obj({
      id: str,
      origin: enumOf('open-source', 'constructed'),
      upstream: nul(obj({ url: str, repository: str, org: str, repo: str, kind: enumOf('pull-request', 'commit', 'other'), number: nul(int), commit: nul(str) })),
      system: nul(str),
      title: str,
      verifiedAt: nul(iso),
      reviews: arr(obj({
        path: str, kind: str, state: str, workflow: nul(str), summary: str,
        revisions: obj({ parent: nul(str), fix: nul(str) }), primaryOutcome: nul(str),
        claims: arr(obj({ id: str, role: nul(str), statement: str, sides: obj({ parent: side, fix: side }, ['parent', 'fix']) })),
        addedAt: nul(iso),
      })),
      examples: arr(obj({
        id: str, path: str, title: str, summary: str, origin: enumOf('constructed', 'real-world'), system: nul(str), changeKind: nul(str),
        verdict: nul(str), verdictLabel: nul(str), expectedVerdict: nul(str), existingTestsPassed: nul(bool), addedAt: nul(iso),
      })),
    }),
  },
  issue: {
    lane: 'records',
    description: 'A review candidate from verification/review-candidates, with its classification when it has one.',
    schema: obj({
      id: { type: 'string', pattern: '^RC-[0-9a-f]{10}$' },
      pr: nul(obj({ url: str, org: str, repo: str, number: int })),
      change: nul(str), claimId: nul(str), role: nul(str), heading: str, section: str, statement: str,
      observed: obj({ parent: nul(obj({ rev: str, value: str })), fix: nul(obj({ rev: str, value: str })) }),
      links: obj({ review: nul(str), evidence: nul(str) }),
      classification: nul(str), classifiedAt: nul(str), why: nul(str),
      register: nul(obj({ finding: str, entry: int })),
      classifiedBySession: nul(str),
    }),
  },
  brief: {
    lane: 'records',
    description: 'A brief document: title, byline, lead, section headings with word counts, and its cohort table.',
    schema: obj({
      name: str, path: str, title: str, byline: nul(str), lead: arr(str),
      sections: arr(obj({ level: int, heading: str, words: int })), words: int,
      cohort: arr(obj({ case: str, prUrl: nul(str), prLabel: str, title: str })),
    }),
  },
  family: {
    lane: 'records',
    description: 'A queue family: its place in the turn order, state, why it waits, entries and round members.',
    schema: obj({
      name: str, order: int, state: enumOf('active', 'parked', 'ready', 'done'), since: nul(iso), why: nul(str), entries: arr(str),
      rounds: arr(obj({ round: str, members: arr(obj({ slot: str, position: str, entry: nul(str), case: nul(str), pr: nul(str) })) })),
    }),
  },
  case: {
    lane: 'records',
    description: 'A queue entry (a brief or a case): kind, state, steps done, runs, settings, family membership.',
    schema: obj({
      name: str, kind: nul(str), state: str, done: arr(str), runs: map(str), settings: map(str), added: nul(iso), ended: nul(iso),
      family: nul(str), member: nul(obj({ parent: str, round: str, slot: str, position: str })), generatedBy: nul(str), brief: nul(str),
      landed: map(str), deadLetter: bool, flagged: nul(str),
    }),
  },
  queue: {
    lane: 'records',
    description: "The queue's own state: assembly limits, hold, turn, landing counter, kinds and turn order.",
    schema: obj({
      assembly: obj({
        mode: nul(str), generate: nul(int), setup: nul(int), domain: nul(int), sessions: nul(int), cpus: nul(int), memoryGiB: nul(int),
        sessionCPUs: nul(int), sessionGiB: nul(int), autoLand: bool,
      }),
      hold: nul(obj({ since: iso, reason: str })),
      turn: obj({ family: nul(str), since: nul(iso), why: nul(str), epoch: nul(int) }),
      landings: obj({ n: int, at: nul(iso), run: nul(str), commit: nul(str) }),
      kinds: map(obj({ for: str, settings: map(str) })),
      order: arr(str),
    }),
  },
  job: {
    lane: 'records',
    description: 'A verification job and its result.',
    schema: obj({
      id: str, title: str, purpose: nul(str), capabilities: arr(str), submittedAt: nul(iso), session: nul(str), run: nul(str),
      status: nul(str), startedAt: nul(iso), finishedAt: nul(iso), wallSeconds: nul(num), summary: nul(str),
    }),
  },
  landing: {
    lane: 'records',
    description: 'One landing attempt of a queued run.',
    schema: obj({ run: str, attempt: str, entry: nul(str), stage: nul(str), opened: nul(iso), closed: nul(iso), outcome: nul(str) }),
  },
  'trace-archive': {
    lane: 'records',
    description: 'Totals of the published, redacted trace archive.',
    schema: obj({ sessions: int, emptySessions: int, latestGzipBytes: int, allSnapshotsGzipBytes: int, snapshots: int, publicBase: str }),
  },
  'site-copy': {
    lane: 'records',
    description: 'Page copy about the factory, published with its records (llm-dlc/site/).',
    schema: obj({ page: str, slot: str, format: enumOf('text', 'markdown', 'json'), text: str, origin: str }),
  },
  'live-state': {
    lane: 'live',
    description: 'What the factory is doing now.',
    schema: obj({
      asOf: iso, hold: nul(obj({ since: iso, reason: str })), turn: obj({ family: nul(str), since: nul(iso) }),
      running: arr(obj({
        entry: str, phase: str, run: nul(str), session: nul(str), client: nul(str), model: nul(str), effort: nul(str), since: nul(iso), headless: bool,
      })),
      queued: int, queuedFamilies: int, lastLanding: obj({ at: nul(iso), run: nul(str), n: int }), recentJobs: arr(str),
    }),
  },
  'log-event': {
    lane: 'live',
    description: "One event of an agent session's log, redacted, in the data plan's log schema.",
    schema: obj({
      session: str, seq: { type: 'integer', minimum: 1 }, at: iso, kind: enumOf('input', 'reply', 'tool', 'error', 'compaction'),
      who: nul(str), text: { type: 'string', maxLength: 2000 }, tool: nul(str), arg: nul({ type: 'string', maxLength: 1000 }),
      step: nul(str), headless: bool,
    }),
  },
};

export const ENVELOPE: S = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'envelope.schema.json',
  title: 'Stream envelope v1',
  type: 'object',
  properties: {
    v: { const: 1 },
    stream: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,62}$' },
    seq: { type: 'integer', minimum: 1 },
    type: { type: 'string', enum: Object.keys(ELEMENTS) },
    key: { type: 'string', minLength: 1, maxLength: 512 },
    at: iso,
    source: obj({ sha: nul(str) }),
    data: { type: 'object' },
    deleted: { const: true },
  },
  required: ['v', 'stream', 'seq', 'type', 'key', 'at', 'source'],
};

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const dir = join(root, 'packages/contract/schemas/streams/in-the-loop/v1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'envelope.schema.json'), `${JSON.stringify(ENVELOPE, null, 2)}\n`);
  const index: Record<string, { lane: string; description: string; schema: string }> = {};
  for (const [type, el] of Object.entries(ELEMENTS)) {
    const file = `${type}.schema.json`;
    writeFileSync(
      join(dir, file),
      `${JSON.stringify({ $schema: 'https://json-schema.org/draft/2020-12/schema', $id: file, title: type, description: el.description, ...el.schema }, null, 2)}\n`,
    );
    index[type] = { lane: el.lane, description: el.description, schema: file };
  }
  writeFileSync(join(dir, 'index.json'), `${JSON.stringify({ v: 1, stream: 'in-the-loop', version: 1, elements: index }, null, 2)}\n`);
  console.log(`wrote ${Object.keys(ELEMENTS).length} element schemas to ${dir}`);
}
