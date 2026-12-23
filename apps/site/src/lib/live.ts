/**
 * The live tier, read side. FactoryLive (in the ingest Worker) holds the live view model; the site owns
 * rendering, so it derives each live section's input from the live view and the current snapshot,
 * hashes it, and serves the HTML at /f/<section>/<hash>, immutable. Pages poll /live/state.json and
 * fetch a fragment only when its hash moves — or atomically adopt a newer published snapshot.
 */
import { env } from 'cloudflare:workers';
import {
  activityLabel, contentHash, freshness, type PooledActivity, LIVE_PROTOCOL_VERSION,
  type CaseDoc, type FactoryLiveRpc, type Freshness, type LiveSection, type LiveStateDoc,
  type LiveStreamSummary, type LiveView, type Pointer, type QueueDoc, type RecentDoc,
  type SnapshotDoc, type StepState,
} from '@loop/contract';
import { activeEpoch, doc, maybeDoc, pointer, snapshot as currentSnapshot } from './store.ts';

const VIEW_TIMEOUT_MS = 1500;

function namespace(): DurableObjectNamespace | null {
  return ((env as unknown as { FACTORY_LIVE?: DurableObjectNamespace }).FACTORY_LIVE) ?? null;
}

export function liveStub(tenant: string, epoch?: string | null): FactoryLiveRpc | null {
  const ns = namespace();
  if (!ns) return null;
  try {
    const name = epoch ? `${tenant}:e:${epoch}` : tenant;
    return ns.get(ns.idFromName(name)) as unknown as FactoryLiveRpc;
  } catch {
    return null;
  }
}

/** The live view, or null when FactoryLive can't be reached (pages then show an unknown live status). */
export async function liveView(
  tenant: string,
  opts: { viewer?: boolean; epoch?: string | null } = {},
): Promise<LiveView | null> {
  const epoch = opts.epoch === undefined ? await activeEpoch(tenant) : opts.epoch;
  const stub = liveStub(tenant, epoch);
  if (!stub) return null;
  try {
    return await Promise.race([
      stub.view({ viewer: opts.viewer }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), VIEW_TIMEOUT_MS)),
    ]);
  } catch {
    return null;
  }
}

// ---- section models -----------------------------------------------------------------------------------

export interface RunningAgent {
  streamId?: string;
  step: string;
  run: string;
  session: string | null;
  model: string | null;
  effort: string | null;
  client: string | null;
  since: string | null;
  headless: boolean;
}

export interface NowModel {
  activity?: PooledActivity;
  idle: boolean;
  run: { id: string; title: string; label: string; brief: string | null } | null;
  /** "DOMAIN · COMMONS POOL #452": the menu and the chip's label. */
  label: string | null;
  steps: Array<{ name: string; state: StepState }>;
  current: string | null;
  agents: RunningAgent[];
  since: string | null;
  queued: number;
  lastLanding: { at: string | null; run: string | null } | null;
  hold: { since: string; reason: string } | null;
}

export interface JobsModel {
  jobs: RecentDoc['jobs'];
  /** Whether jobs come from live telemetry or the last-known snapshot; never mislabel snapshot jobs as live. */
  source: 'live' | 'snapshot';
  asOf: string | null;
}

export interface QueueHeadModel {
  active: QueueDoc['active'];
  running: Record<string, string>; // run → step running now
  /** Who is next in line while nobody has the turn. */
  next?: { id: string; title: string | null };
}

export interface LiveModels {
  view: LiveView | null;
  freshness: Freshness;
  asOf: string | null;
  now: NowModel;
  jobs: JobsModel;
  queueHead: QueueHeadModel;
  snapshot: SnapshotDoc;
  pointer: Pointer;
  epoch: string | null;
}

/** A run's display label: the member label from its family ("Commons Pool #452"), else its title. */
function runLabel(c: CaseDoc | null, runId: string): string {
  if (!c) return runId;
  const m = c.parent?.members.find((x) => x.run === runId);
  return m?.label ?? c.title;
}

/** A delayed RPC may describe an earlier epoch. Resolve no names from that
 * roster, even when the caller requested a previously known stream. */
function scopedView(ptr: Pointer, view: LiveView | null): LiveView | null {
  if (!ptr.guarded) return view;
  if (!view || !ptr.epoch || view.epoch !== ptr.epoch || view.tenant !== ptr.tenant) return null;
  const asOf = view.state?.asOf;
  if (!asOf || !/T\d{2}:\d{2}:00Z$/.test(asOf)) return null;
  const activity = view.state?.activity;
  return {
    v: 1, tenant: ptr.tenant, epoch: ptr.epoch, asOf, liveSeq: view.liveSeq, watched: view.watched,
    sessions: {}, logsPaused: true, resumeCutoff: null,
    state: {
      asOf, ...(activity && { activity }), agents: [], hold: null, turn: { group: null, since: null },
      queued: 0, queuedGroups: 0, lastLanding: { at: null, run: null, n: 0 }, recentJobs: [],
    },
  };
}

export async function liveModels(tenant: string, view?: LiveView | null): Promise<LiveModels> {
  const ptr = await pointer(tenant);
  const [snap, epoch] = await Promise.all([
    currentSnapshot(tenant, ptr.snapshot),
    ptr.epoch ? Promise.resolve(ptr.epoch) : activeEpoch(tenant),
  ]);
  const v = scopedView(ptr, view === undefined ? await liveView(tenant, { epoch }) : view);
  const state = v?.state ?? null;
  const agents: RunningAgent[] = (state?.agents ?? []).map((a) => ({ ...a }));
  const primary = agents.find((a) => !a.headless) ?? agents[0] ?? null;
  const c = primary ? await maybeDoc(tenant, 'case', `cases/${primary.run}`, snap) : null;
  const label = primary ? runLabel(c, primary.run) : null;
  const [queue, recent] = await Promise.all([
    doc(tenant, 'queue', 'queue', snap),
    doc(tenant, 'recent', 'recent', snap),
  ]);
  const parentTitle = c?.parent?.title;
  const steps: Array<{ name: string; state: StepState }> = c?.steps
    ? c.steps.map((s) => ({
        name: s.name,
        state: agents.some((a) => a.run === primary?.run && a.step === s.name) ? 'running' : s.state,
      }))
    : primary
      ? [{ name: primary.step, state: 'running' }]
      : [];
  const activity = state?.activity;
  const now: NowModel = {
    ...(activity && { activity }),
    idle: !activity && agents.length === 0,
    run: primary
      ? {
          id: primary.run,
          title: parentTitle && label ? `${shortTitle(parentTitle)} · ${label}` : (c?.title ?? primary.run),
          label: label ?? primary.run,
          brief: c?.parent?.run ?? primary.run,
        }
      : null,
    label: activity ? activityLabel(activity) : primary && label ? `${primary.step} · ${label}`.toUpperCase() : null,
    steps,
    current: primary?.step ?? null,
    agents,
    since: primary?.since ?? null,
    queued: state?.queued ?? queue.startable,
    lastLanding: state?.lastLanding ?? null,
    hold: state?.hold ?? null,
  };
  const running: Record<string, string> = {};
  for (const a of agents) running[a.run] = a.step;

  // Report live vs last-known snapshot jobs accurately; never claim snapshot jobs are current from a server clock.
  const liveJobIds = state?.recentJobs ?? [];
  const hasLiveJobs = liveJobIds.length > 0;
  const recentById = new Map(recent.jobs.map((j) => [j.id, j]));
  const jobs: JobsModel = hasLiveJobs
    ? {
        source: 'live',
        asOf: state!.asOf ?? v?.asOf ?? null,
        jobs: liveJobIds.slice(0, 5).map((id) => {
          const snapJob = recentById.get(id);
          return snapJob
            ? { ...snapJob }
            : { id, kind: 'job', subject: id, status: 'live (pending snapshot)', at: null };
        }),
      }
    : {
        source: 'snapshot',
        asOf: snap.createdFrom.at,
        jobs: recent.jobs.slice(0, 5),
      };

  return {
    view: v,
    freshness: freshness(v?.asOf ?? null, Date.now()),
    asOf: v?.asOf ?? null,
    now,
    jobs,
    queueHead: { active: queue.active, running, ...(!queue.active && queue.waiting[0] && { next: { id: queue.waiting[0].id, title: queue.waiting[0].title } }) },
    snapshot: snap,
    pointer: ptr,
    epoch: epoch ?? v?.epoch ?? null,
  };
}

/** "Do concurrency proofs transfer…" → a short family name for the Right-now heading. */
function shortTitle(t: string): string {
  return t.length > 40 ? `${t.slice(0, 38).replace(/\s+\S*$/, '')}…` : t;
}

/** Section inputs: what each fragment renders from. Hashing them names the fragment. */
export function sectionInputs(m: LiveModels): Partial<Record<LiveSection, unknown>> {
  return {
    now: { s: m.snapshot.id, g: m.pointer.generation ?? 1, now: m.now },
    jobs: { s: m.snapshot.id, g: m.pointer.generation ?? 1, jobs: m.jobs },
    'queue-head': { s: m.snapshot.id, g: m.pointer.generation ?? 1, q: m.queueHead },
  };
}

export async function sectionHashes(m: LiveModels): Promise<Partial<Record<LiveSection, string>>> {
  const out: Partial<Record<LiveSection, string>> = {};
  for (const [k, input] of Object.entries(sectionInputs(m))) out[k as LiveSection] = (await contentHash(input)).slice(0, 20);
  return out;
}

export async function stateDoc(tenant: string, m: LiveModels): Promise<LiveStateDoc> {
  const sessions: Record<string, number> = {};
  const streams: Record<string, LiveStreamSummary> = {};
  const pooled = Boolean(m.pointer.guarded || m.now.activity);
  const agents = pooled ? [] : m.now.agents;
  const runningByStream = new Map<string, RunningAgent>();
  const runningBySession = new Map<string, RunningAgent>();

  for (const a of agents) {
    if (a.streamId) runningByStream.set(a.streamId, a);
    if (!a.streamId && a.session) runningBySession.set(a.session, a);
  }

  for (const [id, s] of Object.entries(pooled ? {} : m.view?.sessions ?? {})) {
    const key = s.streamId || id;
    const match = runningByStream.get(key) ?? (!s.streamId && s.session ? runningBySession.get(s.session) : undefined);
    sessions[key] = s.lastSeq;
    if (!s.streamId && s.session && s.session !== key && !(s.session in sessions)) {
      sessions[s.session] = s.lastSeq;
    }
    streams[key] = {
      streamId: key,
      session: s.session ?? match?.session ?? null,
      entry: s.entry ?? match?.run ?? null,
      phase: s.step ?? match?.step ?? null,
      firstSeq: s.firstSeq,
      lastSeq: s.lastSeq,
      lastAt: s.lastAt,
      since: s.since ?? match?.since ?? null,
      endedAt: s.endedAt ?? null,
      dropped: s.dropped ?? 0,
      running: m.view?.state ? Boolean(match) : Boolean(s.running && !s.endedAt),
      headless: match?.headless ?? s.headless ?? false,
      model: match?.model ?? s.model ?? null,
      effort: match?.effort ?? s.effort ?? null,
      client: match?.client ?? s.client ?? null,
    };
  }

  // Include active agents from live-state even before their first log event arrives (idle -> first run).
  for (const a of agents) {
    const key = a.streamId ?? a.session ?? `${a.run}:${a.step}${a.headless ? ':h' : ''}`;
    if (!streams[key]) {
      streams[key] = {
        streamId: key,
        session: a.session,
        entry: a.run,
        phase: a.step,
        firstSeq: 0,
        lastSeq: 0,
        lastAt: a.since,
        since: a.since,
        endedAt: null,
        dropped: 0,
        running: true,
        headless: a.headless,
        model: a.model,
        effort: a.effort,
        client: a.client,
      };
    }
  }

  return {
    v: LIVE_PROTOCOL_VERSION,
    ...(m.pointer.guarded && { guarded: true }),
    ...(m.now.activity && { activity: m.now.activity }),
    tenant,
    epoch: m.epoch,
    generation: m.pointer.generation ?? m.snapshot.generation ?? 1,
    asOf: m.asOf,
    snapshotAt: m.snapshot.createdFrom.at,
    servedAt: new Date().toISOString(),
    snapshot: m.snapshot.id,
    viewerHash: m.snapshot.documents.viewer ?? null,
    browseHash: m.snapshot.documents.browse ?? null,
    liveSeq: m.view?.liveSeq ?? 0,
    sections: await sectionHashes(m),
    sessions,
    streams,
    now: pooled ? {
      label: m.now.activity ? activityLabel(m.now.activity) : null, run: null, step: null,
      agents: 0, idle: !m.now.activity,
    } : {
      label: m.now.label,
      run: m.now.run?.id ?? null,
      step: m.now.current,
      agents: m.now.agents.length,
      idle: m.now.idle,
    },
    counters: { queued: pooled ? 0 : m.now.queued },
    liveJobs:
      !pooled && m.jobs.source === 'live' && m.jobs.asOf
        ? {
            asOf: m.jobs.asOf,
            ids: m.jobs.jobs.map((j) => j.id),
          }
        : null,
    logsPaused: m.view?.logsPaused ?? true,
    resumeCutoff: m.view?.resumeCutoff ?? null,
  };
}

/** What the Right-now section needs beyond the live models: all from the snapshot, so covered by its id. */
export async function nowContext(tenant: string, m: LiveModels) {
  const snap = m.snapshot;
  const [recent, copy] = await Promise.all([doc(tenant, 'recent', 'recent', snap), doc(tenant, 'copy', 'copy', snap)]);
  const has = (name: string) => name in snap.documents;
  const last = recent.sessions[0];
  return {
    hasBrief: !!m.now.run && has(`briefs/${m.now.run.brief}`),
    lastSession: last ? { label: last.label, run: last.run, ended: last.ended, brief: !!last.run && has(`briefs/${last.run}`) } : null,
    idleCopy: copy.blocks['live.idle']?.text ?? '',
  };
}
