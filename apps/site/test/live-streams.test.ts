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
