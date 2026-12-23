import { expect, it } from 'vitest';
import { stateDoc, type LiveModels } from '../src/lib/live.ts';

it('keeps an ended leg ended when its session resumes in another leg before first output', async () => {
  const a = 'a'.repeat(32);
  const b = 'b'.repeat(32);
  const session = 'shared';
  const endedAt = '2026-12-09T10:30:00.000Z';
  const agent = { streamId: b, run: 'second', session, step: 'setup', since: endedAt };
  const models = {
    snapshot: { id: 'one', createdFrom: { at: endedAt }, documents: {} },
    pointer: { generation: 1 }, epoch: 'e'.repeat(32),
    view: { state: { agents: [agent] }, sessions: {
      [a]: { streamId: a, session, firstSeq: 1, lastSeq: 13, running: false, endedAt },
    } },
    now: { agents: [agent], run: { id: 'second' } },
    jobs: { source: 'snapshot' }, queueHead: {},
  } as unknown as LiveModels;
  for (const state of [await stateDoc('in-the-loop', models), await stateDoc('in-the-loop', structuredClone(models))]) {
    expect(state.streams[a]).toMatchObject({ running: false, lastSeq: 13, endedAt });
    expect(state.streams[b]).toMatchObject({ running: true, lastSeq: 0, endedAt: null, session });
    expect(state.sessions[session]).toBeUndefined();
  }
});

it('keeps previous stream names out of pooled activity and uses local phase labels', async () => {
  const { activityPanel } = await import('../../../packages/client/src/screens/publication.ts');
  const { adapter } = await import('@loop/adapter-in-the-loop');
  const asOf = '2026-12-15T11:00:00Z';
  for (const [phase, expected] of [['running','Running proofs'], ['checking','Checking results']] as const) {
    const activity = { v: 1 as const, phase, tool: 'proof' as const, asOf };
    const live = adapter.toLive('live-state', {activity, asOf, turn: {}, running: []})!;
    const m = {
      snapshot: { id: 'one', createdFrom: { at: asOf }, documents: {} },
      pointer: { generation: 7 }, epoch: 'e'.repeat(32),
      view: { ...live, sessions: { 'prior-stream': { session: 'prior-stream' } } },
      now: { agents: [], activity: live.state!.activity },
      jobs: { source: 'snapshot' }, queueHead: {},
    } as unknown as LiveModels;
    const state = await stateDoc('in-the-loop', m);
    expect(state).toMatchObject({ activity, streams: {}, sessions: {}, generation: 7 });
    const panel = activityPanel(state.activity, []);
    expect(panel).toContain(expected);
    expect(JSON.stringify({ state, panel })).not.toContain('prior-stream');
    expect(panel).not.toContain('?agent=');
  }
  const idleGuarded = {
    snapshot: { id: 'one', createdFrom: { at: asOf }, documents: {} },
    pointer: { generation: 8, guarded: true as const }, epoch: 'e'.repeat(32),
    view: { state: { asOf, agents: [] }, sessions: { 'prior-stream': { session: 'prior-stream' } } },
    now: { idle: true, agents: [] },
    jobs: { source: 'snapshot' }, queueHead: {},
  } as unknown as LiveModels;
  const idleState = await stateDoc('in-the-loop', idleGuarded);
  expect(idleState).toMatchObject({ guarded: true, streams: {}, sessions: {}, generation: 8 });
  expect(idleState.activity).toBeUndefined();
});

it('ignores old or mixed rosters before case lookup and before serializing guarded pages', async () => {
  const { env } = await import('cloudflare:workers');
  const { liveModels } = await import('../src/lib/live.ts');
  const tenant = 'pooled';
  const epoch = '4'.repeat(32);
  const asOf = '2026-12-15T11:00:00Z';
  const activity = {v: 1, phase: 'running', tool: 'proof', asOf};
  const marker = 'private-agent';
  const agent = {streamId: marker, session: marker, run: marker, step: marker};
  const mixed = {
    v: 1, tenant, epoch, asOf, liveSeq: 3, sessions: { [marker]: {session: marker} },
    state: { activity, asOf, agents: [agent], queued: 12, recentJobs: [marker], hold: {since: asOf, reason: marker} },
  } as unknown as NonNullable<LiveModels['view']>;
  const files: Record<string, unknown> = {
    'latest.json': {tenant, epoch, guarded: true, generation: 1, snapshot: 'first'},
    'snapshots/first.json': {id:'first', createdFrom: {at:asOf}, documents: {
      recent:'recent', queue:'queue', ['cases/' + marker]:'forbidden',
    }},
    'docs/queue.json': {active: null, startable: 0, waiting: []},
    'docs/recent.json': {jobs: []},
  };
  const bindings = env as unknown as Record<string, unknown>;
  const prior = bindings.STATIC;
  bindings.STATIC = {get(key: string) {
    expect(key).not.toContain('forbidden');
    return {json: () => files[key.slice(('data/' + tenant + '/').length)]};
  }};
  try {
    const models = await liveModels(tenant, mixed);
    expect(JSON.stringify([models.now, models.view, models.jobs, models.queueHead])).not.toContain(marker);
    const stale = await liveModels(tenant, {...mixed, epoch: '3'.repeat(32)});
    expect(stale.view).toBeNull();
    expect(stale.now.activity).toBeUndefined();
    // A previously prepared model cannot repopulate streams through the active-agent fallback.
    const polluted = {
      ...models, view: mixed, now: {...models.now, agents: [agent], label: marker, run: {id: marker}, queued: 12},
      jobs: {source: 'live', asOf, jobs: [{id:marker}]},
    } as unknown as LiveModels;
    const result = await stateDoc(tenant, polluted);
    expect(result).toMatchObject({ activity, streams: {}, sessions: {}, liveJobs: null,
      now: {agents: 0, label: 'Running proofs', run: null}, counters: {queued: 0} });
    expect(JSON.stringify(result)).not.toContain(marker);
  } finally {
    bindings.STATIC = prior;
  }
});
