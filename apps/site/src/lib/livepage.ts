/**
 * The Live page's loader: which case is running, which agent is selected (?agent= a step name, or a
 * session id prefix for any recent log), its session facts and the newest log events.
 */
import { LOG_INLINE_EVENTS, type CaseDoc, type LogEventRecord, type SessionDoc } from '@loop/contract';
import { liveChrome } from './page.ts';
import { doc, maybeDoc } from './store.ts';
import { liveStub } from './live.ts';

export interface AgentEntry {
  key: string; // what ?agent= takes
  name: string;
  step: string;
  running: boolean;
  headless: boolean;
  meta: string;
  session: string | null;
}

export async function loadLive(tenant: string, url: URL) {
  const c = await liveChrome(tenant);
  const view = c.live.view;
  const now = c.live.now;
  const primary = now.agents.find((a) => !a.headless) ?? now.agents[0] ?? null;
  const runId = primary?.run ?? null;
  const [caseDoc, queue, recent] = await Promise.all([
    runId ? maybeDoc(tenant, 'case', `cases/${runId}`, c.snap) : Promise.resolve(null as CaseDoc | null),
    doc(tenant, 'queue', 'queue', c.snap),
    doc(tenant, 'recent', 'recent', c.snap),
  ]);

  // Agents: the case's configured steps, with the live ones marked running.
  const agents: AgentEntry[] = [];
  const seen = new Set<string>();
  for (const a of now.agents.filter((x) => x.run === runId)) {
    seen.add(a.step + (a.headless ? ':h' : ''));
    agents.push({
      key: a.headless ? `${a.step}-headless` : a.step,
      name: a.headless ? `${cap(a.step)} (headless)` : cap(a.step),
      step: a.step,
      running: true,
      headless: a.headless,
      meta: [a.client, a.model?.replace(/^claude-/, ''), a.effort].filter(Boolean).join(' · '),
      session: a.session,
    });
  }
  for (const a of caseDoc?.agents ?? []) {
    if (seen.has(a.step)) continue;
    seen.add(a.step);
    agents.push({ key: a.step, name: cap(a.step), step: a.step, running: false, headless: false, meta: [a.client, a.model?.replace(/^claude-/, ''), a.effort].filter(Boolean).join(' · '), session: a.session });
  }

  // Selection: ?agent=<step> or ?agent=<session id prefix>; default the running, non-headless agent.
  const want = url.searchParams.get('agent');
  const sessionIds = Object.keys(view?.sessions ?? {});
  let selected: AgentEntry | null = agents.find((a) => a.key === want) ?? null;
  let session: string | null = selected?.session ?? null;
  if (!selected && want && /^[0-9a-f-]{8,40}$/.test(want)) {
    session = sessionIds.find((s) => s.startsWith(want)) ?? null;
  }
  if (!selected && !session) {
    selected = agents.find((a) => a.running && !a.headless) ?? agents[0] ?? null;
    session = selected?.session ?? null;
  }

  const stub = liveStub(tenant);
  const info = session ? view?.sessions[session] ?? null : null;
  let events: LogEventRecord[] = [];
  if (stub && info && !view?.logsPaused) {
    const from = Math.max(info.firstSeq, info.lastSeq - LOG_INLINE_EVENTS + 1);
    events = await stub.log(session!, from, info.lastSeq);
  }
  const sessionDoc: SessionDoc | null = session ? await maybeDoc(tenant, 'session', `sessions/${session}`, c.snap) : null;

  // Recent logs readable here: sessions the live tier holds, newest first.
  const logs = Object.entries(view?.sessions ?? {})
    .sort((a, b) => (b[1].lastAt ?? '').localeCompare(a[1].lastAt ?? ''))
    .slice(0, 6)
    .map(([id, s]) => ({ id, lastAt: s.lastAt, step: s.step, events: s.lastSeq - s.firstSeq + 1 }));

  return { c, view, now, primary, caseDoc, queue, recent, agents, selected, session, info, events, sessionDoc, logs };
}

function cap(s: string): string {
  return s ? s[0]!.toUpperCase() + s.slice(1) : s;
}

export type LiveData = Awaited<ReturnType<typeof loadLive>>;
