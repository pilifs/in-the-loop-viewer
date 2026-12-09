#!/usr/bin/env node
/**
 * The collector. Reads an outbox folder in the stream layout the publisher writes:
 *   <outbox>/segments/records/**\/<from>-<to>.ndjson
 *   <outbox>/segments/live/**\/<from>-<to>.ndjson
 * and sends every segment past the ingest high-water mark, records first, in seq order. A segment
 * stays in the outbox until the ingest acknowledges it (with --prune it then moves to <outbox>/sent/).
 * Network errors and 5xx retry with exponential backoff; a 409 re-reads the high-water mark; a
 * quarantined segment stops the run, because skipping it would leave a gap.
 *
 *   node collector/collect.ts --outbox raw/in-the-loop --endpoint http://localhost:4321 \
 *     --tenant in-the-loop [--key-file apps/ingest/.dev.vars] [--watch] [--prune] [--lanes records,live]
 *
 * The key comes from LOOP_INGEST_KEY, or --key-file (a .dev.vars with INGEST_KEYS).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { SEGMENT_HEADER, type HighWater, type IngestReply, type Lane } from '../packages/contract/src/index.ts';
import { IngestClient, readKey, sleep } from './client.ts';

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
const log = (...a: unknown[]) => quiet || console.log(new Date().toISOString().slice(11, 19), ...a);
const client = new IngestClient(endpoint, tenant, readKey(tenant, arg('key-file')), log);
const highWater = () => client.highWater();

interface Seg { lane: Lane; path: string; from: number; to: number }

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
