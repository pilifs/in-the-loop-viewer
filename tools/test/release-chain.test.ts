import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RECORD_TYPES } from '../../packages/contract/src/index.ts';
import { loadChain } from '../release-chain.ts';

const epoch = '1'.repeat(32);
const sourceSha = 'b'.repeat(40);
const hash = (data: string) => createHash('sha256').update(data).digest('hex');
const at = '2026-12-09T13:27:31.237Z';

function batch(dir: string, seq: number, previous: string | null, streamEpoch = epoch, wrongSource = false) {
  const data = { date: '2026-12-09', commits: seq, traced: 1 };
  const line = JSON.stringify({ v: 1, stream: 'in-the-loop', seq, type: 'commit-day', key: data.date,
    at, source: {sha: wrongSource ? 'c'.repeat(40) : sourceSha}, data }) + '\n';
  const pos = String(seq).padStart(9, '0');
  const path = 'segments/records/commit-day/' + pos + '-' + pos + '.ndjson';
  const manifest = JSON.stringify({
    format: 'itl-viewer-batch/1', stream: 'in-the-loop', schema: 'in-the-loop@2', epoch: streamEpoch,
    kind: seq === 1 ? 'snapshot' : 'changes', lane: 'records', previous, from: seq, to: seq,
    coverage: Object.fromEntries(RECORD_TYPES.map(t => [t,'complete'])), source: { sha: sourceSha, at },
    segments: [{ path, from: seq, to: seq, count: 1, bytes: Buffer.byteLength(line), sha256: hash(line) }],
  }) + '\n';
  const id = hash(manifest);
  mkdirSync(join(dir, id, 'segments/records/commit-day'), {recursive:true});
  writeFileSync(join(dir, id, path), line);
  writeFileSync(join(dir, id, 'manifest.json'), manifest);
  return id;
}

describe('private release chain', () => {
  it('requires the selected cutoff, complete prefix, source and epoch', async () => {
    const dir = mkdtempSync(join(tmpdir(),'viewer-chain-'));
    try {
      const first = batch(dir,1,null);
      const second = batch(dir,2,first);
      const last = batch(dir,3,second);
      const cutoff = {epoch, through:3, batchId:last, sourceSha};
      const state = await loadChain(dir,cutoff);
      expect(state.state.get('commit-day')!.get('2026-12-09')).toEqual({date:'2026-12-09',commits:3,traced:1});
      await expect(loadChain(dir, {...cutoff,through:2,batchId:second})).rejects.toThrow(/terminal/);
      rmSync(join(dir,second),{recursive:true});
      await expect(loadChain(dir,cutoff)).rejects.toThrow(/gap/);
      rmSync(join(dir,first),{recursive:true});
      await expect(loadChain(dir,cutoff)).rejects.toThrow(/snapshot/);
      batch(dir,1,null);
      const mixed = batch(dir,2,first,'2'.repeat(32));
      await expect(loadChain(dir,cutoff)).rejects.toThrow(/epoch/);
      rmSync(join(dir,mixed),{recursive:true});
      const wrong = batch(dir,2,first,epoch,true);
      await expect(loadChain(dir,cutoff)).rejects.toThrow(/source/);
      rmSync(join(dir,wrong),{recursive:true});
      batch(dir,2,'d'.repeat(64));
      await expect(loadChain(dir,cutoff)).rejects.toThrow(/predecessor/);
    } finally {
      rmSync(dir,{recursive:true,force:true});
    }
  });
});
