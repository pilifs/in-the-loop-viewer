/**
 * Local development: make the live tier move. Replays the live lane of a raw stream folder into the
 * local ingest as if it were happening now:
 *   1. every time in the sample is shifted so the newest event is "now";
 *   2. everything but the last --hold events of each session is sent at once;
 *   3. then one held-back event per --every ms, and a live-state heartbeat (asOf = now) every 2 s.
 * The pages then show LIVE, the Right-now section and the agent logs growing. Stop it and, after 2
 * minutes, the chip goes to "Reconnecting…"; after 15, pages show the paused banner.
 *
 *   node tools/dev-live.ts [--raw raw/in-the-loop] [--endpoint http://localhost:4321] [--hold 40] [--every 1500]
 *
 * This replays recorded events with new times; it invents nothing else.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseNdjson, toNdjson, type Envelope } from '../packages/contract/src/index.ts';
import { IngestClient, readKey, sleep } from '../collector/client.ts';

const argv = process.argv.slice(2);
const arg = (n: string, f: string) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1]! : f;
};
const tenant = arg('tenant', 'in-the-loop');
const rawDir = resolve(arg('raw', `raw/${tenant}`));
const hold = Number(arg('hold', '40'));
const every = Number(arg('every', '1500'));
const client = new IngestClient(arg('endpoint', 'http://localhost:4321').replace(/\/$/, ''), tenant, readKey(tenant, arg('key-file', 'apps/ingest/.dev.vars')), console.log);

const all: Envelope[] = [];
const walk = (d: string) => {
  for (const f of readdirSync(d)) {
    const p = join(d, f);
    if (statSync(p).isDirectory()) walk(p);
    else if (f.endsWith('.ndjson')) all.push(...(parseNdjson(readFileSync(p, 'utf8')) as Envelope[]));
  }
};
walk(join(rawDir, 'segments', 'live'));
all.sort((a, b) => a.seq - b.seq);
const state = all.filter((e) => e.type === 'live-state').at(-1);
const logs = all.filter((e) => e.type === 'log-event');
if (!state) throw new Error('no live-state in the sample');

const TIME_KEYS = new Set(['at', 'asOf', 'since', 'started', 'ended']);
const maxAt = Math.max(Date.parse((state.data as { asOf: string }).asOf), ...logs.map((e) => Date.parse((e.data as { at: string }).at)));
function shift<T>(v: T, delta: number): T {
  if (Array.isArray(v)) return v.map((x) => shift(x, delta)) as T;
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = TIME_KEYS.has(k) && typeof x === 'string' && !Number.isNaN(Date.parse(x)) ? new Date(Date.parse(x) + delta).toISOString() : shift(x, delta);
    return out as T;
  }
  return v;
}

let seq = (await client.highWater()).live.received;
const env = (e: Envelope, data: unknown): Envelope => ({ ...e, seq: ++seq, at: new Date().toISOString(), data });
async function send(events: Envelope[]) {
  if (!events.length) return;
  const r = await client.call<{ ok: boolean; problems?: string[]; highWater: { live: { received: number } } }>('POST', '/ingest/live', toNdjson(events));
  if (!r.data.ok) throw new Error(`ingest refused the batch: ${r.data.problems?.join('; ')}`);
}

// Split each session's sample into what is sent now and what trickles in.
const bySession = new Map<string, Envelope[]>();
for (const e of logs) {
  const s = (e.data as { session: string }).session;
  (bySession.get(s) ?? bySession.set(s, []).get(s)!).push(e);
}
const now0 = Date.now();
const heldBack: Envelope[] = [];
const first: Envelope[] = [env(state, shift({ ...(state.data as object), asOf: new Date(now0).toISOString() }, 0))];
const delta = now0 - maxAt - hold * every;
for (const events of bySession.values()) {
  events.sort((a, b) => (a.data as { seq: number }).seq - (b.data as { seq: number }).seq);
  for (const e of events.slice(0, Math.max(0, events.length - hold))) first.push(env(e, shift(e.data, delta)));
  heldBack.push(...events.slice(Math.max(0, events.length - hold)));
}
heldBack.sort((a, b) => Date.parse((a.data as { at: string }).at) - Date.parse((b.data as { at: string }).at));
for (let i = 0; i < first.length; i += 500) await send(first.slice(i, i + 500));
console.log(`sent ${first.length} events; replaying ${heldBack.length} more, one every ${every} ms, with a heartbeat every 2 s`);

const stateDelta = now0 - Date.parse((state.data as { asOf: string }).asOf);
let lastBeat = Date.now();
for (;;) {
  const batch: Envelope[] = [];
  const e = heldBack.shift();
  if (e) batch.push(env(e, { ...(e.data as object), at: new Date().toISOString() }));
  if (Date.now() - lastBeat >= 2000) {
    batch.push(env(state, { ...(shift(state.data, stateDelta) as object), asOf: new Date().toISOString() }));
    lastBeat = Date.now();
  }
  await send(batch);
  await sleep(e ? every : 2000);
}
