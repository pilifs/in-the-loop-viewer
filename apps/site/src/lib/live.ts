/**
 * The live tier, read side. FactoryLive (in the ingest Worker) holds the live view model; the site owns
 * rendering, so it derives each live section's input from the live view and the current snapshot,
 * hashes it, and serves the HTML at /f/<section>/<hash>, immutable. Pages poll /live/state.json and
 * fetch a fragment only when its hash moves.
 */
import { env } from 'cloudflare:workers';
import {
  contentHash, freshness, LIVE_PROTOCOL_VERSION,
  type CaseDoc, type FactoryLiveRpc, type Freshness, type LiveSection, type LiveStateDoc, type LiveView, type QueueDoc, type RecentDoc,
  type SnapshotDoc, type StepState,
} from '@loop/contract';
import { maybeDoc, doc, snapshot as currentSnapshot } from './store.ts';

const VIEW_TIMEOUT_MS = 1500;

function namespace(): DurableObjectNamespace | null {
  return ((env as unknown as { FACTORY_LIVE?: DurableObjectNamespace }).FACTORY_LIVE) ?? null;
}

export function liveStub(tenant: string): FactoryLiveRpc | null {
  const ns = namespace();
  if (!ns) return null;
  try {
    return ns.get(ns.idFromName(tenant)) as unknown as FactoryLiveRpc;
  } catch {
    return null;
  }
}

/** The live view, or null when FactoryLive can't be reached (pages then show an unknown live status). */
export async function liveView(tenant: string, opts: { viewer?: boolean } = {}): Promise<LiveView | null> {
  const stub = liveStub(tenant);
  if (!stub) return null;
  try {
    return await Promise.race([
      stub.view(opts),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), VIEW_TIMEOUT_MS)),
    ]);
  } catch {
    return null;
  }
}

// ---- section models -----------------------------------------------------------------------------------

export interface RunningAgent {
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
}

export interface QueueHeadModel {
  active: QueueDoc['active'];
  running: Record<string, string>; // run → step running now
}

export interface LiveModels {
  view: LiveView | null;
  freshness: Freshness;
  asOf: string | null;
  now: NowModel;
  jobs: JobsModel;
  queueHead: QueueHeadModel;
  snapshot: SnapshotDoc;
}

/** A run's display label: the member label from its family ("Commons Pool #452"), else its title. */
function runLabel(c: CaseDoc | null, runId: string): string {
  if (!c) return runId;
  const m = c.parent?.members.find((x) => x.run === runId);
  return m?.label ?? c.title;
}

export async function liveModels(tenant: string, view?: LiveView | null): Promise<LiveModels> {
  const snap = await currentSnapshot(tenant);
  const v = view === undefined ? await liveView(tenant) : view;
  const state = v?.state ?? null;
  const agents: RunningAgent[] = (state?.agents ?? []).map((a) => ({ ...a }));
  const primary = agents.find((a) => !a.headless) ?? agents[0] ?? null;
  const c = primary ? await maybeDoc(tenant, 'case', `cases/${primary.run}`, snap) : null;
  const label = primary ? runLabel(c, primary.run) : null;
  const queue = await doc(tenant, 'queue', 'queue', snap);
  const recent = await doc(tenant, 'recent', 'recent', snap);
  const parentTitle = c?.parent?.title;
  const now: NowModel = {
    idle: agents.length === 0,
    run: primary
      ? { id: primary.run, title: parentTitle && label ? `${shortTitle(parentTitle)} · ${label}` : (c?.title ?? primary.run), label: label ?? primary.run, brief: c?.parent?.run ?? primary.run }
      : null,
    label: primary && label ? `${primary.step} · ${label}`.toUpperCase() : null,
    steps: c?.steps ?? [],
    current: primary?.step ?? null,
    agents,
    since: primary?.since ?? null,
    queued: state?.queued ?? queue.startable,
    lastLanding: state?.lastLanding ?? null,
    hold: state?.hold ?? null,
  };
  const running: Record<string, string> = {};
  for (const a of agents) running[a.run] = a.step;
  return {
    view: v,
    freshness: freshness(v?.asOf ?? null, Date.now()),
    asOf: v?.asOf ?? null,
    now,
    jobs: { jobs: recent.jobs.slice(0, 5) },
    queueHead: { active: queue.active, running },
    snapshot: snap,
  };
}

/** "Do concurrency proofs transfer…" → a short family name for the Right-now heading. */
function shortTitle(t: string): string {
  return t.length > 40 ? `${t.slice(0, 38).replace(/\s+\S*$/, '')}…` : t;
}

/** Section inputs: what each fragment renders from. Hashing them names the fragment. */
export function sectionInputs(m: LiveModels): Partial<Record<LiveSection, unknown>> {
  return {
    now: { s: m.snapshot.id, now: m.now },
    jobs: { s: m.snapshot.id, jobs: m.jobs },
    'queue-head': { s: m.snapshot.id, q: m.queueHead },
  };
}

export async function sectionHashes(m: LiveModels): Promise<Partial<Record<LiveSection, string>>> {
  const out: Partial<Record<LiveSection, string>> = {};
  for (const [k, input] of Object.entries(sectionInputs(m))) out[k as LiveSection] = (await contentHash(input)).slice(0, 20);
  return out;
}

export async function stateDoc(tenant: string, m: LiveModels): Promise<LiveStateDoc> {
  const sessions: Record<string, number> = {};
  for (const [id, s] of Object.entries(m.view?.sessions ?? {})) sessions[id] = s.lastSeq;
  return {
    v: LIVE_PROTOCOL_VERSION,
    tenant,
    asOf: m.asOf,
    servedAt: new Date().toISOString(),
    snapshot: m.snapshot.id,
    liveSeq: m.view?.liveSeq ?? 0,
    sections: await sectionHashes(m),
    sessions,
    now: { label: m.now.label, run: m.now.run?.id ?? null, step: m.now.current, agents: m.now.agents.length, idle: m.now.idle },
    counters: { queued: m.now.queued },
    logsPaused: m.view?.logsPaused ?? false,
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
