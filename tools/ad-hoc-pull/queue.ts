/**
 * The queue (from the working state on disk: queue.json is not in git), briefs and jobs (from git),
 * and a sample of the live state built from them.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GitAt } from './git.ts';
import type {
  RawBrief, RawCase, RawFamily, RawJob, RawLanding, RawLiveState, RawQueue,
} from '../../packages/adapters/in-the-loop/src/raw.ts';

const SUMMARIES = 'llm-dlc/loop-summaries';

export function readQueueJson(repo: string): any {
  const p = join(repo, SUMMARIES, 'queue.json');
  return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
}

const familyOf = (e: any): string => (e.family && typeof e.family === 'object' ? e.family.key : e.family) ?? e.name;

const UNFINISHED = (e: any) => e.state !== 'done' && e.state !== 'removed';

export function pullQueue(git: GitAt, q: any): {
  queue: RawQueue;
  families: RawFamily[];
  cases: RawCase[];
  notes: string[];
} {
  const notes: string[] = [];
  const entries: any[] = q?.entries ?? [];
  const dead: any[] = q?.deadLetter ?? [];
  const fam = q?.families ?? {};
  const parks: Record<string, any> = fam.parks ?? {};
  const active: string | null = fam.active ?? null;

  // Turn order: the family with the turn first, then families in the order their first unfinished
  // entry stands in the queue.
  const order: string[] = [];
  if (active) order.push(active);
  for (const e of entries.filter(UNFINISHED)) {
    const f = familyOf(e);
    if (!order.includes(f)) order.push(f);
  }

  const rounds = readRounds(git);
  const families: RawFamily[] = order.map((name, i) => {
    const members = entries.filter((e) => familyOf(e) === name);
    const unfinished = members.filter(UNFINISHED);
    const park = parks[name];
    let state: RawFamily['state'] = name === active ? 'active' : park ? 'parked' : unfinished.length ? 'ready' : 'done';
    let why: string | null = null;
    if (name === active) why = fam.turn?.why ?? null;
    else if (park) {
      const until = park.until?.landed ?? park.until?.done ?? null;
      why = until ? `parked until ${until} is done` : (park.reason ?? 'parked');
    } else why = 'waits for the family with the turn';
    return {
      name,
      order: i + 1,
      state,
      since: name === active ? (fam.since ?? null) : (park?.at ?? null),
      why,
      entries: members.map((e) => e.name),
      rounds: rounds[name] ?? [],
    };
  });

  const flagged: Record<string, any> = q?.flaggedSessions ?? {};
  const flaggedByEntry = new Map<string, string>();
  for (const f of Object.values(flagged)) if (f?.entry) flaggedByEntry.set(f.entry, f.why ?? 'flagged');

  const toCase = (e: any, deadLetter: boolean): RawCase => ({
    name: e.name,
    kind: e.kind ?? null,
    state: e.state ?? 'queued',
    done: e.done ?? [],
    runs: e.runs ?? {},
    settings: flattenSettings(e.settings ?? {}),
    added: e.added ?? null,
    ended: e.ended ?? null,
    family: familyOf(e),
    member: e.member ? { parent: e.member.parent, round: String(e.member.round), slot: e.member.slot, position: e.member.position } : null,
    generatedBy: e.generatedBy ?? null,
    brief: e.copy ?? null,
    landed: e.landed ?? {},
    deadLetter,
    flagged: flaggedByEntry.get(e.name) ?? flaggedByEntry.get(String(e.name).replace(/-(brief|generate|setup)$/, '')) ?? null,
  });
  const cases = [...entries.map((e) => toCase(e, false)), ...dead.map((e) => toCase(e, true))];

  const a = q?.assembly ?? {};
  const kinds: RawQueue['kinds'] = {};
  for (const [k, v] of Object.entries<any>(q?.kinds ?? {})) kinds[k] = { for: v.for ?? '', settings: flattenSettings(v.settings ?? {}) };
  const queue: RawQueue = {
    assembly: {
      mode: a.mode ?? null,
      generate: num(a.generate),
      setup: num(a.setup),
      domain: num(a.domain),
      sessions: num(a.sessions),
      cpus: num(a.cpus),
      memoryGiB: num(a.memoryGiB),
      sessionCPUs: num(a.sessionCPUs),
      sessionGiB: num(a.sessionGiB),
      autoLand: !!a.autoLand,
    },
    hold: q?.hold ? { since: q.hold.since, reason: q.hold.reason } : null,
    turn: { family: active, since: fam.since ?? null, why: fam.turn?.why ?? null, epoch: fam.epoch ?? null },
    landings: { n: q?.landings?.n ?? 0, at: q?.landings?.at ?? null, run: q?.landings?.run ?? null, commit: q?.landings?.commit ?? null },
    kinds,
    order,
  };
  if (!q) notes.push('queue.json missing: queue elements are empty');
  return { queue, families, cases, notes };
}

function readRounds(git: GitAt): Record<string, RawFamily['rounds']> {
  const paths = git.list('llm-dlc/loops/rounds').filter((p) => /\/members\/[^/]+\.json$/.test(p));
  const files = git.readMany(paths);
  const out: Record<string, RawFamily['rounds']> = {};
  for (const p of paths) {
    const [, , , family = '', round = ''] = p.split('/');
    const m = JSON.parse(files.get(p) ?? '{}');
    const rounds = (out[family] ??= []);
    let r = rounds.find((x) => x.round === round);
    if (!r) rounds.push((r = { round, members: [] }));
    r.members.push({
      slot: m.slot ?? p.split('/').pop()!.replace(/\.json$/, ''),
      position: m.position ?? '',
      entry: m.entry ?? null,
      case: m.case ?? null,
      pr: m.pullRequest ?? m.pr ?? null,
    });
  }
  for (const rs of Object.values(out)) {
    rs.sort((a, b) => a.round.localeCompare(b.round, 'en', { numeric: true }));
    for (const r of rs) r.members.sort((a, b) => a.position.localeCompare(b.position, 'en', { numeric: true }));
  }
  return out;
}

function flattenSettings(s: any, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries<any>(s ?? {})) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) Object.assign(out, flattenSettings(v, key));
    else if (v !== null && v !== undefined) out[key] = String(v);
  }
  return out;
}

const num = (v: unknown) => (typeof v === 'number' ? v : null);

/** Every brief a queue entry names, plus llm-dlc/loops/*-brief.md. */
export function pullBriefs(git: GitAt, cases: RawCase[]): { briefs: RawBrief[]; notes: string[] } {
  const named = new Map<string, string>(); // path → name
  for (const c of cases) if (c.brief) named.set(c.brief, c.name);
  for (const p of git.list('llm-dlc/loops').filter((p) => /^llm-dlc\/loops\/[^/]+-brief\.md$/.test(p))) {
    if (!named.has(p)) named.set(p, p.split('/').pop()!.replace(/\.md$/, ''));
  }
  const files = git.readMany([...named.keys()]);
  const briefs: RawBrief[] = [];
  const notes: string[] = [];
  let missing = 0;
  for (const [path, name] of named) {
    const text = files.get(path);
    if (text === undefined) {
      missing += 1;
      continue;
    }
    briefs.push(parseBrief(name, path, text));
  }
  if (missing) notes.push(`${missing} briefs named by queue entries are not in git at the pinned commit`);
  return { briefs: briefs.sort((a, b) => a.name.localeCompare(b.name)), notes };
}

export function parseBrief(name: string, path: string, text: string): RawBrief {
  const lines = text.split('\n');
  const title = (lines.find((l) => /^#\s/.test(l)) ?? `# ${name}`).replace(/^#\s+/, '').trim();
  const byline = lines.find((l) => /^\*\*[^*]+\*\*\s*$/.test(l.trim()))?.trim().replace(/^\*\*|\*\*$/g, '') ?? null;
  const lead: string[] = [];
  const sections: RawBrief['sections'] = [];
  let inLead = true;
  let words = 0;
  let current: RawBrief['sections'][number] | null = null;
  for (const raw of lines) {
    const l = raw.trim();
    const h = l.match(/^(#{2,4})\s+(.*)$/);
    if (h) {
      inLead = false;
      current = { level: h[1]!.length, heading: stripMd(h[2]!), words: 0 };
      sections.push(current);
      continue;
    }
    if (/^#\s/.test(l)) continue;
    const w = countWords(l);
    words += w;
    if (current) current.words += w;
    if (inLead && l && !/^\*\*[^*]+\*\*$/.test(l) && !l.startsWith('|')) lead.push(stripMd(l));
  }
  const cohort: RawBrief['cohort'] = [];
  const header = lines.findIndex((l) => /^\|\s*Case\s*\|/i.test(l.trim()));
  if (header >= 0) {
    const cols = lines[header]!.split('|').map((c) => c.trim().toLowerCase());
    const prCol = cols.findIndex((c) => /pull request|merged pr|\bpr\b/.test(c));
    for (let i = header + 2; i < lines.length && lines[i]!.trim().startsWith('|'); i++) {
      const cells = lines[i]!.split('|').map((c) => c.trim());
      const prCell = cells[prCol >= 0 ? prCol : 2] ?? '';
      const link = prCell.match(/\[([^\]]+)\]\((https?:[^)]+)\)/);
      cohort.push({
        case: stripMd(cells[1] ?? ''),
        prUrl: link?.[2] ?? null,
        prLabel: link?.[1] ?? stripMd(prCell),
        title: stripMd(prCell.replace(/\[[^\]]+\]\([^)]+\)/, '').replace(/^\s*·\s*/, '')),
      });
    }
  }
  return { name, path, title: stripMd(title), byline, lead: lead.slice(0, 6), sections, words, cohort };
}

function stripMd(s: string): string {
  return s
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function countWords(l: string): number {
  const t = stripMd(l.replace(/^\|.*\|$/, (m) => m.replace(/\|/g, ' ')));
  return t ? t.split(/\s+/).filter((w) => /\w/.test(w)).length : 0;
}

/** Jobs from verification/jobs and their results from the per-day result indexes. */
export function pullJobs(git: GitAt): RawJob[] {
  const jobPaths = git.list('verification/jobs').filter((p) => p.endsWith('.json') && !p.includes('/schema/'));
  const indexPaths = git.list('verification/results').filter((p) => /\/\d{4}\/\d{2}\/\d{2}\/index\.json$/.test(p));
  const files = git.readMany([...jobPaths, ...indexPaths]);
  const results = new Map<string, any>();
  for (const p of indexPaths) {
    const idx = JSON.parse(files.get(p) ?? '{}');
    for (const r of idx.results ?? []) results.set(r.id, r);
  }
  const jobs: RawJob[] = [];
  for (const p of jobPaths) {
    let j: any;
    try {
      j = JSON.parse(files.get(p) ?? 'null');
    } catch {
      continue;
    }
    if (!j?.id) continue;
    const r = results.get(j.id);
    const capabilities: string[] = j.labels?.capability ?? j.capabilities ?? [];
    jobs.push({
      id: j.id,
      title: String(j.title ?? j.id).replace(/\s+/g, ' ').trim(),
      purpose: j.purpose ?? j.kind ?? null,
      capabilities: capabilities.map(String),
      submittedAt: j.submitted?.at ? new Date(j.submitted.at).toISOString() : null,
      session: j.submitted?.session ?? null,
      run: j.submitted?.run ?? null,
      status: r?.status ?? null,
      startedAt: r?.startedAt ? new Date(r.startedAt).toISOString() : null,
      finishedAt: r?.finishedAt ? new Date(r.finishedAt).toISOString() : null,
      wallSeconds: r?.wallSeconds ?? null,
      summary: r?.summary ?? null,
    });
  }
  return jobs.sort((a, b) => a.id.localeCompare(b.id));
}

/** Landing attempts, from loop-summaries/<run>/landings.jsonl on disk. */
export function pullLandings(repo: string): RawLanding[] {
  const dir = join(repo, SUMMARIES);
  if (!existsSync(dir)) return [];
  const out: RawLanding[] = [];
  for (const run of readdirSync(dir)) {
    const p = join(dir, run, 'landings.jsonl');
    if (!existsSync(p)) continue;
    for (const line of readFileSync(p, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const d = JSON.parse(line);
        out.push({
          run: d.run ?? run,
          attempt: d.attempt ?? '',
          entry: d.phase?.entry ?? null,
          stage: d.phase?.stage ?? null,
          opened: d.opened ?? null,
          closed: d.closed ?? null,
          outcome: d.outcome ?? null,
        });
      } catch {
        /* a torn last line is skipped */
      }
    }
  }
  return out.sort((a, b) => (a.closed ?? '').localeCompare(b.closed ?? '') || a.run.localeCompare(b.run));
}

/**
 * What runs now, built from the queue: each unfinished entry whose current step has started and not
 * landed, with the session the queue's session table says is working on it.
 */
export function sampleLiveState(q: any, cases: RawCase[], families: RawFamily[], jobs: RawJob[], at: string): RawLiveState {
  const sessions: Record<string, any> = q?.sessions ?? {};
  const running: RawLiveState['running'] = [];
  for (const c of cases.filter((c) => !c.deadLetter && (c.state === 'generate' || c.state === 'setup' || c.state === 'domain' || c.state === 'land'))) {
    const phase = c.state;
    const run = c.runs[phase] ?? null;
    let session: string | null = null;
    let since: string | null = null;
    let client: string | null = null;
    for (const [sid, s] of Object.entries<any>(sessions)) {
      for (const w of s.worked ?? []) {
        if (w.entry === c.name && w.phase === phase && (!since || w.started > since)) {
          session = sid;
          since = w.started;
          client = s.client ?? null;
        }
      }
    }
    const model = c.settings[`${phase}.model`] ?? c.settings.model ?? (phase === 'setup' ? c.settings.setup : phase === 'generate' ? c.settings.generate : null) ?? null;
    const effort = c.settings[`${phase}.effort`] ?? c.settings.effort ?? (phase === 'setup' ? c.settings.setupEffort : phase === 'generate' ? c.settings.generateEffort : null) ?? null;
    running.push({ entry: c.name, phase, run, session, client: client ?? c.settings.client ?? null, model, effort, since, headless: false });
  }
  const queued = cases.filter((c) => !c.deadLetter && c.state === 'queued').length;
  const recentJobs = [...jobs]
    .sort((a, b) => (b.finishedAt ?? b.submittedAt ?? '').localeCompare(a.finishedAt ?? a.submittedAt ?? ''))
    .slice(0, 5)
    .map((j) => j.id);
  return {
    asOf: at,
    hold: q?.hold ? { since: q.hold.since, reason: q.hold.reason } : null,
    turn: { family: q?.families?.active ?? null, since: q?.families?.since ?? null },
    running,
    queued,
    queuedFamilies: families.filter((f) => f.state !== 'done' && f.state !== 'active').length,
    lastLanding: { at: q?.landings?.at ?? null, run: q?.landings?.run ?? null, n: q?.landings?.n ?? 0 },
    recentJobs,
  };
}
