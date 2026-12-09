/**
 * Link-preview fonts: Satori reads TTF, OTF or WOFF but not WOFF2, so the site's subset WOFF2 files are
 * decompressed to TTF for the cards. Same glyphs as the site. Output is committed (packages/compiler/fonts).
 *
 *   node tools/fonts/card-fonts.ts
 */
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error: wawoff2 ships no types
import { decompress } from 'wawoff2';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const src = join(root, 'apps/site/src/fonts');
const out = join(root, 'packages/compiler/fonts');
const FILES: Array<[string, string]> = [
  ['ibm-plex-sans-latin-400-normal.woff2', 'plex-sans-400.bin'],
  ['ibm-plex-sans-latin-600-normal.woff2', 'plex-sans-600.bin'],
  ['ibm-plex-sans-latin-700-normal.woff2', 'plex-sans-700.bin'],
  ['ibm-plex-mono-latin-400-normal.woff2', 'plex-mono-400.bin'],
];
for (const [from, to] of FILES) {
  const ttf: Uint8Array = await decompress(readFileSync(join(src, from)));
  writeFileSync(join(out, to), ttf);
  console.log(`${to.padEnd(20)} ${ttf.byteLength} bytes`);
}
copyFileSync(join(src, 'OFL.txt'), join(out, 'OFL.txt'));
