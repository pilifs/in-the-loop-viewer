# viewer-in-the-loop

The public viewer for the in-the-loop factory, built from
`~/code/factory-web-app-analysis/STRATEGY.md`. Astro on Cloudflare Workers, R2 for documents, two Durable
Objects and a Workflow for ingest, and about 5 KB gzipped of light-DOM custom elements.

**Status: local only.** Nothing here has been deployed, and no Cloudflare resources exist for it. The
deploy configs and GitHub workflows are written but have never run.

The [publication guard](docs/operations.md#publication-guard) is opt-in and disabled in
the example deployments. Rehearse it in an isolated installation with a private document
bucket. The local snapshot commands below use legacy fixtures.

## Run it locally

```sh
npm install
cp apps/ingest/.dev.vars.example apps/ingest/.dev.vars   # local-only keys, git-ignored
npm run dev            # site on http://localhost:4321, with the ingest Worker beside it
npm run collect        # in a second shell: send snapshot 0 (raw/in-the-loop) through signed ingest
npm run dev:live       # optional: replay the recorded live samples so Home and Live update
```

`npm run collect` exercises the whole records path: the collector signs segments, the ingest Worker
validates and scans them, `FactoryRecords` orders them, and the projection Workflow writes documents and
moves the pointer. Re-sending changes nothing. After editing `apps/ingest`, restart `npm run dev`:
the ingest Worker runs as an auxiliary Worker, and its hot reload doesn't survive (requests to it return
500 until a restart). For a faster start that skips ingest,
`npm run project && npm run seed` copies an in-process projection straight into local R2.

| Command | What it does |
|---|---|
| `npm test` | Unit tests: contract (including dev-only stripping), adapter verdicts, compiler golden figures and drafts, link-preview cards, site libraries, ingest auth |
| `npm run e2e` | **Deprecated until its setup is fixed; don't rely on its result** (see `playwright.config.ts`). Playwright: every page at 390 and 1280 px, axe, 44 px targets, canonical URLs, live chip, 404. Starts `npm run dev` unless one is running. `ENGINES=chromium` for one engine; `CHROMIUM_PATH=…` to use an installed browser |
| `npm run typecheck` | Every package, the tools and `astro check` |
| `npm run deps:check` | The dependency rules (below) |
| `npm run trace` | Regenerates `docs/trace-table.md`; `--check` fails on a raw field that reaches no view and isn't dev-only, or on a dev-only field a view reads |
| `npm run project` | Projects `raw/in-the-loop` in-process into `.data/` (add `--strict` to fail on placeholders and drafts) |
| `npm run recopy` | Rewrites snapshot 0 with the current `stand-in-copy.json`, carrying every other element over unchanged. Reads nothing from in-the-loop |
| `npm run pull` | The one-off pull of snapshot 0 from `~/code/in-the-loop` (records from git objects; the queue, landings and logs from its working tree as they are now) |
| `itl run -- COMMAND` | Optional. Records a check in a private history on this machine. See [its guide](.itl/README.md) |

## Layout

```
packages/contract      the shared language: envelope, stream schemas, records, view types, hashing, scanning
packages/adapters/     one per tenant: raw stream → factory records (in-the-loop's terms live only here)
packages/compiler      records → view documents and a content-addressed snapshot; knows no tenant
packages/client        the custom elements (live-state, live-fragment, agent-log, filter-count, …)
apps/site              Astro pages; reads documents from R2 and live state from FactoryLive
apps/ingest            /ingest/*, FactoryRecords, FactoryLive, the projection Workflow, /admin/*
collector/             reads an outbox and ships both lanes to the ingest API, signed
tools/ad-hoc-pull/     the one exception that reads in-the-loop; delete once the publisher runs there
handoff/               in-the-loop's publisher, drafted for in-the-loop to adopt (not wired in)
raw/in-the-loop/       snapshot 0, in the outbox format
docs/trace-table.md    raw field → view, generated
```

**Dependency rules** (`tools/check-deps.ts`): the contract imports nothing; adapters, compiler, client and
collector import only the contract; the site imports only the contract and client (never an adapter or
the compiler); only `tools/ad-hoc-pull` mentions the in-the-loop checkout; `handoff/` is self-contained.

## Decisions and deviations from the strategy

- **Astro's own CSP**, hashed per build and sent as a header; middleware appends `frame-ancestors 'none'`
  (and `upgrade-insecure-requests` outside local). Inline `style` attributes are allowed, scripts are not.
- **The site reaches FactoryLive through a cross-script Durable Object binding** to `viewer-ingest`, not
  over HTTP. Locally the ingest Worker runs inside `astro dev` as an auxiliary Worker sharing
  `.wrangler/state`, and the site proxies `/ingest/*` and `/admin/*` to it.
- **Periods are whole UTC days.** "All time" starts at the tenant's `started` date in `tenants/in-the-loop/tenant.json`.
- **Commits count all commits** to the repository; traced commits are shown separately.
- **Findings have an independent evidence review.** The original claim still has its proof verdict.
  A Refuted claim may contradict a prediction or match a prediction of a remaining defect.
  Either can trigger investigation. Only an approved assessment of an externally observable
  contract breach contributes to the confirmed total. See [selection and rollout](docs/operations.md#finding-assessments).
- **Claims are embedded in their change** rather than published as their own element.
- **Filter options are links with `aria-current`**, not `aria-pressed` (which links may not carry).
- **Live mode of the publisher polls** (every 10 s by default) and re-derives its inputs each tick. Good
  enough for a draft; the strategy's 2 s cadence needs the git-backed inputs split out first.
- **Page copy is the stand-in extracted from the designs** (`tools/ad-hoc-pull/stand-in-copy.json`,
  45 slots). It moves to in-the-loop's `llm-dlc/site/copy.json`; the designs' `[bracketed placeholders]`
  are kept as written and shown in muted italics. Four slots (the Factory and Trends intros, the two
  Jackson issue notes) were drafted from the data and carry `"draft": true`. A `--strict` compile (a
  release gate) fails while a placeholder or a draft remains: approve a draft by removing its mark.
  The historical issue notes remain in the raw fixture. Current public pages take their statements
  and explanations from the assessment. After editing the stand-in, `npm run recopy`.
- **Dev-only raw fields.** Raw fields no view reads stay in the schema, tagged `"x-dev-only": true`
  (48 of 241), so local and dev streams keep them for exploring. Production ingest strips them before
  storing anything (`DEV_FIELDS=strip`, `packages/contract/src/devonly.ts`). The trace table fails if a
  view reads one, and a compiler test checks that stripping them leaves every document unchanged. A
  local run with `DEV_FIELDS=strip` in `.dev.vars` published the same snapshot as the Node projection.
  The trace also projects a small fixture (a hold, a family round, a claim with only its parent side,
  an open landing), because snapshot 0 leaves those paths empty and a field read only there would
  otherwise look unused.
- **Four views beyond the designs**, from fields the trace found unused:
  - what each change does, in a "What it changes" disclosure on Proofs rows and on its issues' pages;
  - external defects, internal mismatches, questions and history in separate sections on Findings;
  - one line per kind of queue work, at the end of Queue;
  - on Factory, the share of tokens whose split between models is estimated from model calls (64% of
    all-time tokens in).

- **Link previews** follow the six SharePreview artboards. The compiler decides what each card says
  (`packages/compiler/src/cards.ts`) and names its image in the snapshot's `og` document, so a card's
  hash is part of the snapshot. The projection Workflow draws only cards whose `og/<hash>.png` is
  missing, before the pointer moves, so no page names an image that isn't there. The local projection
  draws the same bytes in Node. The cards' wording that isn't data is page copy (`cards.*` slots),
  so it moves to `llm-dlc/site` with the rest. The fonts are the site's subsets as TTF
  (`tools/fonts/card-fonts.ts`); they have no arrows, so cards write "0 to 1" rather than "0 → 1".
- **Satori is pinned to 0.32.0** (decided on review, 2026-12-12), the last release without HarfBuzz. From 0.33.0 its HarfBuzz loader
  compiles WASM from bytes when the module loads, which Workers refuse. 0.32.0 carries a moderate
  advisory (GHSA-wx4j-mvgx-mqwp, improper escaping in the SVG). It doesn't reach these cards: with
  embedded fonts, every piece of text becomes glyph paths, and `tools/test/cards.test.ts` checks that
  hostile text yields no markup. Moving to a patched Satori means loading HarfBuzz from a precompiled
  module (a bundler alias for `harfbuzzjs`). The ingest bundle is 1.2 MB gzipped with resvg.

## Known gaps

- **Not deployed**, by choice. First deploy needs: the R2 buckets (`loop-static`, `loop-dev-static`,
  `loop-raw`), the custom domains, `INGEST_KEYS` and `ADMIN_TOKEN` secrets, and the Actions secrets
  `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `ADMIN_TOKEN`, `ADMIN_TOKEN_DEV`.
- **The kill switch doesn't purge the edge cache.** It stops new log ranges, but immutable ranges
  already cached stay until evicted. Needs a purge by cache tag (`live`, `log:<session>`) with an API
  token the site doesn't hold yet.
- **The trace table traces raw → records → documents.** Which document fields the pages read is not
  traced yet, and a field read only on a path neither snapshot 0 nor the fixture takes still looks
  unused: the types caught two such fallbacks (a claim's parent side, a landing's opening time).
- **Snapshot 0 has 35 briefs twice under one key**, read from two files (`verification/projects/…` and
  `llm-dlc/loops/…`); the later one silently wins. The pull and the publisher both do this. Pick one
  source per brief name.
- **Issue sections say little on the Issues list today**: 7 of the 8 confirmed issues are "In the
  register". The other 110 findings, with the varied sections, have no page.
- **Owner names appear in two casings in snapshot 0** (`fasterxml` and `FasterXML`), so some project
  rows show both spellings. Normalize in the publisher or the adapter.
- **The running session in snapshot 0 has no log sample**, because it has no trace folder yet.
- **The Factory page's "Agents at once" and "Machine" rows** show only once those copy keys exist.
- **Playwright has run on Chromium only** (42 passing; Lighthouse accessibility and best practices score 100 locally). WebKit, Firefox, screenshot comparison against
  the artboards, and Lighthouse CI are configured for `release.yml` but have not run.
- **Pages are 9–19 KB of HTML gzipped**, within the 25 KB budget, except a Live page with a selected
  agent (about 30 KB, from the 200 inline log rows). Lower the inline count or fold more rows if that
  matters.

## The handoff

`handoff/in-the-loop-publisher/` is in-the-loop's publisher, drafted here because in-the-loop is not
edited from this repository. Its snapshot mode reproduces snapshot 0's `recordsSha256` at the same SHA,
which is the strategy's first test for it. See its README for where it goes and what in-the-loop still
owns.

## License

[Apache License 2.0](LICENSE). The snapshot data under `raw/in-the-loop/` comes from
[in-the-loop](https://github.com/pilifs/in-the-loop), which is under the same license.
