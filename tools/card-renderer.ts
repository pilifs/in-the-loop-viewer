/**
 * Link-preview rendering in Node, for local projections: the same cards and code path as the projection
 * Workflow, with the WASM read from disk instead of imported as modules.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import satori, { init } from 'satori/standalone';
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import { CARD_FONTS, CARD_SIZE, type CardRenderer } from '../packages/compiler/src/cards.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let ready: Promise<CardRenderer> | null = null;

export function nodeCardRenderer(): Promise<CardRenderer> {
  ready ??= (async () => {
    const req = createRequire(join(root, 'package.json'));
    await init(readFileSync(req.resolve('satori/yoga.wasm')));
    await initWasm(readFileSync(req.resolve('@resvg/resvg-wasm/index_bg.wasm')));
    const fonts = CARD_FONTS.map((f) => {
      const b = readFileSync(join(root, 'packages/compiler/fonts', f.file));
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
    });
    return {
      satori: satori as unknown as CardRenderer['satori'],
      png: (svg: string) => new Resvg(svg, { fitTo: { mode: 'width', value: CARD_SIZE.width } }).render().asPng(),
      fonts,
    };
  })();
  return ready;
}
