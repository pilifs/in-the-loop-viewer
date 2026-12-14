#!/usr/bin/env node
/**
 * The collector. Supports two modes:
 *
 * 1. Ready-directory mode (v2, continuous pipeline):
 *    Reads R = <outbox>/<epoch>/ready/<lane>/<batchId>/ read-only, stages & commits batches via
 *    the v2 signed ingest API, and atomically writes receipts to
 *    <outbox>/<epoch>/receipts/<destination>/<lane>/<batchId>.json.
 *    Uses independent supervised records and live loops with fs.watch wakeups + periodic rescan.
 *
 *    node collector/collect.ts --mode ready --outbox /var/lib/itl-outbox --epoch <32hex> \
 *      --destination dev --endpoint https://viewer-ingest-dev... --tenant in-the-loop \
 *      [--key-file apps/ingest/.dev.vars] [--watch] [--lanes records,live]
 *
 * 2. Legacy v1 mode (local snapshot 0 fixture):
 *    node collector/collect.ts --outbox raw/in-the-loop --endpoint http://localhost:4321 \
 *      --tenant in-the-loop [--key-file apps/ingest/.dev.vars] [--watch] [--prune] [--lanes records,live]
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { SEGMENT_HEADER, type HighWater, type IngestReply, type Lane } from '../packages/contract/src/index.ts';
import { IngestClient, readKey, sleep } from './client.ts';
import { drainReadyLane, runReadyCollector } from './src/ready.ts';

const argv = process.argv.slice(2);
const arg = (n: string, f?: string) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1]!.startsWith('--') ? argv[i + 1]! : f;
};
const flag = (n: string) => argv.includes(`--${n}`);

const outbox = resolve(arg('outbox', 'raw/in-the-loop')!);
const endpoint = arg('endpoint', process.env.LOOP_INGEST_URL ?? 'http://localhost:4321')!.replace(/\/$/, '');
const tenant = arg('tenant', 'in-the-loop')!;
const lanes = arg('lanes', 'records,live')!.split(',') as Lane[];
const watch = flag('watch');
const prune = flag('prune');
const quiet = flag('quiet');
const epoch = arg('epoch', process.env.LOOP_EPOCH);
const destination = arg('destination', process.env.LOOP_DESTINATION);
const modeArg = arg('mode');
const mode = modeArg ?? (epoch ? 'ready' : 'legacy');
const log = (...a: unknown[]) => quiet || console.log(new Date().toISOString().slice(11, 19), ...a);
const client = new IngestClient(endpoint, tenant, readKey(tenant, arg('key-file')), log);

if (mode === 'ready') {
  if (!epoch) throw new Error('ready mode requires --epoch <32hex> (or LOOP_EPOCH)');
  if (!destination) throw new Error('ready mode requires --destination <slug> (or LOOP_DESTINATION)');

  const recordsRescanMs = Number(arg('records-rescan-ms', '5000'));
  const liveRescanMs = Number(arg('live-rescan-ms', '1500'));
  const ac = new AbortController();
  const stop = () => ac.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  if (watch) {
    const outcomes = await runReadyCollector({
      outboxRoot: outbox,
      epoch,
      destination,
      tenant,
      client,
      lanes,
      recordsRescanMs,
      liveRescanMs,
      signal: ac.signal,
      log,
    });
    const failed = outcomes.filter((o) => o.stoppedByError);
    if (failed.length) {
      for (const f of failed) console.error(f.stoppedByError!.message);
      process.exit(1);
    }
  } else {
    let hasError = false;
    await Promise.all(
      lanes.map(async (lane) => {
        try {
          const res = await drainReadyLane(
            { outboxRoot: outbox, epoch, destination, tenant, client, signal: ac.signal, log },
            lane,
          );
          log(
            `${lane}: committed=${res.committed}, recovered=${res.recoveredReceipts}, alreadyReceipted=${res.skippedAlreadyReceipted}, complete=${res.highWater.complete}`,
          );
        } catch (err) {
          hasError = true;
          console.error((err as Error).message);
        }
      }),
    );
    if (hasError) process.exit(1);
  }
} else {
  // Legacy v1 mode (preserved for local snapshot 0 fixture).
  const highWater = () => client.highWater();

  interface Seg {
    lane: Lane;
    path: string;
    from: number;
    to: number;
  }

  function scan(lane: Lane): Seg[] {
    const root = join(outbox, 'segments', lane);
    const out: Seg[] = [];
    const walk = (d: string) => {
      if (!existsSync(d)) return;
      for (const f of readdirSync(d)) {
        const p = join(d, f);
        if (statSync(p).isDirectory()) walk(p);
        else {
          const m = f.match(/^(\d+)-(\d+)\.ndjson$/);
          if (m) out.push({ lane, path: p, from: Number(m[1]), to: Number(m[2]) });
        }
      }
    };
    walk(root);
    return out.sort((a, b) => a.from - b.from);
  }

  function moveToSent(s: Seg) {
    if (!prune) return;
    const to = join(outbox, 'sent', relative(join(outbox, 'segments'), s.path));
    mkdirSync(dirname(to), { recursive: true });
    renameSync(s.path, to);
  }

  let flushEvery = 30;

  async function sendLane(lane: Lane, hw: HighWater): Promise<number> {
    let mark = lane === 'records' ? hw.records.received : hw.live.received;
    let sent = 0;
    for (const s of scan(lane)) {
      if (s.to <= mark) {
        moveToSent(s);
        continue;
      }
      const body = readFileSync(s.path, 'utf8');
      const r = await client.call<IngestReply & { error?: string }>('POST', `/ingest/${lane}`, body, { [SEGMENT_HEADER]: `${s.from}-${s.to}` });
      if (r.status === 409) {
        const fresh = await highWater();
        const now = lane === 'records' ? fresh.records.received : fresh.live.received;
        throw new Error(`seq gap on ${lane}: the ingest has ${now}, the outbox's next segment starts at ${s.from} (${r.data.problems?.join('; ')})`);
      }
      if (r.status === 422) throw new Error(`segment ${relative(outbox, s.path)} was quarantined: ${r.data.problems?.join('; ')} (${r.data.quarantined ?? ''})`);
      if (r.status !== 200 || !r.data.ok) throw new Error(`segment ${relative(outbox, s.path)}: HTTP ${r.status} ${r.data.error ?? r.data.problems?.join('; ') ?? ''}`);
      if (r.data.flushEvery) flushEvery = r.data.flushEvery;
      mark = s.to;
      sent += 1;
      moveToSent(s);
      log(`${lane} ${s.from}-${s.to}${r.data.duplicate ? ' (already there)' : ''}${r.data.problems ? ` · ${r.data.problems.join('; ')}` : ''}`);
    }
    return sent;
  }

  async function once(): Promise<number> {
    const hw = await highWater();
    let n = 0;
    for (const lane of lanes) n += await sendLane(lane, hw);
    return n;
  }

  const first = await once();
  const hw = await highWater();
  log(`sent ${first} segments · records ${hw.records.received} received, ${hw.records.published} published (${hw.records.snapshot ?? 'no snapshot yet'}) · live ${hw.live.received}`);
  while (watch) {
    await sleep(flushEvery * 1000);
    await once();
  }
}
