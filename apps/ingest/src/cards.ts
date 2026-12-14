/**
 * Link-preview rendering inside the projection Workflow's Worker (STRATEGY.md §4.5): Satori lays the
 * card out, resvg draws it. Workers cannot compile WASM from bytes, so both modules are imported
 * precompiled, and initialized once per isolate.
 *
 * Satori is pinned to 0.32.0, the last release without HarfBuzz. From 0.33.0 it shapes text with
 * HarfBuzz (harfbuzzjs, later bundled), whose Emscripten loader runs when the module loads, reads
 * self.location.href and compiles its WASM from bytes; Workers define no location and refuse to compile
 * from bytes ("Wasm code generation disallowed by embedder"). Latin text needs no HarfBuzz shaping.
 */
import satori, { init as initSatori } from 'satori/standalone';
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import layoutWasm from 'satori/yoga.wasm';
import resvgWasm from '@resvg/resvg-wasm/index_bg.wasm';
import sans400 from '@loop/compiler/fonts/plex-sans-400.bin';
import sans600 from '@loop/compiler/fonts/plex-sans-600.bin';
import sans700 from '@loop/compiler/fonts/plex-sans-700.bin';
import mono400 from '@loop/compiler/fonts/plex-mono-400.bin';
import lora400 from '@loop/compiler/fonts/lora-400.bin';
import { CARD_SIZE, renderCard, type Card, type CardRenderer } from '@loop/compiler/cards';

let ready: Promise<CardRenderer> | null = null;
function renderer(): Promise<CardRenderer> {
  ready ??= (async () => {
    await initSatori(layoutWasm);
    await initWasm(resvgWasm);
    return {
      satori: satori as unknown as CardRenderer['satori'],
      png: (svg: string) => new Resvg(svg, { fitTo: { mode: 'width', value: CARD_SIZE.width } }).render().asPng(),
      // In CARD_FONTS order.
      fonts: [sans400, sans600, sans700, mono400, lora400],
    };
  })();
  return ready;
}

/** Render the cards og/ does not hold yet. Returns how many were written. */
export async function renderMissingCards(bucket: R2Bucket, cards: Array<{ hash: string; card: Card }>): Promise<number> {
  let written = 0;
  for (const { hash, card } of cards) {
    const key = `og/${hash}.png`;
    if (await bucket.head(key)) continue;
    const png = await renderCard(card, await renderer());
    const result = await bucket.put(key, png, {
      onlyIf: { etagDoesNotMatch: '*' },
      httpMetadata: { contentType: 'image/png', cacheControl: 'public, max-age=31536000, immutable' },
    });
    if (result === null) {
      const existing = await bucket.get(key);
      if (!existing) throw new Error('concurrent card disappeared');
      const other = new Uint8Array(await existing.arrayBuffer());
      if (other.length !== png.length || !png.every((b, i) => b === other[i])) throw new Error('immutable card conflict');
    } else written += 1;
  }
  return written;
}
