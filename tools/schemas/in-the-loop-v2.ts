/**
 * Generates the strict Draft 2020-12 JSON Schemas of in-the-loop's raw stream, v2, into
 * packages/contract/schemas/streams/in-the-loop/v2/, together with digests.json for A and C to pin.
 *
 *   node tools/schemas/in-the-loop-v2.ts
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

type S = Record<string, unknown>;
const str: S = { type: 'string' };
const iso: S = { type: 'string', format: 'date-time' };
const day: S = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' };
const hex32: S = { type: 'string', pattern: '^[0-9a-f]{32}$' };
const hex40: S = { type: 'string', pattern: '^[0-9a-f]{40}$' };
const int: S = { type: 'integer', minimum: 0 };
const num: S = { type: 'number' };
const bool: S = { type: 'boolean' };
const nul = (s: S): S => ({ anyOf: [s, { type: 'null' }] });
const dev = (s: S): S => ({ ...s, 'x-dev-only': true });
const arr = (items: S): S => ({ type: 'array', items });
const map = (values: S): S => ({ type: 'object', additionalProperties: values });
const enumOf = (...v: string[]): S => ({ type: 'string', enum: v });

/** Strict object: additionalProperties: false, and x-dev-only or explicitly listed optional fields omitted from required. */
const obj = (props: Record<string, S>, optional: string[] = []): S => ({
  type: 'object',
  additionalProperties: false,
  properties: props,
  required: Object.keys(props).filter((k) => !optional.includes(k) && !props[k]!['x-dev-only']),
});

// Only cleared records carry their original event and first public release times.
// Private decision identifiers and intermediate times never enter either lane.
const publication = obj({
  v: { type: 'integer', const: 1 },
  occurredAt: iso,
  publishedAt: iso,
  gitAvailable: bool,
});
const activity = obj({
  v: { type: 'integer', const: 1 },
  phase: enumOf('preparing', 'running', 'checking'),
  tool: enumOf('build', 'test', 'proof', 'mixed'),
  asOf: { ...iso, pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:00Z$' },
});

// Optional, read-compatible extension. The public timeline only accepts named
// observations and opaque run/job keys. No prose, private session bindings or payloads.
const label: S = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_.+:/-]{0,159}$' };
const lifecycle = obj({
  v: { type: 'integer', const: 1 },
  submitted: nul(iso),
  admission: nul(enumOf('manual', 'auto')),
  project: nul(label),
  workflow: nul(label),
  outcome: nul(label),
  review: nul(label),
  history: enumOf('complete', 'partial', 'unknown'),
  watcherInterventions: nul(int),
  // Oldest first. Attempts reference setup runs, whose legs and costs appear
  // exactly once in executions. Generation tokens and reasons stay private.
  preparations: arr(obj({
    state: enumOf('reserved', 'running', 'waiting', 'stopped', 'ready', 'blocked', 'stale', 'consumed', 'cancelled'),
    run: nul({ type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,47}$' }),
    started: nul(iso),
    readyAt: nul(iso),
    foregroundAt: nul(iso),
    consumedAt: nul(iso),
    blockedAt: nul(iso),
    invalidatedAt: nul(iso),
    cancelledAt: nul(iso),
    draining: bool,
  }, ['draining'])),
  stages: arr(obj({ step: label, at: nul(iso), source: enumOf('journal', 'watch', 'queue') })),
  executions: arr(obj({
    phase: label,
    run: label,
    leg: nul({ type: 'integer', minimum: 1 }),
    started: nul(iso),
    ended: nul(iso),
    status: label,
    client: nul(label),
    model: nul(label),
    effort: nul(label),
    settingsSource: enumOf('recorded', 'configured', 'unknown'),
    timeSource: enumOf('watch', 'journal', 'queue', 'unknown'),
    jobs: arr(label),
    waiting: nul(bool),
    waitingMs: nul(int),
    usd: nul({ type: 'number', minimum: 0 }),
    costSource: enumOf('turns', 'partial', 'unknown'),
  }, ['waitingMs'])),
}, ['watcherInterventions', 'admission', 'preparations']);

// Only the approved public decision travels in this extension. Drafts and the assessor's
// working notes have no representation on the wire.
const rc = { type: 'string', pattern: '^RC-[0-9a-f]{10}$' };
const url = { type: 'string', pattern: '^https://[^/?#@\\s]+(?:[/?#][^\\s]*)?$' };
const comparison = obj({ parent: nul(str), fix: nul(str) });
const assessment = obj({
  version: { type: 'integer', const: 1 },
  status: enumOf('external', 'internal', 'question', 'explained', 'unresolved', 'proposal', 'fixed', 'legacy', 'withdrawn'),
  title: str,
  summary: str,
  scope: str,
  at: day,
  reviewedAt: day,
  lastTested: nul(day),
  primary: rc,
  members: arr(rc),
  review: enumOf('pending', 'in-progress', 'blocked', 'reviewed', 'needs-review'),
  interpretation: enumOf('breach', 'ambiguous', 'intended', 'claim-error', 'artefact', 'out-of-domain', 'unresolved'),
  surface: enumOf('public-api', 'extension', 'internal', 'model-only', 'none'),
  impact: enumOf('demonstrated', 'plausible', 'not-demonstrated', 'excluded-in-scope', 'unknown'),
  origin: enumOf('introduced', 'pre-existing', 'proposal-only', 'mixed', 'unknown'),
  upstream: enumOf('unchecked', 'unavailable', 'no-match', 'tracked', 'fix-proposed', 'fix-merged', 'verified-fixed'),
  action: enumOf('draft-issue', 'draft-question', 'link-only', 'hold', 'correct-local', 'archive'),
  choice: enumOf('pending', 'reported', 'declined', 'handled'),
  obligation: str,
  control: str,
  history: arr(obj({ at: str, summary: str })),
  issues: arr(url),
  fixes: arr(url),
  checks: arr(obj({
    target: str,
    result: enumOf('reproduced', 'absent', 'source-only', 'blocked', 'not-run', 'inconclusive'),
    detail: str,
  })),
  receipts: comparison,
  role: str,
  expected: comparison,
  polarity: enumOf('matched-defect', 'contradicted', 'other'),
  discoverySession: str,
  confirmationSession: str,
}, ['reviewedAt', 'discoverySession', 'confirmationSession']);

const tokens = obj({
  input: int,
  output: int,
  thinking: dev(int),
  cacheRead: int,
  cacheWrite: int,
});
const side = obj({ kind: nul(str), conclusion: nul(str) });

export const ELEMENTS_V2: Record<string, { lane: 'records' | 'live'; description: string; schema: S }> = {
  session: {
    lane: 'records',
    description: 'One agent session, from llm-dlc/traces/<id>/{manifest,metrics}.json, public trace resolution, and the queue session table.',
    schema: obj({
      id: str,
      title: nul(str),
      client: nul(str),
      models: arr(str),
      efforts: arr(str),
      started: nul(iso),
      ended: nul(iso),
      status: nul(str),
      prompts: dev(int),
      apiCalls: int,
      toolCalls: int,
      toolErrors: dev(int),
      compactions: dev(int),
      subagents: dev(int),
      commits: int,
      peakContextTokens: nul(int),
      tokens,
      time: obj({ elapsedMs: dev(int), agentMs: dev(int), modelMs: dev(int), toolMs: dev(int) }),
      log: nul(obj({ lines: int, bytes: dev(int), gzipBytes: int, sha256: dev(str) })),
      archiveState: enumOf('available', 'pending', 'withheld', 'unknown'),
      publicUrl: nul(str),
      queue: nul(
        obj({
          kind: dev(nul(str)),
          primary: dev(nul(bool)),
          parent: nul(str),
          worked: arr(obj({ entry: str, phase: str, run: dev(str), started: iso })),
        }),
      ),
    }),
  },
  'usage-day': {
    lane: 'records',
    description: 'Usage for one UTC day, model and effort, summed over sessions.',
    schema: obj({
      date: day,
      model: str,
      effort: str,
      apiCalls: int,
      toolCalls: int,
      tokens,
      sessions: dev(int),
      exact: bool,
    }),
  },
  'commit-day': {
    lane: 'records',
    description: 'Commits on the confirmed public line for one UTC day; traced = with an LLM-Trace trailer.',
    schema: obj({ date: day, commits: int, traced: int }),
  },
  change: {
    lane: 'records',
    description: 'A verified change, reconciled: every review and example of one upstream change or one constructed example.',
    schema: obj({
      id: str,
      origin: enumOf('open-source', 'constructed'),
      upstream: nul(
        obj({
          url: str,
          repository: str,
          org: str,
          repo: str,
          kind: enumOf('pull-request', 'commit', 'other'),
          number: nul(int),
          commit: nul(str),
        }),
      ),
      system: nul(str),
      title: str,
      publication,
      verifiedAt: nul(iso),
      reviews: arr(
        obj({
          path: str,
          kind: dev(str),
          state: dev(str),
          workflow: dev(nul(str)),
          summary: str,
          revisions: obj({ parent: nul(str), fix: nul(str) }),
          primaryOutcome: dev(nul(str)),
          claims: arr(
            obj({
              id: str,
              role: nul(str),
              statement: str,
              sides: obj({ parent: side, fix: side }, ['parent', 'fix']),
            }),
          ),
          addedAt: dev(nul(iso)),
        }),
      ),
      examples: arr(
        obj({
          id: str,
          path: str,
          title: str,
          summary: str,
          origin: enumOf('constructed', 'real-world'),
          system: dev(nul(str)),
          changeKind: dev(nul(str)),
          verdict: nul(str),
          verdictLabel: nul(str),
          expectedVerdict: dev(nul(str)),
          existingTestsPassed: nul(bool),
          addedAt: dev(nul(iso)),
        }),
      ),
    }, ['publication']),
  },
  issue: {
    lane: 'records',
    description: 'A review candidate from verification/review-candidates, with its classification, currentness, and public status.',
    schema: obj({
      id: rc,
      pr: nul(obj({ url: str, org: str, repo: str, number: int })),
      change: nul(str),
      claimId: dev(nul(str)),
      role: dev(nul(str)),
      heading: dev(str),
      section: str,
      statement: str,
      observed: obj({
        parent: nul(obj({ rev: str, value: str })),
        fix: nul(obj({ rev: str, value: str })),
      }),
      links: obj({ review: nul(str), evidence: nul(str) }),
      classification: nul(str),
      classifiedAt: nul(str),
      why: nul(str),
      register: nul(obj({ finding: dev(str), entry: dev(int) })),
      classifiedBySession: nul(str),
      current: nul(bool),
      publicStatus: enumOf('registered', 'candidate', 'classified', 'stale', 'not-observed', 'unknown'),
      assessment,
      publication,
    }, ['assessment', 'publication']),
  },
  brief: {
    lane: 'records',
    description: 'A brief document: title, byline, lead, section headings with word counts, and its cohort table.',
    schema: obj({
      name: str,
      path: str,
      title: str,
      byline: nul(str),
      lead: arr(str),
      sections: arr(obj({ level: int, heading: str, words: int })),
      words: int,
      cohort: arr(obj({ case: str, prUrl: nul(str), prLabel: str, title: str })),
    }),
  },
  family: {
    lane: 'records',
    description: 'A queue family: its place in the turn order, state, why it waits, entries and round members.',
    schema: obj({
      name: str,
      order: int,
      state: enumOf('active', 'parked', 'ready', 'done'),
      since: nul(iso),
      why: nul(str),
      entries: arr(str),
      rounds: arr(
        obj({
          round: str,
          members: arr(
            obj({
              slot: dev(str),
              position: str,
              entry: nul(str),
              case: dev(nul(str)),
              pr: dev(nul(str)),
            }),
          ),
        }),
      ),
    }),
  },
  case: {
    lane: 'records',
    description: 'A queue entry (a brief or a case): kind, state, steps done, runs, settings, family membership.',
    schema: obj({
      name: str,
      kind: nul(str),
      state: str,
      done: arr(str),
      runs: map(str),
      settings: map(str),
      added: nul(iso),
      ended: nul(iso),
      family: nul(str),
      member: nul(obj({ parent: str, round: dev(str), slot: dev(str), position: str })),
      generatedBy: dev(nul(str)),
      brief: nul(str),
      landed: dev(map(str)),
      deadLetter: bool,
      flagged: nul(str),
      lifecycle,
      publication,
    }, ['lifecycle', 'publication']),
  },
  queue: {
    lane: 'records',
    description: "The queue's own state: assembly limits, hold, turn, landing counter, kinds and turn order.",
    schema: obj({
      earlySetup: obj({ maxEarlySetups: { type: 'integer', minimum: 1 }, maxPreparedAhead: { type: 'integer', minimum: 1 }, paused: bool }),
      assembly: obj({
        mode: nul(str),
        generate: nul(int),
        setup: nul(int),
        domain: nul(int),
        sessions: nul(int),
        cpus: nul(int),
        memoryGiB: nul(int),
        sessionCPUs: nul(int),
        sessionGiB: nul(int),
        autoLand: bool,
      }),
      hold: nul(obj({ since: iso, reason: str })),
      turn: obj({ family: nul(str), since: nul(iso), why: nul(str), epoch: dev(nul(int)) }),
      landings: obj({ n: int, at: nul(iso), run: nul(str), commit: dev(nul(str)) }),
      kinds: map(obj({ for: str, settings: map(str) })),
      order: dev(arr(str)),
    }, ['earlySetup']),
  },
  job: {
    lane: 'records',
    description: 'A verification job and its result, including execution, fulfillment, conclusion, and derived facets.',
    schema: obj({
      id: str,
      title: str,
      purpose: nul(str),
      capabilities: arr(str),
      submittedAt: nul(iso),
      session: nul(str),
      run: nul(str),
      status: nul(str),
      startedAt: nul(iso),
      finishedAt: nul(iso),
      executionStatus: nul(str),
      fulfillmentStatus: nul(str),
      conclusion: nul(str),
      derived: bool,
      wallSeconds: dev(nul(num)),
      summary: dev(nul(str)),
    }),
  },
  landing: {
    lane: 'records',
    description: 'One landing attempt of a queued run with continuations folded.',
    schema: obj({
      run: str,
      attempt: dev(str),
      entry: dev(nul(str)),
      stage: nul(str),
      opened: nul(iso),
      closed: nul(iso),
      outcome: nul(str),
    }),
  },
  'trace-archive': {
    lane: 'records',
    description: 'Totals of the published, redacted trace archive.',
    schema: obj({
      sessions: int,
      emptySessions: dev(int),
      latestGzipBytes: int,
      allSnapshotsGzipBytes: dev(int),
      snapshots: dev(int),
      publicBase: str,
    }),
  },
  'site-copy': {
    lane: 'records',
    description: 'Page copy about the factory, published with its records (llm-dlc/site/).',
    schema: obj(
      {
        page: str,
        slot: str,
        format: enumOf('text', 'markdown', 'json'),
        text: str,
        origin: str,
        draft: {
          type: 'boolean',
          description: 'Drafted and not yet approved. A release build fails while any copy is a draft, as for a [bracketed placeholder].',
        },
      },
      ['draft'],
    ),
  },
  'live-state': {
    lane: 'live',
    description: 'What the factory is doing now, with opaque per-leg stream IDs.',
    schema: obj({
      asOf: iso,
      hold: nul(obj({ since: iso, reason: str })),
      turn: obj({ family: nul(str), since: nul(iso) }),
      running: arr(
        obj({
          streamId: hex32,
          entry: str,
          phase: str,
          run: dev(nul(str)),
          session: nul(str),
          client: nul(str),
          model: nul(str),
          effort: nul(str),
          since: nul(iso),
          headless: bool,
        }),
      ),
      queued: int,
      queuedFamilies: int,
      lastLanding: obj({ at: nul(iso), run: nul(str), n: int }),
      recentJobs: arr(str),
      activity,
    }, ['activity']),
  },
  'log-event': {
    lane: 'live',
    description: "One event of an agent leg's live stream, redacted, with opaque streamId and null arg.",
    schema: obj({
      streamId: hex32,
      session: str,
      seq: { type: 'integer', minimum: 1 },
      at: iso,
      kind: enumOf('input', 'reply', 'tool', 'error', 'compaction'),
      who: nul(str),
      text: { type: 'string', maxLength: 2000 },
      tool: nul(str),
      arg: { type: 'null' },
      step: nul(str),
      headless: bool,
    }),
  },
};

export const ENVELOPE_V2: S = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'envelope.schema.json',
  title: 'Stream envelope v1',
  type: 'object',
  additionalProperties: false,
  properties: {
    v: { const: 1 },
    stream: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,62}$' },
    seq: { type: 'integer', minimum: 1 },
    type: { type: 'string', enum: Object.keys(ELEMENTS_V2) },
    key: { type: 'string', minLength: 1, maxLength: 512 },
    at: iso,
    source: obj({ sha: nul(hex40) }),
    data: { type: 'object' },
    deleted: { const: true },
  },
  required: ['v', 'stream', 'seq', 'type', 'key', 'at', 'source'],
};

const sha256 = (buf: Buffer | string) => createHash('sha256').update(buf).digest('hex');

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const dir = join(root, 'packages/contract/schemas/streams/in-the-loop/v2');
  mkdirSync(dir, { recursive: true });

  const files = new Map<string, string>();
  files.set('envelope.schema.json', `${JSON.stringify(ENVELOPE_V2, null, 2)}\n`);

  const index: Record<string, { lane: string; description: string; schema: string }> = {};
  for (const [type, el] of Object.entries(ELEMENTS_V2)) {
    const file = `${type}.schema.json`;
    const doc = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $id: file,
      title: type,
      description: el.description,
      ...el.schema,
    };
    files.set(file, `${JSON.stringify(doc, null, 2)}\n`);
    index[type] = { lane: el.lane, description: el.description, schema: file };
  }
  files.set(
    'index.json',
    `${JSON.stringify({ v: 1, stream: 'in-the-loop', version: 2, schema: 'in-the-loop@2', elements: index }, null, 2)}\n`,
  );

  const inventory: Record<string, { bytes: number; sha256: string }> = {};
  for (const name of [...files.keys()].sort()) {
    const text = files.get(name)!;
    writeFileSync(join(dir, name), text, 'utf8');
    const buf = Buffer.from(text, 'utf8');
    inventory[name] = { bytes: buf.length, sha256: sha256(buf) };
  }

  const bundleSha256 = sha256(
    Object.entries(inventory)
      .map(([name, info]) => `${info.sha256}  ${name}\n`)
      .join(''),
  );
  const digestsDoc = {
    v: 1,
    stream: 'in-the-loop',
    schema: 'in-the-loop@2',
    envelopeVersion: 1,
    bundleSha256,
    files: inventory,
  };
  writeFileSync(join(dir, 'digests.json'), `${JSON.stringify(digestsDoc, null, 2)}\n`, 'utf8');

  // Published synthetic interoperability byte example for A and C to pin.
  const vecDir = join(dir, 'vectors');
  mkdirSync(vecDir, { recursive: true });
  const interopLine =
    '{"at":"2026-12-09T13:27:31.237Z","data":{"commits":2,"date":"2026-12-09","traced":1},"key":"2026-12-09","seq":4,"source":{"sha":"1111111111111111111111111111111111111111"},"stream":"in-the-loop","type":"commit-day","v":1}\n';
  writeFileSync(join(vecDir, 'commit-day-interop.ndjson'), interopLine, 'utf8');
  writeFileSync(
    join(vecDir, 'README.json'),
    `${JSON.stringify(
      {
        schema: 'in-the-loop@2',
        bundleSha256,
        interopRecordLine: {
          file: 'commit-day-interop.ndjson',
          bytes: Buffer.byteLength(interopLine, 'utf8'),
          sha256: sha256(interopLine),
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  console.log(`wrote ${files.size} v2 schema files + digests.json + vectors (bundleSha256=${bundleSha256}) to ${dir}`);
}
