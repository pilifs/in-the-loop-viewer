/**
 * The ad hoc pull (STRATEGY.md §4.6): one snapshot of in-the-loop's raw data, in the outbox format,
 * at a pinned in-the-loop SHA. The one exception to "nothing in this repository reads in-the-loop": run
 * by hand, never built or deployed. When in-the-loop's publisher arrives, its snapshot mode must
 * reproduce this snapshot exactly at the same SHA; then delete this folder.
 *
 *   node --experimental-strip-types tools/ad-hoc-pull/pull.ts [--src ~/code/in-the-loop] [--rev HEAD] [--out raw/in-the-loop]
 *
 * Records are read from git objects at the pin, so equal SHAs give equal record hashes. The queue and
 * session logs are not in git; they are read from disk and listed as such in the manifest.
 */
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from '../../packages/contract/src/identity.ts';
import { redactValue } from '../../packages/contract/src/scan.ts';
import { segmentName, toNdjson, type Envelope, type Lane, type SegmentRef, type StreamManifest } from '../../packages/contract/src/envelope.ts';
import { RAW_SCHEMA_VERSION, type RawElementTypes, type RawSiteCopy, type RawType } from '../../packages/adapters/in-the-loop/src/raw.ts';
import { StreamValidator } from '../../packages/contract/src/validate.ts';
import { STREAM_SCHEMAS } from '../../packages/contract/src/streams.ts';
import { GitAt } from './git.ts';
import { pullCommitDays, pullSessions } from './sessions.ts';
import { pullChanges, pullIssues } from './changes.ts';
import { pullBriefs, pullJobs, pullLandings, pullQueue, readQueueJson, sampleLiveState } from './queue.ts';
import { pullLogEvents, type LogSample } from './logs.ts';

const validator = new StreamValidator(STREAM_SCHEMAS['in-the-loop@1']!);

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const STREAM = 'in-the-loop';

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

const src = resolve(arg('src', join(homedir(), 'code/in-the-loop')).replace(/^~/, homedir()));
const out = resolve(root, arg('out', 'raw/in-the-loop'));
const git = new GitAt(src, arg('rev', 'HEAD'));
const pulledAt = new Date().toISOString();
const commitAt = new Date(git.git(['show', '-s', '--format=%cI', git.sha]).trim()).toISOString();
const notes: string[] = [];

console.log(`pulling in-the-loop at ${git.sha} (${commitAt}) into ${relative(root, out)}`);
const dirty = git.dirty('verification', 'examples', 'llm-dlc/traces', 'llm-dlc/loops');
if (dirty.length) notes.push(`the working tree differed from the pin in ${dirty.length} tracked paths; records were read from the pin, not the working tree`);

// ---- elements --------------------------------------------------------------------------------------
type Origin = 'git' | 'disk' | 'viewer';
const elements: { [K in RawType]?: { lane: Lane; origin: Origin; items: Array<{ key: string; data: RawElementTypes[K] }> } } = {};
function put<K extends RawType>(type: K, lane: Lane, origin: Origin, items: Array<{ key: string; data: RawElementTypes[K] }>) {
  (elements as any)[type] = { lane, origin, items: [...items].sort((a, b) => a.key.localeCompare(b.key)) };
}

const q = readQueueJson(src);
const t0 = Date.now();
const { sessions, usageDays, archive } = pullSessions(git, q?.sessions ?? {});
put('session', 'records', 'git', sessions.map((s) => ({ key: s.id, data: s })));
put('usage-day', 'records', 'git', usageDays.map((u) => ({ key: `${u.date}|${u.model}|${u.effort}`, data: u })));
put('trace-archive', 'records', 'git', [{ key: 'archive', data: archive }]);
put('commit-day', 'records', 'git', pullCommitDays(git).map((d) => ({ key: d.date, data: d })));
console.log(`  sessions ${sessions.length}, usage rows ${usageDays.length} (${Date.now() - t0} ms)`);

const ch = pullChanges(git);
notes.push(...ch.notes);
put('change', 'records', 'git', ch.changes.map((c) => ({ key: c.id, data: c })));
const iss = pullIssues(git);
notes.push(...iss.notes);
put('issue', 'records', 'git', iss.issues.map((i) => ({ key: i.id, data: i })));
console.log(`  changes ${ch.changes.length}, issues ${iss.issues.length}`);

const jobs = pullJobs(git);
put('job', 'records', 'git', jobs.map((j) => ({ key: j.id, data: j })));

const qu = pullQueue(git, q);
notes.push(...qu.notes);
put('queue', 'records', 'disk', [{ key: 'queue', data: qu.queue }]);
put('family', 'records', 'disk', qu.families.map((f) => ({ key: f.name, data: f })));
put('case', 'records', 'disk', qu.cases.map((c) => ({ key: c.name, data: c })));
const br = pullBriefs(git, qu.cases);
notes.push(...br.notes);
put('brief', 'records', 'git', br.briefs.map((b) => ({ key: b.name, data: b })));
put('landing', 'records', 'disk', pullLandings(src).map((l) => ({ key: `${l.run}#${l.attempt}`, data: l })));
console.log(`  jobs ${jobs.length}, families ${qu.families.length}, cases ${qu.cases.length}, briefs ${br.briefs.length}`);

// Page copy: llm-dlc/site/ once it exists in in-the-loop; until then the stand-in from the designs.
const siteDir = 'llm-dlc/site';
const siteFiles = git.list(siteDir);
if (siteFiles.length) {
  notes.push(`page copy read from ${siteDir}/ (${siteFiles.length} files)`);
  // Shape to be agreed with in-the-loop: the same {copy: RawSiteCopy[]} as the stand-in.
  const copy = git.json<{ copy: RawSiteCopy[] }>(`${siteDir}/copy.json`)?.copy ?? [];
  put('site-copy', 'records', 'git', copy.map((c) => ({ key: `${c.page}.${c.slot}`, data: { ...c, origin: `${siteDir}/copy.json` } })));
} else {
  const standIn = JSON.parse(readFileSync(join(here, 'stand-in-copy.json'), 'utf8')) as { copy: Omit<RawSiteCopy, 'origin'>[] };
  notes.push(`page copy is the stand-in extracted from the designs (${standIn.copy.length} slots); it moves to in-the-loop's ${siteDir}/`);
  put('site-copy', 'records', 'viewer', standIn.copy.map((c) => ({ key: `${c.page}.${c.slot}`, data: { ...c, origin: 'stand-in' } })));
}

// Live samples: the state now, and the log events of what runs now plus the most recent sessions.
const live = sampleLiveState(q, qu.cases, qu.families, jobs, pulledAt);
put('live-state', 'live', 'disk', [{ key: 'live', data: live }]);
const samples: LogSample[] = [];
for (const r of live.running) if (r.session) samples.push({ session: r.session, step: r.phase, headless: r.headless, maxEvents: 500 });
const recent = [...sessions]
  .filter((s) => s.ended && s.log && !samples.some((x) => x.session === s.id) && s.apiCalls > 20)
  .sort((a, b) => (b.ended ?? '').localeCompare(a.ended ?? ''))
  .slice(0, 4);
for (const s of recent) {
  const worked = s.queue?.worked?.at(-1);
  samples.push({ session: s.id, step: worked?.phase ?? null, headless: false, maxEvents: 300 });
}
const logs = pullLogEvents(src, samples);
notes.push(...logs.notes);
put('log-event', 'live', 'disk', logs.events.map((e) => ({ key: `${e.session}#${String(e.seq).padStart(7, '0')}`, data: e })));

// ---- redaction -------------------------------------------------------------------------------------
const home = homedir();
let redactions = 0;
for (const el of Object.values(elements)) {
  if (!el) continue;
  el.items = el.items.map((it) => {
    const withHome = JSON.parse(JSON.stringify(it.data).split(home).join('~'));
    const r = redactValue(withHome);
    redactions += r.redactions;
    return { key: it.key, data: r.value };
  });
}
notes.push(`secret scan: ${redactions} key-shaped strings redacted; home paths written as ~`);

// ---- write the outbox ------------------------------------------------------------------------------
const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
if (existsSync(join(out, 'segments'))) rmSync(join(out, 'segments'), { recursive: true });
mkdirSync(out, { recursive: true });

const ORDER: RawType[] = [
  'site-copy', 'trace-archive', 'commit-day', 'usage-day', 'session', 'change', 'issue', 'job', 'brief', 'queue', 'family', 'case', 'landing',
  'live-state', 'log-event',
];
const seq: Record<Lane, number> = { records: 0, live: 0 };
const segments: SegmentRef[] = [];
const summaries: StreamManifest['elements'] = {};
const origins: Record<string, Origin> = {};
const CHUNK = 2000;
const MAX_BYTES = 512 * 1024;
for (const type of ORDER) {
  const el = elements[type];
  if (!el) continue;
  origins[type] = el.origin;
  summaries[type] = {
    lane: el.lane,
    count: el.items.length,
    tombstones: 0,
    sha256: sha256(canonicalJson(el.items.map((i) => [i.key, i.data]))),
  };
  // Segments hold at most CHUNK events and about MAX_BYTES, so each fits one ingest request.
  const chunks: Array<Array<(typeof el.items)[number]>> = [];
  let cur: Array<(typeof el.items)[number]> = [];
  let size = 0;
  for (const it of el.items) {
    const n = JSON.stringify(it.data).length + 200;
    if (cur.length && (cur.length >= CHUNK || size + n > MAX_BYTES)) {
      chunks.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(it);
    size += n;
  }
  if (cur.length) chunks.push(cur);
  for (const chunk of chunks) {
    const from = seq[el.lane] + 1;
    const events: Envelope[] = chunk.map((it) => ({
      v: 1,
      stream: STREAM,
      seq: ++seq[el.lane],
      type,
      key: it.key,
      at: el.origin === 'git' ? commitAt : pulledAt,
      source: { sha: git.sha },
      data: it.data,
    }));
    const text = toNdjson(events);
    // The ingest refuses a segment that fails the schema: catch it here, before anything is written.
    const report = validator.checkSegment(text);
    if (!report.ok) throw new Error(`${type} ${from}-${seq[el.lane]} fails the schema:\n  ${report.problems.join('\n  ')}`);
    const path = `segments/${el.lane}/${type}/${segmentName(from, seq[el.lane])}`;
    mkdirSync(dirname(join(out, path)), { recursive: true });
    writeFileSync(join(out, path), text);
    segments.push({ path, lane: el.lane, type, from, to: seq[el.lane], count: chunk.length, bytes: Buffer.byteLength(text), sha256: sha256(text) });
  }
}

// The schema ships with the data.
const schemaSrc = join(root, 'packages/contract/schemas/streams/in-the-loop/v1');
if (existsSync(schemaSrc)) {
  rmSync(join(out, 'schema'), { recursive: true, force: true });
  cpSync(schemaSrc, join(out, 'schema'), { recursive: true });
} else notes.push('schema folder missing: write packages/contract/schemas/streams/in-the-loop/v1 first');

const pullFiles = readdirSync(here).filter((f) => f.endsWith('.ts') || f.endsWith('.json')).sort();
const producerSha = sha256(pullFiles.map((f) => `${f}\n${readFileSync(join(here, f), 'utf8')}`).join('\n'));
const reproducible = ORDER.filter((t) => origins[t] === 'git' || origins[t] === 'viewer').map((t) => [t, summaries[t]?.sha256]);
notes.push(`elements read from disk at pull time (not reproducible from the SHA): ${ORDER.filter((t) => origins[t] === 'disk').join(', ')}`);

const manifest: StreamManifest & { origins: Record<string, Origin> } = {
  v: 1,
  stream: STREAM,
  schema: { version: RAW_SCHEMA_VERSION, path: 'schema/' },
  kind: 'snapshot',
  source: { sha: git.sha, at: pulledAt, producer: { name: 'tools/ad-hoc-pull', sha256: producerSha } },
  highWater: { records: seq.records, live: seq.live },
  elements: summaries,
  origins,
  recordsSha256: sha256(canonicalJson(reproducible)),
  segments,
  notes,
};
writeFileSync(join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

const total = segments.reduce((a, s) => a + s.bytes, 0);
console.log(`wrote ${segments.length} segments, ${(total / 1e6).toFixed(1)} MB, records seq ${seq.records}, live seq ${seq.live}`);
console.log(`recordsSha256 ${manifest.recordsSha256}`);
for (const n of notes) console.log(`  note: ${n}`);
