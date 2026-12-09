/**
 * Dependency rules (STRATEGY.md §6): what each part may import. Breaking one is a build failure.
 *
 *   contract   imports no other part              (the shared language)
 *   adapters   import only the contract           (one tenant's terms, nowhere else)
 *   compiler   imports only the contract          (records → views; knows no tenant)
 *   client     imports only the contract          (light-DOM elements)
 *   site       imports contract and client        (renders views; never an adapter or the compiler)
 *   ingest     imports contract, compiler, adapters
 *   collector  imports only the contract
 * And only tools/ad-hoc-pull may read the factory's own repository.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
type Part = 'contract' | 'adapters' | 'compiler' | 'client' | 'site' | 'ingest' | 'collector' | 'tools' | 'handoff' | 'external';

const PARTS: Array<[string, Part]> = [
  ['packages/contract', 'contract'],
  ['packages/adapters', 'adapters'],
  ['packages/compiler', 'compiler'],
  ['packages/client', 'client'],
  ['apps/site', 'site'],
  ['apps/ingest', 'ingest'],
  ['collector', 'collector'],
  ['tools', 'tools'],
  ['handoff', 'handoff'],
];
const ALLOWED: Record<Part, Part[]> = {
  contract: [],
  adapters: ['contract'],
  compiler: ['contract'],
  client: ['contract'],
  site: ['contract', 'client'],
  ingest: ['contract', 'compiler', 'adapters'],
  collector: ['contract'],
  tools: ['contract', 'adapters', 'compiler', 'collector'],
  handoff: [], // self-contained: it moves to in-the-loop
  external: [],
};
const PACKAGES: Record<string, Part> = {
  '@loop/contract': 'contract',
  '@loop/compiler': 'compiler',
  '@loop/client': 'client',
  '@loop/adapter-in-the-loop': 'adapters',
};

const partOf = (file: string): Part | null => {
  const rel = relative(root, file).split(sep).join('/');
  return PARTS.find(([p]) => rel === p || rel.startsWith(`${p}/`))?.[1] ?? null;
};

function files(dir: string, out: string[] = []): string[] {
  for (const f of readdirSync(dir)) {
    if (['node_modules', 'dist', '.astro', '.wrangler', '.data', 'raw', 'schemas'].includes(f)) continue;
    const p = join(dir, f);
    if (statSync(p).isDirectory()) files(p, out);
    else if (/\.(ts|mts|astro|mjs)$/.test(f) && !f.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

const IMPORT = /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;
const problems: string[] = [];
let checked = 0;
for (const [dir] of PARTS) {
  const abs = join(root, dir);
  try {
    statSync(abs);
  } catch {
    continue;
  }
  for (const file of files(abs)) {
    const from = partOf(file)!;
    const text = readFileSync(file, 'utf8');
    checked += 1;
    for (const m of text.matchAll(IMPORT)) {
      const spec = m[1] ?? m[2] ?? m[3]!;
      let to: Part | null = null;
      const pkg = Object.keys(PACKAGES).find((p) => spec === p || spec.startsWith(`${p}/`));
      if (pkg) to = PACKAGES[pkg]!;
      else if (spec.startsWith('@client/')) to = 'client';
      else if (spec.startsWith('.')) to = partOf(resolve(dirname(file), spec));
      if (!to || to === from) continue;
      // Tests may compose parts (the compiler's golden test projects through the adapter); the rules
      // are about shipped code.
      if (/\/test\//.test(file)) continue;
      if (!ALLOWED[from].includes(to)) problems.push(`${relative(root, file)}: ${from} must not import ${to} ('${spec}')`);
    }
    // Only the ad hoc pull reads the factory's own checkout.
    if (from !== 'tools' || !relative(root, file).startsWith(`tools${sep}ad-hoc-pull`)) {
      if (/['"`][^'"`]*\.\.\/in-the-loop\b|code\/in-the-loop\b/.test(text)) problems.push(`${relative(root, file)}: only tools/ad-hoc-pull may read the in-the-loop checkout`);
    }
  }
}
if (problems.length) {
  console.error(`dependency rules: ${problems.length} problem(s)\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
console.log(`dependency rules: ${checked} files, no problems`);
