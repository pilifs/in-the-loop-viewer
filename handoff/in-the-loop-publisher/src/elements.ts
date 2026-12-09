/**
 * Every element the viewer needs, read from in-the-loop at one revision: records from git objects at
 * the pin (reproducible), and the few that only exist on disk (the queue, landings, live state, logs).
 * Adapted from the viewer's one-off pull (tools/ad-hoc-pull/pull.ts), which this replaces.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RawElementTypes, RawSiteCopy, RawType } from './vendor/raw.ts';
import type { Lane } from './vendor/stream.ts';
import { redactValue } from './vendor/scan.ts';
import { GitAt } from './extract/git.ts';
import { pullCommitDays, pullSessions } from './extract/sessions.ts';
import { pullChanges, pullIssues } from './extract/changes.ts';
import { pullBriefs, pullJobs, pullLandings, pullQueue, readQueueJson, sampleLiveState } from './extract/queue.ts';
import { pullLogEvents, type LogSample } from './extract/logs.ts';

export type Origin = 'git' | 'disk' | 'viewer';
export interface Element<K extends RawType = RawType> {
  lane: Lane;
  origin: Origin;
  items: Array<{ key: string; data: RawElementTypes[K] }>;
}
export type Elements = { [K in RawType]?: Element<K> };

/** Records first, in a fixed order; then the live lane. Segment order follows it. */
export const ORDER: RawType[] = [
  'site-copy', 'trace-archive', 'commit-day', 'usage-day', 'session', 'change', 'issue', 'job', 'brief', 'queue', 'family', 'case', 'landing',
  'live-state', 'log-event',
];

const here = dirname(fileURLToPath(import.meta.url));

export interface ReadResult {
  sha: string;
  commitAt: string;
  elements: Elements;
  notes: string[];
}

export function readElements(src: string, rev: string, now: string, opts: { live: boolean } = { live: true }): ReadResult {
  const git = new GitAt(src, rev);
  const commitAt = new Date(git.git(['show', '-s', '--format=%cI', git.sha]).trim()).toISOString();
  const notes: string[] = [];
  const dirty = git.dirty('verification', 'examples', 'llm-dlc/traces', 'llm-dlc/loops');
  if (dirty.length) notes.push(`the working tree differed from the pin in ${dirty.length} tracked paths; records were read from the pin`);

  const elements: Elements = {};
  const put = <K extends RawType>(type: K, lane: Lane, origin: Origin, items: Array<{ key: string; data: RawElementTypes[K] }>) => {
    (elements as Record<string, Element>)[type] = { lane, origin, items: [...items].sort((a, b) => a.key.localeCompare(b.key)) } as Element;
  };

  const q = readQueueJson(src);
  const { sessions, usageDays, archive } = pullSessions(git, q?.sessions ?? {});
  put('session', 'records', 'git', sessions.map((s) => ({ key: s.id, data: s })));
  put('usage-day', 'records', 'git', usageDays.map((u) => ({ key: `${u.date}|${u.model}|${u.effort}`, data: u })));
  put('trace-archive', 'records', 'git', [{ key: 'archive', data: archive }]);
  put('commit-day', 'records', 'git', pullCommitDays(git).map((d) => ({ key: d.date, data: d })));
  const ch = pullChanges(git);
  notes.push(...ch.notes);
  put('change', 'records', 'git', ch.changes.map((c) => ({ key: c.id, data: c })));
  const iss = pullIssues(git);
  notes.push(...iss.notes);
  put('issue', 'records', 'git', iss.issues.map((i) => ({ key: i.id, data: i })));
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

  // Page copy lives in llm-dlc/site/copy.json. Until that exists, the stand-in extracted from the
  // designs keeps snapshot 0 reproducible.
  const siteDir = 'llm-dlc/site';
  if (git.list(siteDir).length) {
    const copy = git.json<{ copy: RawSiteCopy[] }>(`${siteDir}/copy.json`)?.copy ?? [];
    put('site-copy', 'records', 'git', copy.map((c) => ({ key: `${c.page}.${c.slot}`, data: { ...c, origin: `${siteDir}/copy.json` } })));
  } else {
    const standIn = JSON.parse(readFileSync(join(here, 'stand-in-copy.json'), 'utf8')) as { copy: Omit<RawSiteCopy, 'origin'>[] };
    notes.push(`page copy is the stand-in (${standIn.copy.length} slots); write ${siteDir}/copy.json to replace it`);
    put('site-copy', 'records', 'viewer', standIn.copy.map((c) => ({ key: `${c.page}.${c.slot}`, data: { ...c, origin: 'stand-in' } })));
  }

  if (opts.live) {
    const live = sampleLiveState(q, qu.cases, qu.families, jobs, now);
    put('live-state', 'live', 'disk', [{ key: 'live', data: live }]);
    const samples: LogSample[] = [];
    for (const r of live.running) if (r.session) samples.push({ session: r.session, step: r.phase, headless: r.headless, maxEvents: 500 });
    const recent = [...sessions]
      .filter((s) => s.ended && s.log && !samples.some((x) => x.session === s.id) && s.apiCalls > 20)
      .sort((a, b) => (b.ended ?? '').localeCompare(a.ended ?? ''))
      .slice(0, 4);
    for (const s of recent) samples.push({ session: s.id, step: s.queue?.worked?.at(-1)?.phase ?? null, headless: false, maxEvents: 300 });
    const logs = pullLogEvents(src, samples);
    notes.push(...logs.notes);
    put('log-event', 'live', 'disk', logs.events.map((e) => ({ key: `${e.session}#${String(e.seq).padStart(7, '0')}`, data: e })));
  }

  return { sha: git.sha, commitAt, elements: redact(elements, notes), notes };
}

/** Home paths become ~, and anything key-shaped is redacted, before anything enters the stream. */
export function redact(elements: Elements, notes: string[]): Elements {
  const home = homedir();
  let n = 0;
  for (const el of Object.values(elements)) {
    if (!el) continue;
    el.items = el.items.map((it) => {
      const r = redactValue(JSON.parse(JSON.stringify(it.data).split(home).join('~')));
      n += r.redactions;
      return { key: it.key, data: r.value };
    }) as typeof el.items;
  }
  notes.push(`secret scan: ${n} key-shaped strings redacted; home paths written as ~`);
  return elements;
}
