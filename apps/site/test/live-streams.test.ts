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
