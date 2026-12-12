/**
 * Refresh snapshot 0's page copy without reading in-the-loop. Every element but the copy is carried
 * over from the snapshot as it stands, so its data and `at` times stay exactly as pulled; the copy is
 * replaced by stand-in-copy.json. Use it after editing the stand-in, instead of a fresh pull (which
 * would also re-read the queue, landings and logs from in-the-loop's working tree as they are now).
 *
 *   node tools/ad-hoc-pull/recopy.ts [--out raw/in-the-loop]
 */
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseNdjson, type Envelope, type StreamManifest } from '../../packages/contract/src/envelope.ts';
import type { RawSiteCopy, RawType } from '../../packages/adapters/in-the-loop/src/raw.ts';
import { producerSha, writeSnapshot, type Elements, type Origin } from './write.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const i = process.argv.indexOf('--out');
const out = resolve(root, i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : 'raw/in-the-loop');

const before = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')) as StreamManifest & { origins: Record<string, Origin>; notes: string[] };
const elements: Elements = {};
let commitAt: string | null = null;
for (const seg of before.segments) {
  const type = seg.type as RawType;
  const el = ((elements as any)[type] ??= { lane: seg.lane, origin: before.origins[type]!, items: [] });
  for (const e of parseNdjson(readFileSync(join(out, seg.path), 'utf8')) as Envelope[]) {
    el.items.push({ key: e.key, data: e.data });
    if (before.origins[type] === 'git') commitAt ??= e.at;
  }
}
if (!commitAt) throw new Error('no element read from git: cannot recover the pinned commit time');

const standIn = JSON.parse(readFileSync(join(here, 'stand-in-copy.json'), 'utf8')) as { copy: Omit<RawSiteCopy, 'origin'>[] };
const copy = standIn.copy.map((c) => ({ key: `${c.page}.${c.slot}`, data: { ...c, origin: 'stand-in' } as RawSiteCopy })).sort((a, b) => a.key.localeCompare(b.key));
elements['site-copy'] = { lane: 'records', origin: 'viewer', items: copy };

const notes = before.notes.map((n) => (n.startsWith('page copy is the stand-in') ? `page copy is the stand-in extracted from the designs (${copy.length} slots); it moves to in-the-loop's llm-dlc/site/` : n));
const manifest = writeSnapshot({ root, out, elements, sha: before.source.sha!, commitAt, pulledAt: before.source.at, producer: producerSha(here), notes });

const changed = Object.keys(manifest.elements).filter((t) => manifest.elements[t]!.sha256 !== before.elements[t]?.sha256);
console.log(`recopied ${relative(root, out)}: ${copy.length} copy slots; elements changed: ${changed.join(', ') || 'none'}; records seq ${manifest.highWater.records}`);
