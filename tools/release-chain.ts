/** Private release input. Always start at an actual snapshot and require a separately selected cutoff. */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  applyEvents, parseNdjson, STREAM_SCHEMAS, StreamValidator, validateBatchManifest,
  type Envelope, type RawState,
} from '../packages/contract/src/index.ts';

const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export interface Boundary { epoch: string; through: number; batchId: string; sourceSha: string }

function file(name: string) {
  if (realpathSync(name) !== name || !lstatSync(name).isFile()) throw new Error('Unexpected release file');
  return readFileSync(name);
}

export async function loadChain(directory: string, boundary: Boundary) {
  const root = resolve(directory);
  if (!/^[0-9a-f]{32}$/.test(boundary.epoch) || !Number.isSafeInteger(boundary.through) ||
      boundary.through < 1 || !/^[0-9a-f]{64}$/.test(boundary.batchId) ||
      !/^[0-9a-f]{40}$/.test(boundary.sourceSha)) throw new Error('Incomplete expected records boundary');
  const batches = readdirSync(root).map((id) => {
    if (!/^[0-9a-f]{64}$/.test(id)) throw new Error('Unexpected records directory entry');
    const raw = file(join(root, id, 'manifest.json'));
    if (id !== hash(raw) || raw.at(-1) !== 10) throw new Error('Invalid manifest digest or encoding');
    const parsed = validateBatchManifest(JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(raw)), {
      expectedLane: 'records', expectedStream: 'in-the-loop', expectedSchema: 'in-the-loop@2',
      expectedEpoch: boundary.epoch,
    });
    if (!parsed.ok) throw new Error('Manifest refused: ' + parsed.problems.join(', '));
    return { id, manifest: parsed.manifest };
  }).sort((a, b) => a.manifest.from - b.manifest.from);
  const last = batches.at(-1);
  if (!last || last.id !== boundary.batchId || last.manifest.to !== boundary.through ||
      last.manifest.source.sha !== boundary.sourceSha) throw new Error('Wrong or missing terminal batch');
  const validator = new StreamValidator(STREAM_SCHEMAS['in-the-loop@2']!);
  const state: RawState = new Map();
  let seq = 0;
  let previous: string | null = null;
  const digest = createHash('sha256');
  for (const { id, manifest: m } of batches) {
    if (m.from !== seq + 1 || m.previous !== previous || m.kind !== (previous ? 'changes' : 'snapshot')) {
      throw new Error('Missing snapshot, gap or wrong predecessor in records chain');
    }
    let prior: Buffer | null = null;
    for (const segment of m.segments) {
      const bytes = file(join(root, id, segment.path));
      const checked = await validator.prepareForStorage(bytes, {
        expectedLane: 'records', expectedType: segment.path.split('/')[2], expectedSourceSha: m.source.sha,
        expectedFrom: segment.from, expectedTo: segment.to, expectedCount: segment.count,
        expectedBytes: segment.bytes, expectedSha256: segment.sha256, stripDevOnly: true,
      });
      if (!checked.ok) throw new Error('Invalid records segment ' + segment.path + ': ' + checked.problems.join(', '));
      const events = parseNdjson(checked.storedNdjson) as Envelope[];
      for (const e of events) {
        const key = Buffer.from(e.type + '\0' + e.key);
        if (prior && Buffer.compare(prior, key) >= 0) throw new Error('Duplicate or unordered batch key');
        if (e.deleted && (m.kind === 'snapshot' || m.coverage?.[e.type as keyof typeof m.coverage] !== 'complete')) {
          throw new Error('Unexpected deletion without complete evidence');
        }
        prior = key;
      }
      applyEvents(state, events);
    }
    digest.update(id + '\n');
    previous = id;
    seq = m.to;
  }
  return {
    state, seq, sha: boundary.sourceSha, at: last.manifest.source.at, epoch: boundary.epoch,
    coverage: last.manifest.coverage!, batches: batches.length, batchId: last.id, inputDigest: digest.digest('hex'),
  };
}
