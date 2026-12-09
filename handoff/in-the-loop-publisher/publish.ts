#!/usr/bin/env node
/**
 * in-the-loop's publisher. Writes the stream the viewer reads, to a local outbox, and nothing else: no
 * network, no credentials. The viewer's collector ships the outbox.
 *
 *   node publish.ts snapshot [--outbox ~/.local/share/in-the-loop/outbox] [--rev HEAD]
 *       every element at a revision (the first run, or an occasional fresh start)
 *   node publish.ts change   [--outbox …] [--rev HEAD]
 *       only what changed since the last run (run after each commit, e.g. from a post-commit hook)
 *   node publish.ts live     [--outbox …] [--every 10]
 *       the live lane: the queue's live state and the running sessions' log events, every few seconds
 *
 * Run from the root of an in-the-loop checkout (or pass --src).
 */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { readElements } from './src/elements.ts';
import { Outbox } from './src/outbox.ts';

const argv = process.argv.slice(2);
const mode = argv[0];
const arg = (n: string, f: string) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1]! : f;
};
const expand = (p: string) => resolve(p.replace(/^~(?=\/|$)/, homedir()));
const src = expand(arg('src', process.cwd()));
const outbox = new Outbox(expand(arg('outbox', join(homedir(), '.local/share/in-the-loop/outbox'))));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

if (mode === 'snapshot' || mode === 'change') {
  const now = new Date().toISOString();
  const r = readElements(src, arg('rev', 'HEAD'), now, { live: mode === 'snapshot' });
  const written = outbox.write(r.elements, { kind: mode, sha: r.sha, commitAt: r.commitAt, now, notes: r.notes, lanes: mode === 'snapshot' ? ['records', 'live'] : ['records'] });
  const events = written.reduce((a, s) => a + s.count, 0);
  console.log(`${mode} at ${r.sha.slice(0, 12)}: ${written.length} segments, ${events} events; records seq ${outbox.state.highWater.records}, live seq ${outbox.state.highWater.live}`);
  for (const n of r.notes) console.log(`  note: ${n}`);
} else if (mode === 'live') {
  // Each tick re-reads the queue, the live state and the running sessions' log tails, and writes what
  // changed. The live state's asOf moves every tick, so it doubles as the heartbeat the viewer's stale
  // rules watch. (Draft: each tick also re-derives the git-backed inputs the live state needs, a few
  // seconds of work; split those out before running it every 2 s.)
  const every = Number(arg('every', '10')) * 1000;
  console.log(`live: writing to ${outbox.dir} every ${every / 1000} s (Ctrl-C to stop)`);
  for (;;) {
    const now = new Date().toISOString();
    try {
      const r = readElements(src, 'HEAD', now, { live: true });
      const written = outbox.write({ 'live-state': r.elements['live-state'], 'log-event': r.elements['log-event'] }, { kind: 'change', sha: r.sha, commitAt: r.commitAt, now, notes: [], lanes: ['live'] });
      if (written.length) console.log(`${now.slice(11, 19)} live: ${written.reduce((a, s) => a + s.count, 0)} events (seq ${outbox.state.highWater.live})`);
    } catch (e) {
      console.error(`${now.slice(11, 19)} live: ${(e as Error).message}`);
    }
    await sleep(every);
  }
} else {
  console.error('usage: node publish.ts snapshot|change|live [--outbox DIR] [--rev REV] [--src DIR]');
  process.exit(2);
}
