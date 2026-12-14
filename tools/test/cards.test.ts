import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import satori, { init } from 'satori/standalone';
import { applyEvents, parseNdjson, type Envelope, type StreamManifest, type TenantManifest } from '../../packages/contract/src/index.ts';
import adapter from '../../packages/adapters/in-the-loop/src/index.ts';
import { compile } from '../../packages/compiler/src/index.ts';
import { buildCards, cardTree, CARD_FONTS, CARD_SIZE, type Card } from '../../packages/compiler/src/cards.ts';

const req = createRequire(import.meta.url);
const root = new URL('../../', import.meta.url).pathname;

function docs(): Map<string, unknown> {
  const d = `${root}.data/in-the-loop/`;
  if (existsSync(`${d}latest.json`)) {
    const p = JSON.parse(readFileSync(`${d}latest.json`, 'utf8'));
    const s = JSON.parse(readFileSync(`${d}snapshots/${p.snapshot}.json`, 'utf8')) as { documents: Record<string, string> };
    const m = new Map<string, unknown>();
    for (const [n, h] of Object.entries(s.documents)) if (!/^(briefs|cases|sessions)\//.test(n)) m.set(n, JSON.parse(readFileSync(`${d}docs/${h}.json`, 'utf8')));
    return m;
  }
  const rawDir = `${root}raw/in-the-loop/`;
  const tenant = JSON.parse(readFileSync(`${root}tenants/in-the-loop/tenant.json`, 'utf8')) as TenantManifest;
  const manifest = JSON.parse(readFileSync(`${rawDir}manifest.json`, 'utf8')) as StreamManifest;
  const state = new Map<string, Map<string, unknown>>();
  for (const seg of manifest.segments.filter((s) => s.lane === 'records')) {
    applyEvents(state, parseNdjson(readFileSync(`${rawDir}${seg.path}`, 'utf8')) as Envelope[]);
  }
  const records = adapter.toRecords(state, { tenant, source: { seq: manifest.highWater.records, sha: manifest.source.sha, at: manifest.source.at } });
  return compile(records, tenant);
}

describe('link-preview cards', () => {
  const all = docs();
  const cards = buildCards(all);

  it('has a card for every designed page and every issue', () => {
    for (const k of ['home', 'live', 'proofs', 'issues', 'factory']) expect(cards.has(k)).toBe(true);
    const regs = all.get('regressions') as { rows: Array<{ id: string }> };
    for (const r of regs.rows) expect(cards.has(`issues/${r.id}`)).toBe(true);
  });

  it('is deterministic', () => {
    expect(JSON.stringify([...buildCards(all)])).toBe(JSON.stringify([...cards]));
  });

  it('uses no glyph the subset fonts lack, and leaves no {placeholder}', () => {
    const text = JSON.stringify([...cards.values()]);
    expect(text).not.toMatch(/[→←]/);
    expect(text).not.toMatch(/\{\w+\}/);
  });

  // GHSA-wx4j-mvgx-mqwp: Satori before 0.33.5 does not escape some values in its SVG. The pinned 0.32.0
  // (the last without HarfBuzz, which Workers cannot load) draws embedded-font text as glyph paths, so
  // card text never reaches the SVG as markup. This keeps it that way.
  it('turns hostile text into glyph paths, never markup', async () => {
    await init(readFileSync(req.resolve('satori/yoga.wasm')));
    const fonts = CARD_FONTS.map((f) => ({ name: f.name, weight: f.weight, style: f.style, data: readFileSync(`${root}packages/compiler/fonts/${f.file}`) }));
    const evil = `x"/><image href="https://evil.invalid/a.png"/><script>alert(1)</script>&amp;'<`;
    const card: Card = { kicker: evil, title: evil, subLead: evil, sub: evil, body: evil, stats: [{ value: evil, label: evil }], list: [evil], pair: [{ label: evil, value: evil }], brand: evil, tagline: evil, cta: evil, alt: evil };
    const svg = await (satori as unknown as (t: unknown, o: unknown) => Promise<string>)(cardTree(card), { ...CARD_SIZE, fonts });
    expect(svg).not.toContain('evil.invalid');
    expect(svg).not.toMatch(/<(image|script|text|foreignObject)\b/);
  });
});
