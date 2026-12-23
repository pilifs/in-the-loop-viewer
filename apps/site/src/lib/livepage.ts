/**
 * The Live page's loader: builds a cacheable shell (never inlining cached log text) with
 * streamId-scoped agents, separate case/session references, support for idle → first-run without
 * a case doc, simultaneous agents in the same phase, session reuse across legs, and explicitly
 * selected ended streams.
 */
import type { CaseDoc, LiveSessionInfo, SessionDoc } from '@loop/contract';
import { liveChrome } from './page.ts';
import { doc, maybeDoc } from './store.ts';

export interface AgentEntry {
  /** Query value for ?agent= (12-hex streamId prefix when available, else unique step key). */
  key: string;
  /** Stream identifier used to fetch /live/log/<stream>/<from>-<to>. */
  streamId: string | null;
  /** Separate case / run reference. */
  run: string | null;
  /** Separate session reference (may be reused across distinct streamIds). */
  session: string | null;
  name: string;
  step: string;
  running: boolean;
  headless: boolean;
  meta: string;
  firstSeq: number;
  lastSeq: number;
  lastAt: string | null;
  since: string | null;
  dropped: number;
}

export interface RecentStreamEntry {
  key: string;
  streamId: string;
  session: string | null;
  run: string | null;
  step: string | null;
  lastAt: string | null;
  events: number;
  dropped: number;
  running: boolean;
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

  const sessionMap = view?.sessions ?? {};
  const findInfo = (streamId?: string | null, session?: string | null): LiveSessionInfo | null => {
    if (streamId && sessionMap[streamId]) return sessionMap[streamId]!;
    if (!streamId && session && !sessionMap[session]?.streamId) return sessionMap[session] ?? null;
    if (streamId) {
      for (const s of Object.values(sessionMap)) if (s.streamId === streamId) return s;
    }
    return null;
  };

  // Count how many live agents share each (step, headless) bucket so simultaneous agents get clear labels.
  const stepCounts = new Map<string, number>();
  for (const a of now.agents) {
    const bucket = `${a.step}:${a.headless ? 'h' : 'm'}`;
    stepCounts.set(bucket, (stepCounts.get(bucket) ?? 0) + 1);
  }
  const stepOrdinal = new Map<string, number>();

  const agents: AgentEntry[] = [];
  const seenStreams = new Set<string>();
  const seenSteps = new Set<string>();
  for (const a of now.agents) {
    const streamId = a.streamId ?? a.session ?? null;
    const info = findInfo(streamId, a.session);
    const bucket = `${a.step}:${a.headless ? 'h' : 'm'}`;
    const ord = (stepOrdinal.get(bucket) ?? 0) + 1;
    stepOrdinal.set(bucket, ord);
    const dup = (stepCounts.get(bucket) ?? 0) > 1;
    const key = streamId
      ? streamId.slice(0, 12)
      : dup
        ? `${a.headless ? `${a.step}-headless` : a.step}-${ord}`
        : a.headless
          ? `${a.step}-headless`
          : a.step;
    const baseName = a.headless ? `${cap(a.step)} (headless)` : cap(a.step);
    const name = dup ? `${baseName} #${ord}` : baseName;
    if (streamId) seenStreams.add(streamId);
    seenSteps.add(a.step);
    const metaParts = [
      a.run && a.run !== runId ? a.run : null,
      a.client,
      a.model?.replace(/^claude-/, ''),
      a.effort,
      streamId && dup ? streamId.slice(0, 8) : null,
    ].filter(Boolean);
    agents.push({
      key,
      streamId,
      run: a.run,
      session: a.session,
      name,
      step: a.step,
      running: true,
      headless: a.headless,
      meta: metaParts.join(' · '),
      firstSeq: info?.firstSeq ?? 0,
      lastSeq: info?.lastSeq ?? 0,
      lastAt: info?.lastAt ?? a.since,
      since: a.since,
      dropped: info?.dropped ?? 0,
    });
  }

  for (const a of caseDoc?.agents ?? []) {
    if (seenSteps.has(a.step)) continue;
    const info = findInfo(null, a.session);
    const streamId = info?.streamId ?? a.session ?? null;
    if (streamId && seenStreams.has(streamId)) continue;
    seenSteps.add(a.step);
    if (streamId) seenStreams.add(streamId);
    agents.push({
      key: streamId ? streamId.slice(0, 12) : a.step,
      streamId,
      run: runId,
      session: a.session,
      name: cap(a.step),
      step: a.step,
      running: false,
      headless: false,
      meta: [a.client, a.model?.replace(/^claude-/, ''), a.effort].filter(Boolean).join(' · '),
      firstSeq: info?.firstSeq ?? 0,
      lastSeq: info?.lastSeq ?? 0,
      lastAt: info?.lastAt ?? null,
      since: null,
      dropped: info?.dropped ?? 0,
    });
  }

  // Recent streams held by FactoryLive, newest first (keyed by streamId so reused sessions remain separate).
  const logs: RecentStreamEntry[] = Object.entries(sessionMap)
    .sort((a, b) => (b[1].lastAt ?? '').localeCompare(a[1].lastAt ?? '') || a[0].localeCompare(b[0]))
    .slice(0, 12)
    .map(([id, s]) => {
      const sid = s.streamId || id;
      return {
        key: sid.slice(0, 12),
        streamId: sid,
        session: s.session ?? null,
        run: s.entry ?? null,
        step: s.step ?? null,
        lastAt: s.lastAt,
        events: s.lastSeq >= s.firstSeq && s.firstSeq > 0 ? s.lastSeq - s.firstSeq + 1 : 0,
        dropped: s.dropped ?? 0,
        running: agents.some((a) => a.running && (a.streamId === sid || (a.session && a.session === s.session && !a.streamId))),
      };
    });

  // Selection: match ?agent= against exact key, step name, streamId prefix, or session prefix.
  const want = url.searchParams.get('agent');
  let selected: AgentEntry | null = null;
  let streamId: string | null = null;
  let session: string | null = null;
  let info: LiveSessionInfo | null = null;

  if (want) {
    selected =
      agents.find((a) => a.key === want) ??
      agents.find((a) => a.streamId && a.streamId.startsWith(want)) ??
      agents.find((a) => a.step === want) ??
      agents.find((a) => !view?.epoch && a.session && a.session.startsWith(want)) ??
      null;
    if (selected) {
      streamId = selected.streamId;
      session = selected.session;
      info = findInfo(streamId, session);
    } else {
      const logHit =
        logs.find((l) => l.key === want || l.streamId.startsWith(want)) ??
        logs.find((l) => !view?.epoch && l.session && l.session.startsWith(want)) ??
        null;
      if (logHit) {
        streamId = logHit.streamId;
        session = logHit.session ?? logHit.streamId;
        info = sessionMap[logHit.streamId] ?? null;
        // Keep explicitly selected ended stream visible in the roster!
        selected = {
          key: logHit.key,
          streamId: logHit.streamId,
          run: logHit.run,
          session: logHit.session,
          name: logHit.step ? `${cap(logHit.step)} (ended)` : `Stream ${logHit.key.slice(0, 8)}`,
          step: logHit.step ?? 'stream',
          running: logHit.running,
          headless: false,
          meta: [logHit.run, logHit.session ? `session ${logHit.session.slice(0, 8)}` : null].filter(Boolean).join(' · '),
          firstSeq: info?.firstSeq ?? 0,
          lastSeq: info?.lastSeq ?? 0,
          lastAt: info?.lastAt ?? null,
          since: null,
          dropped: info?.dropped ?? 0,
        };
      }
    }
  }

  if (!selected && !streamId && !want) {
    selected = agents.find((a) => a.running && !a.headless) ?? agents[0] ?? null;
    streamId = selected?.streamId ?? null;
    session = selected?.session ?? null;
    info = findInfo(streamId, session);
  }

  const sessionDoc: SessionDoc | null = session ? await maybeDoc(tenant, 'session', `sessions/${session}`, c.snap) : null;

  // Never inline raw log text into the cacheable /live HTML shell — <agent-log> fetches rows via no-store /live/log/…
  return {
    c,
    view,
    now,
    primary,
    caseDoc,
    queue,
    recent,
    agents,
    selected,
    streamId,
    session,
    info,
    sessionDoc,
    logs,
    explicitSelection: Boolean(want),
  };
}

function cap(s: string): string {
  return s ? s[0]!.toUpperCase() + s.slice(1) : s;
}

export type LiveData = Awaited<ReturnType<typeof loadLive>>;
