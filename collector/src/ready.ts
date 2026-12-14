/**
 * Ready-directory collector (v2):
 *  - Reads ONLY ready directories under <outbox>/<epoch>/ready/<lane>/<batchId>/ and NEVER modifies them.
 *  - Writes atomic receipts under <outbox>/<epoch>/receipts/<destination>/<lane>/<batchId>.json
 *    after durable server acceptance of the entire batch. A destination regression also latches a hold in that directory.
 *  - Runs independent supervised records and live loops with fs.watch wakeups + periodic rescan,
 *    draining all queued work before sleeping. A failure in one lane never exits the other.
 */
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  watch,
  writeSync,
  type FSWatcher,
} from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import {
  WIRE_SCHEMA_V2,
  canonicalBytes,
  isHex32,
  isHex64,
  isSlug,
  parseSegmentRelPath,
  sha256Hex,
  validateBatchReceipt,
  verifyManifestBytes,
  type BatchManifest,
  type BatchReceipt,
  type Lane,
  type V2HighWater,
} from '../../packages/contract/src/index.ts';
import { IngestClient, TransientError, sleep } from '../client.ts';

export class PermanentLaneError extends Error {
  readonly lane: Lane;
  readonly status?: number;
  constructor(lane: Lane, message: string, status?: number) {
    super(`[${lane}] ${message}`);
    this.name = 'PermanentLaneError';
    this.lane = lane;
    this.status = status;
  }
}

export interface ReadyBatch {
  batchId: string;
  dir: string;
  manifestBytes: Uint8Array;
  manifest: BatchManifest;
}

export interface ReadyCollectorOptions {
  outboxRoot: string;
  epoch: string;
  destination: string;
  tenant: string;
  schema?: string;
  client: IngestClient;
  lanes?: Lane[];
  recordsRescanMs?: number;
  liveRescanMs?: number;
  signal?: AbortSignal;
  log?: (...a: unknown[]) => void;
  onLaneError?: (lane: Lane, err: Error, permanent: boolean) => void;
  onBatchAcked?: (lane: Lane, receipt: BatchReceipt, latencyMs: number) => void;
}

export interface DrainLaneResult {
  lane: Lane;
  committed: number;
  recoveredReceipts: number;
  skippedAlreadyReceipted: number;
  highWater: V2HighWater;
  /** Non-fatal waiting reason (e.g. gap waiting for earlier batch not yet in ready/). */
  waitingReason?: string;
}

function assertNotSymlink(path: string, label = path): void {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) {
    throw new Error(`symlink rejected at ${label}`);
  }
}

function assertSafeDir(path: string, label = path): void {
  assertNotSymlink(path, label);
  if (!lstatSync(path).isDirectory()) {
    throw new Error(`expected directory at ${label}`);
  }
}

function safeSegmentFile(batchDir: string, rel: string): string {
  const parsed = parseSegmentRelPath(rel);
  if (!parsed.ok) throw new Error(parsed.error);
  const base = resolve(batchDir);
  let cur = base;
  for (const part of rel.split('/')) {
    cur = join(cur, part);
    if (!existsSync(cur)) throw new Error(`missing segment file ${rel}`);
    assertNotSymlink(cur, rel);
  }
  const resolved = resolve(cur);
  if (!resolved.startsWith(base + sep)) {
    throw new Error(`segment path escapes batch directory: ${rel}`);
  }
  if (!lstatSync(resolved).isFile()) {
    throw new Error(`segment is not a regular file: ${rel}`);
  }
  return resolved;
}

function fsyncDirBestEffort(dir: string): void {
  try {
    const fd = openSync(dir, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Some filesystems do not support fsync on directory fds; ignore.
  }
}

/** Atomically write R/receipts/<destination>/<lane>/<batchId>.json via temp file + fsync + rename. */
export function writeReceiptAtomic(receiptsDir: string, receipt: BatchReceipt): string {
  const check = validateBatchReceipt(receipt);
  if (!check.ok) throw new Error(`refusing to write invalid receipt: ${check.problems.join('; ')}`);

  mkdirSync(receiptsDir, { recursive: true });
  assertSafeDir(receiptsDir, 'receiptsDir');
  const target = join(receiptsDir, `${receipt.batchId}.json`);
  const payload = canonicalBytes(receipt);

  if (existsSync(target)) {
    assertNotSymlink(target, target);
    const existingBytes = readFileSync(target);
    if (Buffer.compare(existingBytes, payload) === 0) return target;
    throw new Error(`conflicting local receipt already exists at ${target}`);
  }

  const tmp = join(receiptsDir, `.tmp-${receipt.batchId}.${process.pid}.${randomBytes(6).toString('hex')}`);
  const fd = openSync(tmp, 'wx', 0o644);
  try {
    let written = 0;
    while (written < payload.length) {
      written += writeSync(fd, payload, written, payload.length - written);
    }
    fsyncSync(fd);
  } catch (err) {
    closeSync(fd);
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
  closeSync(fd);
  try {
    renameSync(tmp, target);
    fsyncDirBestEffort(receiptsDir);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
  return target;
}

/** Check whether a verified local receipt already exists for batchId. */
export function readLocalReceipt(
  receiptsDir: string,
  expected: { stream: string; epoch: string; destination: string; lane: Lane; batchId: string; through: number },
): BatchReceipt | null {
  const target = join(receiptsDir, `${expected.batchId}.json`);
  if (!existsSync(target)) return null;
  assertNotSymlink(target, target);
  const raw = readFileSync(target, 'utf8');
  const parsed = JSON.parse(raw);
  const check = validateBatchReceipt(parsed, {
    expectedStream: expected.stream,
    expectedEpoch: expected.epoch,
    expectedDestination: expected.destination,
    expectedLane: expected.lane,
    expectedBatchId: expected.batchId,
    expectedThrough: expected.through,
  });
  if (!check.ok) {
    throw new Error(`corrupt or conflicting local receipt at ${target}: ${check.problems.join('; ')}`);
  }
  return check.receipt;
}

/** Scan R/ready/<lane>/ read-only and return verified ready batches sorted by manifest.from ascending. */
export async function scanReadyLane(params: {
  epochRoot: string;
  tenant: string;
  schema: string;
  epoch: string;
  lane: Lane;
}): Promise<ReadyBatch[]> {
  const readyLaneDir = join(params.epochRoot, 'ready', params.lane);
  if (!existsSync(readyLaneDir)) return [];
  assertSafeDir(params.epochRoot, 'epochRoot');
  assertSafeDir(join(params.epochRoot, 'ready'), 'ready');
  assertSafeDir(readyLaneDir, `ready/${params.lane}`);

  const batches: ReadyBatch[] = [];
  for (const name of readdirSync(readyLaneDir).sort()) {
    if (name.startsWith('.')) continue;
    const batchDir = join(readyLaneDir, name);
    assertNotSymlink(batchDir, `ready/${params.lane}/${name}`);
    if (!lstatSync(batchDir).isDirectory()) {
      throw new PermanentLaneError(params.lane, `unexpected non-directory in ready/${params.lane}: ${name}`);
    }
    if (!isHex64(name)) {
      throw new PermanentLaneError(params.lane, `invalid batchId folder name in ready/${params.lane}: ${name}`);
    }
    const manifestPath = join(batchDir, 'manifest.json');
    if (!existsSync(manifestPath)) {
      throw new PermanentLaneError(params.lane, `missing manifest.json in ready/${params.lane}/${name}`);
    }
    assertNotSymlink(manifestPath, `ready/${params.lane}/${name}/manifest.json`);
    const manifestBytes = new Uint8Array(readFileSync(manifestPath));
    const verified = await verifyManifestBytes(manifestBytes, name, {
      expectedStream: params.tenant,
      expectedSchema: params.schema,
      expectedEpoch: params.epoch,
      expectedLane: params.lane,
    });
    if (!verified.ok) {
      throw new PermanentLaneError(
        params.lane,
        `invalid manifest in ready/${params.lane}/${name}: ${verified.problems.join('; ')}`,
      );
    }
    batches.push({ batchId: name, dir: batchDir, manifestBytes, manifest: verified.manifest });
  }
  return batches.sort((a, b) => a.manifest.from - b.manifest.from || a.batchId.localeCompare(b.batchId));
}

// Receipts survive reclamation of ready batches. On restart, recover the highest
// acknowledgement from disk, then advance it only after our own durable writes.
const frontiers = new WeakMap<ReadyCollectorOptions, Map<string, BatchReceipt | null>>();

function localFrontier(opts: ReadyCollectorOptions, lane: Lane, dir: string): BatchReceipt | null {
  let known = frontiers.get(opts);
  if (!known) frontiers.set(opts, (known = new Map()));
  if (known.has(dir)) return known.get(dir)!;
  let latest: BatchReceipt | null = null;
  if (existsSync(dir)) {
    assertSafeDir(dir);
    for (const file of readdirSync(dir)) {
      if (file.startsWith('.') || !file.endsWith('.json')) continue;
      const id = file.slice(0, -5);
      const path = join(dir, file);
      assertNotSymlink(path);
      let value: unknown;
      try {
        value = JSON.parse(readFileSync(path, 'utf8'));
      } catch {
        throw new PermanentLaneError(lane, 'unreadable local receipt, verify destination before recovery');
      }
      const check = validateBatchReceipt(value, {
        expectedStream: opts.tenant, expectedEpoch: opts.epoch, expectedDestination: opts.destination,
        expectedLane: lane, expectedBatchId: id,
      });
      if (!check.ok) throw new PermanentLaneError(lane, 'invalid local receipt, verify destination before recovery');
      if (!latest || check.receipt.through > latest.through) latest = check.receipt;
    }
  }
  known.set(dir, latest);
  return latest;
}

/** Drain all eligible ready batches for one lane before returning. */
export async function drainReadyLane(opts: ReadyCollectorOptions, lane: Lane): Promise<DrainLaneResult> {
  const schema = opts.schema ?? WIRE_SCHEMA_V2;
  if (!isHex32(opts.epoch)) throw new PermanentLaneError(lane, `invalid epoch ${JSON.stringify(opts.epoch)}`);
  if (!isSlug(opts.destination)) throw new PermanentLaneError(lane, `invalid destination ${JSON.stringify(opts.destination)}`);

  const epochRoot = join(resolve(opts.outboxRoot), opts.epoch);
  const receiptsDir = join(epochRoot, 'receipts', opts.destination, lane);
  const log = opts.log ?? (() => {});

  // A collector stopping alone cannot stop the independent exporter reclaiming data.
  // Presence of the hold is authoritative even after either process restarts.
  const hold = join(receiptsDir, '.recovery-required');
  const regressed = () => {
    mkdirSync(receiptsDir, { recursive: true });
    assertSafeDir(receiptsDir);
    if (!existsSync(hold)) {
      const fd = openSync(hold, 'wx', 0o600);
      try { fsyncSync(fd); } finally { closeSync(fd); }
      fsyncDirBestEffort(receiptsDir);
    }
    return new PermanentLaneError(lane,
      'destination behind or inconsistent with local receipt, stop GC and verify the restored destination before explicit recovery', 409);
  };
  if (existsSync(hold)) throw regressed();
  let frontier = localFrontier(opts, lane, receiptsDir);
  const hwResp = await opts.client.v2HighWater(opts.epoch, lane, opts.destination, frontier?.batchId, opts.signal);
  if (hwResp.status === 403 || hwResp.status === 401 || hwResp.status === 400 || hwResp.status === 404) {
    throw new PermanentLaneError(lane, `high-water refused (HTTP ${hwResp.status}): ${hwResp.data.error ?? ''}`, hwResp.status);
  }
  if (hwResp.status !== 200) {
    throw new TransientError(`high-water HTTP ${hwResp.status}`, hwResp.status);
  }
  let hw: V2HighWater = hwResp.data;
  if (hw.tenant !== opts.tenant || hw.schema !== schema || hw.epoch !== opts.epoch || hw.destination !== opts.destination || hw.lane !== lane) {
    throw new PermanentLaneError(lane, `high-water identity mismatch (got ${hw.epoch}/${hw.destination}/${hw.lane})`);
  }

  if (frontier && (hw.complete < frontier.through || !hw.receipt ||
      Buffer.compare(canonicalBytes(frontier), canonicalBytes(hw.receipt)) !== 0 ||
      (lane === 'records' && hw.complete === frontier.through && hw.lastBatchId !== frontier.batchId))) {
    throw regressed();
  }
  function save(receipt: BatchReceipt): void {
    if (hw.complete < receipt.through) throw regressed();
    writeReceiptAtomic(receiptsDir, receipt);
    if (!frontier || receipt.through > frontier.through) {
      frontier = receipt;
      frontiers.get(opts)!.set(receiptsDir, receipt);
    }
  }

  let committed = 0;
  let recoveredReceipts = 0;
  let skippedAlreadyReceipted = 0;
  let waitingReason: string | undefined;

  // Loop until a full scan finds no more sendable batches (drain queued work before sleeping!).
  while (!opts.signal?.aborted) {
    const ready = await scanReadyLane({ epochRoot, tenant: opts.tenant, schema, epoch: opts.epoch, lane });
    let progressed = false;

    for (const batch of ready) {
      if (opts.signal?.aborted) break;
      const tStart = Date.now();
      const existingReceipt = readLocalReceipt(receiptsDir, {
        stream: opts.tenant,
        epoch: opts.epoch,
        destination: opts.destination,
        lane,
        batchId: batch.batchId,
        through: batch.manifest.to,
      });
      if (existingReceipt) {
        if (existingReceipt.through > hw.complete ||
            (lane === 'records' && existingReceipt.through === hw.complete && hw.lastBatchId !== batch.batchId)) throw regressed();
        skippedAlreadyReceipted += 1;
        continue;
      }

      // Case 1: Server already committed this range (e.g. lost ack before receipt write) -> recover exact prior receipt.
      if (batch.manifest.to <= hw.complete || batch.batchId === hw.lastBatchId) {
        const lookup = await opts.client.v2HighWater(opts.epoch, lane, opts.destination, batch.batchId, opts.signal);
        if (lookup.status !== 200) {
          throw new PermanentLaneError(lane, `receipt lookup failed (HTTP ${lookup.status}): ${lookup.data.error ?? ''}`, lookup.status);
        }
        hw = lookup.data;
        if (lookup.data.receipt) {
          const v = validateBatchReceipt(lookup.data.receipt, {
            expectedStream: opts.tenant,
            expectedEpoch: opts.epoch,
            expectedDestination: opts.destination,
            expectedLane: lane,
            expectedBatchId: batch.batchId,
            expectedThrough: batch.manifest.to,
          });
          if (!v.ok) {
            throw new PermanentLaneError(lane, `server returned invalid prior receipt: ${v.problems.join('; ')}`);
          }
          save(v.receipt);
          recoveredReceipts += 1;
          progressed = true;
          log(`${lane} ${batch.manifest.from}-${batch.manifest.to} (${batch.batchId.slice(0, 12)}) recovered prior receipt`);
          opts.onBatchAcked?.(lane, v.receipt, Date.now() - tStart);
          continue;
        }
        if (lane === 'records') {
          throw new PermanentLaneError(
            lane,
            `conflict: records batch ${batch.batchId} (${batch.manifest.from}-${batch.manifest.to}) is at/behind complete=${hw.complete} but server has no matching receipt`,
            409,
          );
        }
        // On live lane, an out-of-order older batch may still commit if its range doesn't overlap; otherwise server returns 409.
      }

      // Case 2: Records continuity checks before staging.
      if (lane === 'records') {
        if (batch.manifest.kind === 'snapshot') {
          if (hw.complete > 0) {
            throw new PermanentLaneError(lane, `snapshot batch ${batch.batchId} cannot apply after complete=${hw.complete}`, 409);
          }
        } else {
          if (batch.manifest.from > hw.complete + 1) {
            waitingReason = `waiting for records seq ${hw.complete + 1} (next ready batch starts at ${batch.manifest.from})`;
            break;
          }
          if (batch.manifest.from < hw.complete + 1) {
            throw new PermanentLaneError(
              lane,
              `records overlap/conflict: batch ${batch.batchId} starts at ${batch.manifest.from}, expected ${hw.complete + 1}`,
              409,
            );
          }
          if (hw.lastBatchId && batch.manifest.previous !== hw.lastBatchId) {
            throw new PermanentLaneError(
              lane,
              `predecessor mismatch on ${batch.batchId}: manifest.previous=${batch.manifest.previous}, server lastBatchId=${hw.lastBatchId}`,
              409,
            );
          }
        }
      }

      // Case 3: Verify all segment files locally, upload any unstaged segments, then commit manifest.
      const stagedSet = new Map(
        hw.acceptedRanges.map((r) => [`${r.batchId}:${r.from}-${r.to}`, r.transportSha256]),
      );

      for (const seg of batch.manifest.segments) {
        const parsedPath = parseSegmentRelPath(seg.path);
        if (!parsedPath.ok) throw new PermanentLaneError(lane, parsedPath.error);
        const absFile = safeSegmentFile(batch.dir, seg.path);
        const rawBytes = new Uint8Array(readFileSync(absFile));
        if (rawBytes.length !== seg.bytes) {
          throw new PermanentLaneError(
            lane,
            `${relative(epochRoot, absFile)} byte size ${rawBytes.length} != manifest ${seg.bytes}`,
          );
        }
        const actualSha = await sha256Hex(rawBytes);
        if (actualSha !== seg.sha256) {
          throw new PermanentLaneError(
            lane,
            `${relative(epochRoot, absFile)} sha256 ${actualSha} != manifest ${seg.sha256}`,
          );
        }

        const alreadySha = stagedSet.get(`${batch.batchId}:${seg.from}-${seg.to}`);
        if (alreadySha === seg.sha256) continue;

        const segResp = await opts.client.v2StageSegment({
          epoch: opts.epoch,
          lane,
          batchId: batch.batchId,
          from: seg.from,
          to: seg.to,
          rawBytes,
          destination: opts.destination,
          schema,
          sha256: seg.sha256,
          type: parsedPath.value.type,
          signal: opts.signal,
        });
        if (segResp.status !== 200 || !segResp.data.ok) {
          const detail = segResp.data.problems?.join('; ') || segResp.data.error || `HTTP ${segResp.status}`;
          throw new PermanentLaneError(
            lane,
            `segment ${seg.from}-${seg.to} (${batch.batchId.slice(0, 12)}) rejected: ${detail}`,
            segResp.status,
          );
        }
        hw = segResp.data.highWater;
      }

      const commitResp = await opts.client.v2CommitBatch({
        epoch: opts.epoch,
        lane,
        batchId: batch.batchId,
        manifestBytes: batch.manifestBytes,
        destination: opts.destination,
        signal: opts.signal,
      });
      if (commitResp.status !== 200 || !commitResp.data.ok || !commitResp.data.receipt) {
        const detail = commitResp.data.problems?.join('; ') || commitResp.data.error || `HTTP ${commitResp.status}`;
        if (lane === 'live' && commitResp.status === 409 && !commitResp.data.conflict) {
          // A purge or a missing staged object invalidated accepted ranges.
          // Re-read high water before resending the retained transport bytes.
          throw new TransientError('live staging must be refreshed: ' + detail, 409);
        }
        throw new PermanentLaneError(
          lane,
          `commit ${batch.batchId.slice(0, 12)} rejected: ${detail}`,
          commitResp.status,
        );
      }
      const checkedReceipt = validateBatchReceipt(commitResp.data.receipt, {
        expectedStream: opts.tenant,
        expectedEpoch: opts.epoch,
        expectedDestination: opts.destination,
        expectedLane: lane,
        expectedBatchId: batch.batchId,
        expectedThrough: batch.manifest.to,
      });
      if (!checkedReceipt.ok) {
        throw new PermanentLaneError(lane, `server commit returned invalid receipt: ${checkedReceipt.problems.join('; ')}`);
      }
      hw = commitResp.data.highWater;
      save(checkedReceipt.receipt);
      committed += 1;
      progressed = true;
      log(
        `${lane} ${batch.manifest.from}-${batch.manifest.to} (${batch.batchId.slice(0, 12)})` +
          `${commitResp.data.duplicate ? ' (duplicate)' : ''} -> receipt written`,
      );
      opts.onBatchAcked?.(lane, checkedReceipt.receipt, Date.now() - tStart);
    }

    if (!progressed) break;
  }

  return { lane, committed, recoveredReceipts, skippedAlreadyReceipted, highWater: hw, waitingReason };
}

/**
 * Supervise a single lane independently with fs.watch wakeups + periodic rescan.
 * Transient errors back off and retry; permanent errors stop ONLY this lane.
 */
async function superviseLane(opts: ReadyCollectorOptions, lane: Lane): Promise<{ lane: Lane; stoppedByError?: Error }> {
  const epochRoot = join(resolve(opts.outboxRoot), opts.epoch);
  const readyLaneDir = join(epochRoot, 'ready', lane);
  const baseRescanMs = lane === 'records' ? (opts.recordsRescanMs ?? 5_000) : (opts.liveRescanMs ?? 1_500);
  const log = opts.log ?? (() => {});

  let watcher: FSWatcher | null = null;
  let wakeResolve: (() => void) | null = null;
  let pendingWake = false;

  const triggerWake = () => {
    pendingWake = true;
    if (wakeResolve) {
      const fn = wakeResolve;
      wakeResolve = null;
      fn();
    }
  };

  const ensureWatch = () => {
    if (watcher) return;
    const target = existsSync(readyLaneDir) ? readyLaneDir : existsSync(join(epochRoot, 'ready')) ? join(epochRoot, 'ready') : existsSync(epochRoot) ? epochRoot : null;
    if (!target) return;
    try {
      watcher = watch(target, { persistent: false }, () => triggerWake());
      watcher.on('error', () => {
        watcher?.close();
        watcher = null;
      });
    } catch {
      watcher = null;
    }
  };

  const waitForWakeOrTimeout = (ms: number) =>
    new Promise<void>((resolveWait) => {
      if (pendingWake || opts.signal?.aborted) {
        pendingWake = false;
        return resolveWait();
      }
      const timer = setTimeout(() => {
        wakeResolve = null;
        opts.signal?.removeEventListener('abort', onAbort);
        resolveWait();
      }, ms);
      const onWake = () => {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        pendingWake = false;
        resolveWait();
      };
      const onAbort = () => {
        clearTimeout(timer);
        wakeResolve = null;
        resolveWait();
      };
      wakeResolve = onWake;
      opts.signal?.addEventListener('abort', onAbort, { once: true });
    });

  let failures = 0;
  try {
    while (!opts.signal?.aborted) {
      ensureWatch();
      let nextDelay = baseRescanMs;
      try {
        const res = await drainReadyLane(opts, lane);
        failures = 0;
        if (lane === 'live' && res.highWater.lane === 'live') {
          nextDelay = Math.min(Math.max(500, baseRescanMs), res.highWater.flushEvery * 1000);
        }
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        if (error instanceof PermanentLaneError) {
          log(`STOPPING ${lane} lane (permanent error): ${error.message}`);
          opts.onLaneError?.(lane, error, true);
          return { lane, stoppedByError: error };
        }
        failures += 1;
        opts.onLaneError?.(lane, error, false);
        const backoff = Math.min(60_000, 1000 * 2 ** Math.min(failures - 1, 6)) * (0.75 + Math.random() / 2);
        log(`${lane} transient error (${error.message}); backing off ${Math.round(backoff)} ms`);
        nextDelay = backoff;
      }
      if (opts.signal?.aborted) break;
      await waitForWakeOrTimeout(nextDelay);
    }
  } finally {
    const w = watcher as ReturnType<typeof watch> | null;
    w?.close();
  }
  return { lane };
}

/**
 * Run independent supervised loops for all requested lanes concurrently.
 * A failure in one lane NEVER exits or blocks the other lane.
 */
export async function runReadyCollector(opts: ReadyCollectorOptions): Promise<Array<{ lane: Lane; stoppedByError?: Error }>> {
  const lanes = opts.lanes ?? (['records', 'live'] as Lane[]);
  const settled = await Promise.all(lanes.map((lane) => superviseLane(opts, lane)));
  return settled;
}
