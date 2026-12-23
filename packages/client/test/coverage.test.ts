import { describe, expect, it } from 'vitest';
import { RECORD_TYPES, type CoverageMap, type MetaDoc, type QueueDoc } from '@loop/contract';
import { STALE_PAUSED_MS } from '@loop/contract/live';
import { queueAvailability, usageCoverage } from '../src/screens/coverage.ts';
import { renderQueueContents, renderQueueScreen } from '../src/screens/queue-brief.ts';

const complete = Object.fromEntries(RECORD_TYPES.map((k) => [k, 'complete'])) as CoverageMap;
const asOf = new Date().toISOString();
const queue: QueueDoc = {v:1, asOf, active:null, waiting:[], kinds:[], startable:0, hold:null};

function views(queue: QueueDoc, overrides: Partial<CoverageMap>) {
  const meta = {asOf, coverage:{...complete,...overrides},tenant:{name:'Test'}} as MetaDoc;
  const server = renderQueueContents(queue, meta, '', () => false);
  const screen = renderQueueScreen({kind:'queue',canonical:'/queue',section:'queue',hash:''}, {
    doc: {queue,meta}, briefsByName:new Map(), t:() => '',
  } as unknown as Parameters<typeof renderQueueScreen>[1]).html;
  expect(server).toBe(screen);
  return server;
}

describe('projection coverage', () => {
  it('uses the same empty, unavailable, observed and pending states at entry and navigation', () => {
    const empty = views(queue, {});
    expect(empty).toContain('run out of briefs');
    expect(empty).not.toContain('Last landed');
    for (const scope of ['queue','family','case']) {
      const unavailable = views(queue, {[scope]: 'unavailable'});
      expect(unavailable).toContain('queue isn’t in this snapshot');
      expect(unavailable).not.toContain('run out of briefs');
      expect(unavailable).not.toContain('startable');
      const partial = views(queue, {[scope]: 'partial'});
      expect(partial).toContain('Part of the queue is missing');
      expect(partial).not.toContain('run out of briefs');
    }
    const observed: QueueDoc = { ...queue, waiting: [{
      id:'delayed', order:1, title:null, state:'ready', runs:['delayed'], why:null,
      entries:{startable:1,landing:0,running:0,total:1},briefPending:true,
    }]};
    const pending = views(observed,{brief:'partial'});
    expect(pending).toContain('Not published yet');
    expect(pending).not.toContain('/briefs/delayed');
    expect(views(observed,{queue:'partial'})).toContain('delayed');
    expect(views(observed,{queue:'unavailable'})).not.toContain('delayed');
    expect(views(queue,{})).toEqual(empty);
  });

  it('ages out a queue assertion and distinguishes measured zero from unobserved usage', () => {
    expect(queueAvailability({asOf,coverage:complete}, Date.parse(asOf) + STALE_PAUSED_MS).stale).toBe(true);
    const metrics = {...complete, session:'partial', 'usage-day':'partial'} as CoverageMap;
    expect(usageCoverage({asOf,coverage:metrics,usageSessions:{included:0,eligible:1}}).measured).toBe(false);
    const partial = usageCoverage({asOf,coverage:metrics,usageSessions:{included:2,eligible:3}});
    expect(partial.notice).toContain('2 of 3');
    expect(partial.measured).toBe(true);
    expect(usageCoverage({asOf,coverage:{...complete,session:'unavailable'}}).measured).toBe(false);
    expect(usageCoverage({asOf,coverage:complete,usageSessions:{included:0,eligible:0}}).measured).toBe(true);
  });
});
