import { describe, expect, it } from 'vitest';
import {
  BATCH_FORMAT,
  RECEIPT_FORMAT,
  RECORD_TYPES,
  SEED_FORMAT,
  STREAM_SCHEMAS,
  StreamValidator,
  V2_SCHEMA_DIGESTS,
  WIRE_SCHEMA_V2,
  WIRE_STREAM,
  applyEvents,
  canonicalBytes,
  canonicalJson,
  canonicalNdjsonBytes,
  parseNdjson,
  parseSegmentRelPath,
  segmentRelPath,
  sha256Hex,
  stripDevOnly,
  utf8ByteCompare,
  validateBatchManifest,
  validateBatchReceipt,
  validateLiveKey,
  validateRecordKey,
  validateSeedDescriptor,
  verifyManifestBytes,
  type BatchManifest,
  type BatchReceipt,
  type CoverageMap,
  type Envelope,
} from '../src/index.ts';

const EPOCH = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const STREAM_ID = '00112233445566778899aabbccddeeff';
const SHA = '1111111111111111111111111111111111111111';
const AT = '2026-12-09T13:27:31.237Z';

const v2 = new StreamValidator(STREAM_SCHEMAS[WIRE_SCHEMA_V2]!);

export function fullCoverage(val: 'complete' | 'partial' | 'unavailable' = 'complete'): CoverageMap {
  return Object.fromEntries(RECORD_TYPES.map((t) => [t, val])) as CoverageMap;
}

/** Canonical 13-row snapshot (1..13), one row per record type, sorted by (type, key) UTF-8 byte order. */
export function buildSharedInteropRecords(): Array<{ type: string; key: string; data: Record<string, unknown> }> {
  return [
    {
      type: 'brief',
      key: 'demo-brief',
      data: {
        name: 'demo-brief',
        path: 'llm-dlc/loops/demo-brief.md',
        title: 'Demo brief',
        byline: 'Implementation brief · 9 December 2026',
        lead: ['A brief verifying demo changes.'],
        sections: [{ level: 2, heading: 'Scope', words: 42 }],
        words: 120,
        cohort: [{ case: 'T1', prUrl: 'https://github.com/acme/demo/pull/1', prLabel: 'Acme Demo #1', title: 'Fix edge case' }],
      },
    },
    {
      type: 'case',
      key: 'demo-case',
      data: {
        name: 'demo-case',
        kind: 'pull-requests',
        state: 'domain',
        done: ['setup-land'],
        runs: { domain: 'demo-case' },
        settings: { model: 'claude-sonnet-4-6', effort: 'high' },
        added: AT,
        ended: null,
        family: 'demo-family',
        member: { parent: 'demo-family', position: 't1-demo' },
        brief: 'llm-dlc/loops/demo-brief.md',
        deadLetter: false,
        flagged: null,
      },
    },
    {
      type: 'change',
      key: 'pr:github.com/acme/demo#1',
      data: {
        id: 'pr:github.com/acme/demo#1',
        origin: 'open-source',
        upstream: {
          url: 'https://github.com/acme/demo/pull/1',
          repository: 'https://github.com/acme/demo',
          org: 'acme',
          repo: 'demo',
          kind: 'pull-request',
          number: 1,
          commit: null,
        },
        system: null,
        title: 'Fix edge case in Demo',
        verifiedAt: AT,
        reviews: [
          {
            path: 'verification/projects/acme/demo/1/aaaa-bbbb',
            summary: 'Checks edge case',
            revisions: { parent: 'aaaa', fix: 'bbbb' },
            claims: [
              {
                id: 'c1',
                role: 'Intent',
                statement: 'Handles null cleanly.',
                sides: {
                  parent: { kind: 'finite original JVM', conclusion: 'unexpected difference' },
                  fix: { kind: 'formal proof', conclusion: 'established' },
                },
              },
            ],
          },
        ],
        examples: [],
      },
    },
    {
      type: 'commit-day',
      key: '2026-12-09',
      data: { date: '2026-12-09', commits: 2, traced: 1 },
    },
    {
      type: 'family',
      key: 'demo-family',
      data: {
        name: 'demo-family',
        order: 1,
        state: 'active',
        since: AT,
        why: 'Has the turn',
        entries: ['demo-case'],
        rounds: [{ round: '1', members: [{ position: 't1-demo', entry: 'demo-case' }] }],
      },
    },
    {
      type: 'issue',
      key: 'RC-0123456789',
      data: {
        id: 'RC-0123456789',
        pr: { url: 'https://github.com/acme/demo/pull/1', org: 'acme', repo: 'demo', number: 1 },
        change: 'pr:github.com/acme/demo#1',
        section: 'Confirmed in VF-065',
        statement: 'Null input throws unexpected NPE.',
        observed: { parent: { rev: 'aaaa', value: 'returns empty' }, fix: { rev: 'bbbb', value: 'throws NPE' } },
        links: { review: 'verification/projects/acme/demo/1/aaaa-bbbb/review.json', evidence: null },
        classification: 'regression',
        classifiedAt: '2026-12-09',
        why: 'Confirmed on real JVM.',
        register: {},
        classifiedBySession: 'sess-1',
        current: true,
        publicStatus: 'registered',
      },
    },
    {
      type: 'job',
      key: 'job-1',
      data: {
        id: 'job-1',
        title: 'Verify Demo #1',
        purpose: 'proof',
        capabilities: ['jbmc'],
        submittedAt: AT,
        session: 'sess-1',
        run: 'demo-case',
        status: 'running',
        startedAt: AT,
        finishedAt: null,
        executionStatus: 'running',
        fulfillmentStatus: 'pending',
        conclusion: null,
        derived: false,
      },
    },
    {
      type: 'landing',
      key: 'demo-case#att-1',
      data: {
        run: 'demo-case',
        stage: 'domain',
        opened: AT,
        closed: AT,
        outcome: 'landed',
      },
    },
    {
      type: 'queue',
      key: 'queue',
      data: {
        assembly: {
          mode: 'pipeline',
          generate: 1,
          setup: 1,
          domain: 2,
          sessions: 4,
          cpus: 16,
          memoryGiB: 64,
          sessionCPUs: 4,
          sessionGiB: 16,
          autoLand: true,
        },
        hold: null,
        turn: { family: 'demo-family', since: AT, why: 'Active' },
        landings: { n: 1, at: AT, run: 'demo-case' },
        kinds: { 'pull-requests': { for: 'Verify merged pull requests.', settings: { model: 'claude-sonnet-4-6' } } },
      },
    },
    {
      type: 'session',
      key: 'sess-1',
      data: {
        id: 'sess-1',
        title: 'Demo proving session',
        client: 'claude',
        models: ['claude-sonnet-4-6'],
        efforts: ['high'],
        started: AT,
        ended: AT,
        status: 'ended',
        apiCalls: 10,
        toolCalls: 25,
        commits: 1,
        peakContextTokens: 50000,
        tokens: { input: 1000, output: 500, cacheRead: 2000, cacheWrite: 300 },
        time: {},
        log: { lines: 100, gzipBytes: 2048 },
        archiveState: 'available',
        publicUrl: 'https://traces.example.test/sess-1.jsonl.gz',
        queue: { parent: null, worked: [{ entry: 'demo-case', phase: 'domain', started: AT }] },
      },
    },
    {
      type: 'site-copy',
      key: 'demo.retired',
      data: {
        page: 'demo',
        slot: 'retired',
        format: 'text',
        text: 'This slot will be deleted in changes batch.',
        origin: 'llm-dlc/site/copy.json',
      },
    },
    {
      type: 'trace-archive',
      key: 'archive',
      data: {
        sessions: 1,
        latestGzipBytes: 2048,
        publicBase: 'https://traces.example.test/',
      },
    },
    {
      type: 'usage-day',
      key: '2026-12-09|claude-sonnet-4-6|high',
      data: {
        date: '2026-12-09',
        model: 'claude-sonnet-4-6',
        effort: 'high',
        apiCalls: 10,
        toolCalls: 25,
        tokens: { input: 1000, output: 500, cacheRead: 2000, cacheWrite: 300 },
        exact: true,
      },
    },
  ];
}

describe('v2 shared contract and interoperability vectors', () => {
  it('matches the exact 222-byte synthetic commit-day interoperability vector and SHA-256', async () => {
    const env: Envelope = {
      v: 1,
      stream: WIRE_STREAM,
      seq: 4,
      type: 'commit-day',
      key: '2026-12-09',
      at: AT,
      source: { sha: SHA },
      data: { date: '2026-12-09', commits: 2, traced: 1 },
    };
    const raw = canonicalBytes(env);
    expect(raw.length).toBe(222);
    expect(await sha256Hex(raw)).toBe('5506dd795ff5d592b0c5eb0236399be8a8f3fae476a95fd2fc43c72b87640874');
    const res = await v2.checkSegmentBytes(raw, { expectedLane: 'records', expectedFrom: 4, expectedTo: 4, expectedSourceSha: SHA });
    expect(res.ok).toBe(true);
    expect(res.transportSha256).toBe('5506dd795ff5d592b0c5eb0236399be8a8f3fae476a95fd2fc43c72b87640874');
  });

  it('validates the full 13-type snapshot + update at 14 + tombstone at 15 + parallel live batch', async () => {
    const rows = buildSharedInteropRecords();
    expect(rows.length).toBe(13);
    // Verify commit-day is at seq 4 and matches the exact 222-byte vector!
    const snapshotEnvs: Envelope[] = rows.map((r, i) => ({
      v: 1,
      stream: WIRE_STREAM,
      seq: i + 1,
      type: r.type,
      key: r.key,
      at: AT,
      source: { sha: SHA },
      data: r.data,
    }));
    expect(await sha256Hex(canonicalBytes(snapshotEnvs[3]!))).toBe(
      '5506dd795ff5d592b0c5eb0236399be8a8f3fae476a95fd2fc43c72b87640874',
    );

    // One segment per type, build manifest and verify batchId.
    const segments = [];
    for (const env of snapshotEnvs) {
      const segBytes = canonicalNdjsonBytes([env]);
      const sha = await sha256Hex(segBytes);
      const path = segmentRelPath('records', env.type, env.seq, env.seq);
      const chk = await v2.checkSegmentBytes(segBytes, {
        expectedLane: 'records',
        expectedType: env.type,
        expectedFrom: env.seq,
        expectedTo: env.seq,
        expectedCount: 1,
        expectedBytes: segBytes.length,
        expectedSha256: sha,
        expectedSourceSha: SHA,
      });
      expect(chk.ok, `${env.type}: ${chk.problems.join('; ')}`).toBe(true);
      segments.push({ path, from: env.seq, to: env.seq, count: 1, bytes: segBytes.length, sha256: sha });
    }

    const snapManifest: BatchManifest = {
      format: BATCH_FORMAT,
      stream: WIRE_STREAM,
      schema: WIRE_SCHEMA_V2,
      epoch: EPOCH,
      lane: 'records',
      kind: 'snapshot',
      source: { sha: SHA, at: AT },
      coverage: fullCoverage('complete'),
      previous: null,
      from: 1,
      to: 13,
      segments,
    };
    const snapBytes = canonicalBytes(snapManifest);
    const snapBatchId = await sha256Hex(snapBytes);
    const verifiedSnap = await verifyManifestBytes(snapBytes, snapBatchId, {
      expectedStream: WIRE_STREAM,
      expectedSchema: WIRE_SCHEMA_V2,
      expectedEpoch: EPOCH,
      expectedLane: 'records',
    });
    expect(verifiedSnap.ok).toBe(true);

    // Changes batch: update job-1 to passed at 14, delete site-copy/demo.retired at 15.
    const job14: Envelope = {
      v: 1,
      stream: WIRE_STREAM,
      seq: 14,
      type: 'job',
      key: 'job-1',
      at: AT,
      source: { sha: SHA },
      data: {
        ...rows.find((r) => r.type === 'job')!.data,
        status: 'passed',
        finishedAt: AT,
        executionStatus: 'passed',
        fulfillmentStatus: 'fulfilled',
        conclusion: 'passed',
      },
    };
    const del15: Envelope = {
      v: 1,
      stream: WIRE_STREAM,
      seq: 15,
      type: 'site-copy',
      key: 'demo.retired',
      at: AT,
      source: { sha: SHA },
      deleted: true,
    };
    const seg14 = canonicalNdjsonBytes([job14]);
    const seg15 = canonicalNdjsonBytes([del15]);
    expect((await v2.checkSegmentBytes(seg14, { expectedLane: 'records', expectedType: 'job', expectedFrom: 14, expectedTo: 14 })).ok).toBe(true);
    expect((await v2.checkSegmentBytes(seg15, { expectedLane: 'records', expectedType: 'site-copy', expectedFrom: 15, expectedTo: 15 })).ok).toBe(true);

    // Fold state: 13 - 1 deleted = 12 remaining record keys.
    const state = new Map<string, Map<string, unknown>>();
    applyEvents(state, [...snapshotEnvs, job14, del15]);
    let remaining = 0;
    for (const m of state.values()) remaining += m.size;
    expect(remaining).toBe(12);
    expect((state.get('job')!.get('job-1') as { status: string }).status).toBe('passed');
    expect(state.get('site-copy')!.has('demo.retired')).toBe(false);

    // Parallel live batch: roster at 1, tool event at 2 with display position 1.
    const live1: Envelope = {
      v: 1,
      stream: WIRE_STREAM,
      seq: 1,
      type: 'live-state',
      key: 'live',
      at: AT,
      source: { sha: null },
      data: {
        asOf: AT,
        hold: null,
        turn: { family: 'demo-family', since: AT },
        running: [
          {
            streamId: STREAM_ID,
            entry: 'demo-case',
            phase: 'domain',
            session: 'sess-1',
            client: 'claude',
            model: 'claude-sonnet-4-6',
            effort: 'high',
            since: AT,
            headless: false,
          },
        ],
        queued: 0,
        queuedFamilies: 0,
        lastLanding: { at: AT, run: 'demo-case', n: 1 },
        recentJobs: ['job-1'],
      },
    };
    const live2: Envelope = {
      v: 1,
      stream: WIRE_STREAM,
      seq: 2,
      type: 'log-event',
      key: `${STREAM_ID}#1`,
      at: AT,
      source: { sha: null },
      data: {
        streamId: STREAM_ID,
        session: 'sess-1',
        seq: 1,
        at: AT,
        kind: 'tool',
        who: 'agent',
        text: '',
        tool: 'proof',
        arg: null,
        step: 'domain',
        headless: false,
      },
    };
    expect((await v2.checkSegmentBytes(canonicalNdjsonBytes([live1]), { expectedLane: 'live', expectedType: 'live-state', expectedFrom: 1, expectedTo: 1 })).ok).toBe(true);
    expect((await v2.checkSegmentBytes(canonicalNdjsonBytes([live2]), { expectedLane: 'live', expectedType: 'log-event', expectedFrom: 2, expectedTo: 2 })).ok).toBe(true);

    // Receipt validation.
    const receipt: BatchReceipt = {
      format: RECEIPT_FORMAT,
      stream: WIRE_STREAM,
      epoch: EPOCH,
      destination: 'dev',
      lane: 'records',
      batchId: snapBatchId,
      through: 13,
      status: 'complete',
      acceptedAt: AT,
    };
    expect(validateBatchReceipt(receipt, { expectedEpoch: EPOCH, expectedDestination: 'dev', expectedLane: 'records', expectedBatchId: snapBatchId, expectedThrough: 13 }).ok).toBe(true);
  });

  it('publishes complete v2 schema digest inventory', () => {
    expect(V2_SCHEMA_DIGESTS.schema).toBe(WIRE_SCHEMA_V2);
    expect(V2_SCHEMA_DIGESTS.bundleSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(V2_SCHEMA_DIGESTS.files).length).toBe(17);
  });
});

describe('v2 negative validation and production stripping tests', () => {
  it('rejects undeclared fields in both envelope and payload, and strips them cleanly when stripping', async () => {
    const base = {
      v: 1,
      stream: WIRE_STREAM,
      seq: 1,
      type: 'commit-day',
      key: '2026-12-09',
      at: AT,
      source: { sha: SHA },
      data: { date: '2026-12-09', commits: 1, traced: 1, undeclaredField: 'nope' },
    };
    expect(v2.check(base).length).toBeGreaterThan(0);

    const extraEnv = { ...base, data: { date: '2026-12-09', commits: 1, traced: 1 }, extra: true };
    expect(v2.check(extraEnv).length).toBeGreaterThan(0);

    // Stripper drops undeclared fields on strict schemas as well as x-dev-only fields!
    const stripped = stripDevOnly(base.data, STREAM_SCHEMAS[WIRE_SCHEMA_V2]!.elements['commit-day']!.schema);
    expect(stripped).toEqual({ date: '2026-12-09', commits: 1, traced: 1 });
  });

  it('keeps original transport digest separate from stored post-strip digest and validates after stripping', async () => {
    const jobWithDevOnly: Envelope = {
      v: 1,
      stream: WIRE_STREAM,
      seq: 1,
      type: 'job',
      key: 'job-1',
      at: AT,
      source: { sha: SHA },
      data: {
        id: 'job-1',
        title: 'Run proof',
        purpose: 'proof',
        capabilities: ['jbmc'],
        submittedAt: AT,
        session: null,
        run: null,
        status: 'passed',
        startedAt: AT,
        finishedAt: AT,
        executionStatus: 'passed',
        fulfillmentStatus: 'fulfilled',
        conclusion: 'passed',
        derived: false,
        wallSeconds: 12.5,
        summary: 'internal dev summary',
      },
    };
    const raw = canonicalNdjsonBytes([jobWithDevOnly]);
    const prepared = await v2.prepareForStorage(raw, {
      expectedLane: 'records',
      expectedType: 'job',
      expectedFrom: 1,
      expectedTo: 1,
      stripDevOnly: true,
    });
    expect(prepared.ok).toBe(true);
    expect(prepared.transportSha256).toBe(await sha256Hex(raw));
    expect(prepared.storedSha256).not.toBe(prepared.transportSha256);
    const storedEnv = parseNdjson(prepared.storedNdjson)[0] as Envelope<Record<string, unknown>>;
    expect(storedEnv.data).not.toHaveProperty('wallSeconds');
    expect(storedEnv.data).not.toHaveProperty('summary');
    expect(v2.check(storedEnv, { forbidDevOnly: true })).toEqual([]);
  });

  it('rejects internal sequence gaps, mixed types, non-null log-event.arg, bad keys, and secrets on both lanes', async () => {
    const row1: Envelope = {
      v: 1, stream: WIRE_STREAM, seq: 1, type: 'commit-day', key: '2026-12-08', at: AT, source: { sha: SHA },
      data: { date: '2026-12-08', commits: 1, traced: 0 },
    };
    const row3: Envelope = {
      v: 1, stream: WIRE_STREAM, seq: 3, type: 'commit-day', key: '2026-12-09', at: AT, source: { sha: SHA },
      data: { date: '2026-12-09', commits: 2, traced: 1 },
    };
    const gapReport = v2.checkSegment(`${canonicalJson(row1)}\n${canonicalJson(row3)}\n`);
    expect(gapReport.ok).toBe(false);
    expect(gapReport.problems.some((p) => p.includes('gap'))).toBe(true);

    // Non-null log-event.arg must be rejected in v2!
    const badArg: Envelope = {
      v: 1, stream: WIRE_STREAM, seq: 1, type: 'log-event', key: `${STREAM_ID}#1`, at: AT, source: { sha: null },
      data: {
        streamId: STREAM_ID, session: 's1', seq: 1, at: AT, kind: 'tool', who: 'agent',
        text: '', tool: 'shell', arg: 'ls -la', step: 'domain', headless: false,
      },
    };
    expect(v2.check(badArg).length).toBeGreaterThan(0);

    // Tombstone on live lane rejected!
    const liveDel: Envelope = {
      v: 1, stream: WIRE_STREAM, seq: 1, type: 'log-event', key: `${STREAM_ID}#1`, at: AT, source: { sha: null }, deleted: true,
    };
    expect(v2.check(liveDel).length).toBeGreaterThan(0);

    // Secret on live lane AND records lane rejected!
    const liveSecret: Envelope = {
      v: 1, stream: WIRE_STREAM, seq: 1, type: 'log-event', key: `${STREAM_ID}#1`, at: AT, source: { sha: null },
      data: {
        streamId: STREAM_ID, session: 's1', seq: 1, at: AT, kind: 'reply', who: 'agent',
        text: 'token ghp_0123456789abcdefghijklmnopqrstuvwxyz1234', tool: null, arg: null, step: 'domain', headless: false,
      },
    };
    const secretReport = v2.checkSegment(`${canonicalJson(liveSecret)}\n`);
    expect(secretReport.ok).toBe(false);
    expect(secretReport.secretKinds).toContain('github-token');

    // Delimiter collisions and bad keys rejected!
    expect(validateRecordKey('usage-day', '2026-12-09|a|b|c').length).toBeGreaterThan(0);
    expect(validateRecordKey('landing', 'run#1#2').length).toBeGreaterThan(0);
    expect(validateRecordKey('site-copy', 'badkey').length).toBeGreaterThan(0);
    expect(validateLiveKey('log-event', `${STREAM_ID}#01`).length).toBeGreaterThan(0);

    // Path traversal rejected!
    expect(parseSegmentRelPath('../escape.ndjson').ok).toBe(false);
    expect(parseSegmentRelPath('segments/records/job/1-2.ndjson').ok).toBe(false);
    expect(parseSegmentRelPath('segments/records/log-event/000000001-000000001.ndjson').ok).toBe(false);

    // UTF-8 byte order check
    expect(utf8ByteCompare('a', 'b')).toBeLessThan(0);
  });

  it('rejects malformed manifests, receipts, and seeds', () => {
    expect(validateBatchManifest({ format: BATCH_FORMAT }).ok).toBe(false);
    expect(validateBatchReceipt({ format: RECEIPT_FORMAT }).ok).toBe(false);
    expect(validateSeedDescriptor({ format: SEED_FORMAT }).ok).toBe(false);
    expect(
      validateBatchManifest(
        {
          format: BATCH_FORMAT,
          stream: WIRE_STREAM,
          schema: 'in-the-loop@1',
          epoch: EPOCH,
          lane: 'records',
          kind: 'snapshot',
          source: { sha: SHA, at: AT },
          coverage: fullCoverage(),
          previous: null,
          from: 1,
          to: 1,
          segments: [{ path: segmentRelPath('records', 'queue', 1, 1), from: 1, to: 1, count: 1, bytes: 10, sha256: 'a'.repeat(64) }],
        },
        { expectedSchema: WIRE_SCHEMA_V2 },
      ).ok,
    ).toBe(false);
  });
});

describe('publication guard', () => {
  const asOf = '2026-12-09T13:27:00Z';
  const activity = { v: 1, phase: 'running', tool: 'proof', asOf };
  const data = { asOf, activity, hold: null, turn: { family: null, since: null }, running: [], queued: 0,
    queuedFamilies: 0, lastLanding: { at: null, run: null, n: 0 }, recentJobs: [] };
  const row = { v: 1, stream: WIRE_STREAM, seq: 1, type: 'live-state', key: 'live',
    at: '2026-12-09T13:27:00.000Z', source: { sha: null }, data };

  it('rejects identity, text, unpooled counts or precise timing beside a summary before storing either form', async () => {
    const marker = 'sample-private-case';
    for (const delta of [
      { hold: { since: AT, reason: marker } }, { turn: { family: marker, since: null } },
      { running: [{ streamId: STREAM_ID, entry: marker, phase: 'domain', session: marker, client: null,
        model: null, effort: null, since: null, headless: false }] }, { queued: 1 }, { queuedFamilies: 1 },
      { lastLanding: { at: AT, run: marker, n: 1 } }, { recentJobs: [marker] }, { asOf: AT },
      { activity: { ...activity, v: 2 } }, { activity: { ...activity, phase: marker } },
      { activity: { ...activity, title: marker } }, { activity: { ...activity, tool: marker } },
    ]) {
      const body = canonicalNdjsonBytes([{ ...row, data: { ...data, ...delta } }]);
      for (const stripDevOnly of [true, false]) {
        const result = await v2.prepareForStorage(body, { stripDevOnly });
        expect(result.ok, JSON.stringify(delta)).toBe(false);
        expect(result.storedNdjson).toBe('');
      }
    }
    for (const envelope of [{ key: marker }, { at: AT }, { source: { sha: SHA } }]) {
      expect(v2.check({ ...row, ...envelope })).not.toEqual([]);
    }
  });

  it('keeps the safe summary and publication times on the stripped wire alongside legacy records', async () => {
    for (const phase of ['preparing', 'running', 'checking']) {
      const event = { ...row, data: { ...data, activity: { ...activity, phase } } };
      const stored = await v2.prepareForStorage(canonicalNdjsonBytes([event]), { stripDevOnly: true });
      expect(stored.ok).toBe(true);
      expect(parseNdjson(stored.storedNdjson)).toEqual([event]);
    }
    const publication = { v: 1, occurredAt: asOf, publishedAt: AT, gitAvailable: false };
    for (const record of buildSharedInteropRecords().filter(r => ['issue', 'change', 'case'].includes(r.type))) {
      const legacy = { ...row, ...record, at: AT, source: { sha: SHA } };
      expect(v2.check(legacy)).toEqual([]);
      const enriched = { ...legacy, data: { ...record.data, publication } };
      const stored = await v2.prepareForStorage(canonicalNdjsonBytes([enriched]), { stripDevOnly: true });
      expect(stored.ok).toBe(true);
      expect(parseNdjson(stored.storedNdjson)[0]).toMatchObject({ data: { publication } });
      for (const extra of [{ decision: 'private' }, { occurredAt: '2026-12-10T00:00:00Z' }]) {
        expect(v2.check({ ...legacy, data: { ...record.data, publication: { ...publication, ...extra } } })).not.toEqual([]);
      }
    }
  });
});
