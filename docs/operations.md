# Viewer v2 Deployment, Operations & Rollback Runbook

This runbook documents operating the continuously updating v2 viewer (`in-the-loop@2`, envelope `v=1`) across `local`, `dev`, and `production` environments without rebuilding the application to publish new data snapshots.

## 1. Contract Bundle & Digest Pinning

The viewer repository owns the published v2 schema bundle and byte test vectors:

- Bundle directory: `packages/contract/schemas/streams/in-the-loop/v2/`
- Digest inventory: `packages/contract/schemas/streams/in-the-loop/v2/digests.json`
- Bundle SHA-256: `47f2827965a7ec229c0a0e15e928d8389babab3b73133fd20d3ef81af84eea72`
- 222-byte interop vector (`vectors/commit-day-interop.ndjson`):
  - SHA-256: `5506dd795ff5d592b0c5eb0236399be8a8f3fae476a95fd2fc43c72b87640874`

### Publication guard

The v2 reader accepts an optional version 1 `live-state.activity`. This is one pooled phase
(preparing, running or checking), a tool category (build, test, proof or mixed) and a UTC
minute. Its envelope carries that minute and a null source pin. Clear the roster, turn,
hold, counts, landings and recent jobs. An idle update drops the summary. A separate
version 1 `publication` object on a cleared change, issue or case supplies `occurredAt`,
`publishedAt` and `gitAvailable`. It carries no private decision reference. A compatible
reader alone does not protect the factory. No private material, ciphertext, signing key or
pending case identifier may enter this stream.

**Status.** The guarded reader is implemented and exercised locally. Production emission and
activation are off. Unprotected fixtures keep their original compatibility behavior.

**Boundary.** The factory verifies each signed release and writes only approved bytes to a
dedicated collector outbox. The collector authenticates those bytes to ingest. Viewer
trusts that installation. It has neither the signing key nor the private ledger and cannot
detect an authorized collector sending unapproved content. Keep legacy collectors and all
unapproved sources away from this destination and its credentials. No receiving component
can recall a response already sent to a browser or an external cache.

**Activation requires a separate decision.**

1. Ship the compatible validator, adapter, compiler and site. Check the two digest inventories
   and the original interoperability vector. Run `npm test`, `npm run typecheck` and
   `node tools/verify-release-v2.ts --smoke`. The smoke check uses stand-ins.
2. Use a fresh, isolated destination. Bind the same **private** R2 bucket as `STATIC` to
   ingest and site. Keep its public domains and r2.dev access off. Use a separate public
   static origin for code and font assets only. In particular, verify that a previously
   selected document, a staged document and an old image are inaccessible at the origin.
   The ordinary unguarded static bucket in the example configuration is unsuitable. Purge
   earlier public caches before switching the route.
3. Set `PUBLICATION_GUARD_EPOCH` on both Workers to a fresh 32-character lowercase hex epoch.
   Keep the normal production settings for strict copy, stripping, trace withdrawal and
   transport authentication. Do not pre-allow this epoch through `ALLOWED_EPOCHS`.
   Register it explicitly through the existing admin epoch route. Registration records the
   restriction in the private registry. The site stays unavailable until its verified
   protected pointer is selected.
4. Collect a clean, complete snapshot of the public scope. Include approved site copy and
   an eligible public featured change. Freeze the release boundary and activate it through
   the existing admin route with the exact epoch, source SHA, terminal sequence, batch ID
   and snapshot. Confirm the active pointer has `guarded: true`. Check an open Live tab,
   a direct proof page and in-app navigation as a record arrives, Git becomes available and
   a representation is withdrawn. Replay the browser regression with
   `npm run e2e -- tests/e2e/publication.spec.ts` against an isolated populated fixture.
   Use the isolated release collector exclusively.

A guarded stream accepts only pooled activity and neutral idle updates on the live lane.
It refuses even text-disabled log rows. Approved sessions remain subject to the independent
archive resolver. Records trigger immediate projection. A guarded site checks the active
manifest on each request and does not authorize immutable historical URLs or conditional
cache hits. It requires a fresh pointer and responds with `no-store`. Open visible clients
poll every three seconds and adopt the new generation even on a proof page. A disconnected
client cannot learn of a withdrawal until it reconnects. Totals describe published work only.

**Pause and recovery.** Stop detail emission first. Removing the ingest setting freezes
record updates and activation while neutral summaries continue. Removing a setting does not
remove the protected selection. Never restore an earlier public pointer, reactivate an older
epoch, seed a fixture in place or serve the private bucket through a public domain. Resume
with the same verified epoch and replay approved deltas in order. If replacing the whole
store, use a new isolated destination, a fresh epoch and a new release from current
authorizations and withdrawals. Cut over only after verification. When exposure is suspected,
stop the affected route, preserve private receipts, request withdrawal through the factory
owner, purge caches and verify links and public counts again before reopening. No reporting
or upstream contact is automatic.

### Finding assessments

The optional `issue.assessment` extension is version 1 inside the existing v2 stream. It is a
closed public subset. Add no drafts, private notes, prompts, raw logs or local paths. Run
`node tools/schemas/in-the-loop-v2.ts` after changes to the generator. Compare the issue schema,
digest inventory and vector metadata with the factory before rollout. The original 222-byte
interoperability example stays byte-identical.

1. Roll out the v2 validator, adapter, compiler and site readers before enabling assessment emission
   at the factory. Keep emission off until both installations accept the same schema. Verify old
   and enriched rows after production stripping. A smoke run is local evidence only.
2. Recompile a fresh snapshot from a single complete input range. Verify the eight December 9 detail
   URLs against the permitted records and exercise a withdrawal. Check both direct and warm routes.
   Previously compiled views lack decision data. Their totals are historical labels.
3. Enable emission separately. Compare detail content, aliases, links and counts to a fresh projection
   from the same factory pin. For rollback, stop emission first and select a compatible snapshot
   that also respects current withdrawals. Do not activate an old projection containing removed IDs.

The adapter preserves the claim verdict. A reviewed breach with a demonstrated public or extension
witness and control can count as an external defect. Internal mismatches and genuine maintainer
questions are separate lists. A register citation only establishes provenance. A current registered
legacy regression or pre-existing classification is labeled pending review. An explicit assessment
overrides old metadata. One group contributes once, using its active witness when the primary goes stale.
Each public witness has its own URL. The public coverage denominator excludes private records.

The factory resolves and checks receipt paths on the pinned tree. This reader rejects malformed
paths and preserves both sides. Discovery and confirmation session links require verified availability
and resolve through `/live/trace/<session>?go=1` on every visit. Never infer either from who classified
the result. Deleting a record or sending a withdrawn decision removes it and its unresolved aliases.
A new snapshot with a removal replaces the open finding immediately, including a page mid-scroll.
A delayed screen bundle cannot hold up withdrawal of the page or its links on a server-rendered list.
The HTML routes use `no-store`. The viewer JSON retains its original hash and bytes. A document
containing findings revalidates against the current manifest before returning data or a 304.
An older hash with a missing or changed finding returns 410, including after republication of that ID.
The comparison allows a new factory pin in otherwise identical evidence links. The pointer has a two-second local cache.
Outside guarded epochs, viewer documents with no findings keep their immutable cache policy. Previously downloaded
bytes, externally cached images and earlier immutable responses cannot be recalled.

### Brief lifecycle

The v2 case row now accepts an optional `lifecycle` object at version 1. Its schema is closed.
Update the ingest validator, compiler and site **before** enabling lifecycle emission in the factory.
The previous validator rejects the additional property. The new one still accepts existing v2 rows
and the original interop vector. Compare both repositories' digest inventories before rollout.
Before reverting the validator, stop emission and select an epoch readable by the previous version.

The compiler projects admitted queue entries to `portfolio` and embeds the same data in `viewer`.
The catalogue at `/briefs` filters by UTC admission day. `/throughput` uses UTC end day.
Open an entry to see the published brief or its pending notice, phase observations, configuration
and measured execution legs. Models used in filters include configured and observed models.
Model spend aggregates only recorded models with attributable turn costs. Partial costs appear
only on the relevant leg. Repeated setup counts entries with multiple observed setup legs.
Overlapping legs cannot be added to measure total factory wall time. Missing time, wait, intervention
and cost evidence stays unknown. Completion and job status carry no independent proof verdict.

Keep intake notes, prompts, session bindings and attachment contents out of the stream. The history
projection counts public session work and joins jobs and landings by explicit unambiguous identifiers.
Assessments link only when the public cohort and the recorded change share an exact PR URL.
The projection never allocates a shared session's total bill or constructs change links by proximity. Older snapshots
without a portfolio remain readable and report when the history is unavailable.

### Early setup

Deploy the consumer first. Its v2 validator accepts two optional fields, `case.lifecycle.preparations`
and `queue.earlySetup`. Previous consumers can reject the new fields and the per-brief `earlySetup`
setting. The catalogue and throughput views accept `?early=yes`, `?early=no` or the latest preparation
state, for example `?early=ready`. An absent setting means off. The producer omits explicit `no`
when no policy or preparation exists. A queue kind cannot opt in a brief. Throughput includes prior
attempts even if a brief has since opted out. The yes and no filters select the current setting.
A setup in progress leaves its brief in place. The queue lists these attempts in family order,
including work still stopping after cancellation.

Preparation history lists each attempt, oldest first. The reservation starts the clock. For consumed
preparations only, the viewer splits elapsed time at the foreground turn and measures any handoff
delay after both readiness and the turn. A setup ready before the turn has zero remaining wait.
These figures include scheduling and watcher time. They cannot establish savings or a slowdown to
other briefs. Setup execution costs come only from the uniquely identified run. Binding that run at
the foreground handoff keeps the same execution history. Unused cost counts fully priced, ended
legs of cancelled or invalidated attempts once they have stopped. Missing timing or spend stays unknown.
Generation tokens, operator notes, reason strings and workspace paths stay out of these fields.

Use the synthetic fixture for a local smoke test. It cannot authorize activation.

```sh
node tools/verify-release-v2.ts --smoke
```

On the private release runner freeze the entire records directory before collection. Choose the expected
epoch, source commit, final sequence and terminal manifest digest independently from the exporter state.
The directory must contain one snapshot beginning at 1 and every subsequent batch in that epoch.
Store evidence outside the repository, away from collection and public CI.

```sh
node tools/verify-release-v2.ts --strict --strip --ready-dir "$records_dir" \
  --epoch "$epoch" --through "$through" --batch-id "$batchId" --source-sha "$sourceSha" \
  --evidence "$private_release_file"
```

The production gate needs a trusted self-hosted runner labelled `viewer-release`. Configure
`RELEASE_V2_READY_DIR`, `RELEASE_V2_EPOCH`, `RELEASE_V2_THROUGH`, `RELEASE_V2_BATCH_ID` and
`RELEASE_V2_SOURCE_SHA` for the selected input. It fails closed without a confirmed boundary.
Keep the resulting release object, input digest, coverage, compiler identity and document hashes with the
generation. Pass only its release object to activation. Repeat for rollback after checking current
withdrawals. Do not promote a demonstration dataset to the public site.

The compiler owns the slot list in `packages/compiler/src/copy-policy.json`. Before changing it, update
the pinned copy in the factory and test both projections. The required slots and their references must
be valid on every publication. Partial public publication remains disabled. Queue claims expire after
the observation window even if the client receives no new records.

## 2. Environment Configuration & Secrets

`apps/ingest/wrangler.jsonc` configures per-environment variables:

| Variable | `local` | `dev` | `production` |
|---|---|---|---|
| `DESTINATION` | `local` | `dev` | `production` |
| `STRICT_COPY` | `false` | `false` | `true` |
| `DEV_FIELDS` | `keep` | `keep` | `strip` |
| `LIVE_RETENTION_MS` | `86400000` (24h) | `86400000` (24h) | `86400000` (24h) |

Required Worker secrets (`wrangler secret put` on `viewer-ingest` / `viewer-ingest-dev`, or `apps/ingest/.dev.vars` locally):

- `INGEST_KEYS`: JSON map `{"in-the-loop": "<hmac-secret>"}` (never shared with `apps/site`)
- `ADMIN_TOKEN`: Bearer token for `/admin/*` endpoints (never shared with `apps/site`)
- Optional `ALLOWED_EPOCHS`: comma-separated 32-hex allowlist in addition to registered epochs in `RAW`

## 3. Deploying Application Updates

Deploy the ingest Worker before the site whenever the contract or RPC surface changes:

```sh
# 1. Run full local verification
npm run typecheck
npm test
npm run deps:check
node tools/trace-table.ts --check
node tools/verify-release-v2.ts --smoke

# 2. Deploy ingest Worker (dev or production)
cd apps/ingest && npx wrangler deploy --env <dev|production>

# 3. Build and deploy site Worker
CLOUDFLARE_ENV=<dev|production> STATIC_ORIGIN=<static-origin> LOOP_DEV_INGEST=0 npm run -w @loop/site build
cd apps/site && npx wrangler deploy --env <dev|production>
```

Data publication itself requires **no application rebuild** once deployed.
`npm run deploy:dev -- --no-data --no-push` deploys the Workers and application assets alone.
Data-free deployment is the default. Only `--upload-fixtures` copies a local fixture to R2, under
`fixtures/<tenant>/`, outside the selected data and preview cards. Use an isolated development bucket.

## 4. Registering & Activating a Stream Epoch

Every independent stream history uses a fresh 32-character lowercase hex `epoch` ID (never reuse an epoch after a reset). Unknown epochs are refused with HTTP `403`.

1. Register an epoch (allows ingestion in shadow mode without switching the public site yet):

```sh
curl -fsS -X POST \
  -H "authorization: Bearer ${ADMIN_TOKEN}" \
  -H "content-type: application/json" \
  -d '{"action":"register","epoch":"<32-hex-epoch>","schema":"in-the-loop@2"}' \
  "${INGEST_URL}/admin/in-the-loop/epoch"
```

2. Start the v2 collector against the outbox root (`<outbox>`, where `R = <outbox>/<epoch>` sits outside both repositories):

```sh
node collector/collect.ts \
  --mode ready \
  --outbox /var/lib/loop-outbox \
  --epoch <32-hex-epoch> \
  --destination <local|dev|production> \
  --endpoint "${INGEST_URL}" \
  --tenant in-the-loop \
  --key-file /run/secrets/viewer-ingest-key \
  --watch
```

The collector supervises `records` and `live` loops independently, watches `R/ready/<lane>/`, drains all queued batches before sleeping, verifies manifests/segments without mutating `ready/`, and writes atomic receipts to:

```text
R/receipts/<destination>/<lane>/<batchId>.json
```

On startup each lane loads the newest local receipt even if its ready directory has been
reclaimed. Every drain checks that the destination still confirms the same receipt and covers
its sequence. A regressed receipt stops only that lane. Stop exporter garbage collection,
retain the original receipts and frozen batch chain, and reconcile the destination before
restarting. Never delete acknowledgements to force a replay after a restore. For a destination
that cannot recover the accepted chain, use a freshly verified epoch. During rehearsal keep a
nonzero retention interval and use a one-shot collector audit before authorizing reclamation.

If the destination falls behind a receipt, the collector leaves a durable
`.recovery-required` marker in that lane's receipt directory. Keep both processes stopped
for that lane. Preserve the ready files and receipts, restore the destination to the last
independently verified boundary and confirm the receipt bytes and sequence match. Only then
move the marker aside and restart the collector before the exporter. If the factory already
recorded a receipt conflict, re-anchor with a full scan after recovery. Never remove receipts
to force a replay. Retain the previous permitted generation.

3. Inspect ingest progress (separate `received`, `complete`, `published`, and `generation`):

```sh
curl -fsS \
  -H "authorization: Bearer ${ADMIN_TOKEN}" \
  "${INGEST_URL}/admin/in-the-loop/status?epoch=<32-hex-epoch>"
```

4. Activate explicitly only when the chosen epoch's `published` equals its current `complete` boundary. The
   published sequence in this status refers to the epoch pointer. Confirm the public selection separately.
   Production requires the matching release evidence from the strict, stripped replay, including on
   rollback. Use its `epoch`, `sourceSha`, `through`, `batchId` and `snapshot` in the `release` object.
   For isolated dev with `STRICT_COPY=false`, this object is optional.

```sh
curl -fsS -X POST \
  -H "authorization: Bearer ${ADMIN_TOKEN}" \
  -H "content-type: application/json" \
  -d '{"action":"activate","epoch":"<32-hex-epoch>","release":{"epoch":"<32-hex-epoch>","sourceSha":"<40-hex>","through":123,"batchId":"<64-hex>","snapshot":"s1-<16-hex>"}}' \
  "${INGEST_URL}/admin/in-the-loop/epoch"
```

Registration alone permits ingestion. An empty, incomplete or mismatched activation returns HTTP 409.
The tenant publication writer checks the descriptor, all document hashes, coverage, trace index and
preview cards. `data/in-the-loop/latest.json` is authoritative. The writer updates it conditionally with a
strictly increasing public generation and verifies readback before updating the registry and
`data/in-the-loop/active-epoch.json`. After interruption, `GET /admin/in-the-loop/epoch` repairs these
mirrors using the selected pointer. Check the public pointer and `/live/state.json` against the evidence.
A generation belongs on the pointer. Rebuilding identical data in one epoch keeps the descriptor bytes
and snapshot ID unchanged. A different epoch has its own ID.

## 5. Reprojecting After Compiler or Adapter Changes

Reproject replays from the latest compatible verified folded checkpoint (or cold replay if adapter/compiler/schema changed) at the current `complete` boundary and advances `generation` even when `seq` is unchanged:

```sh
curl -fsS -X POST \
  -H "authorization: Bearer ${ADMIN_TOKEN}" \
  "${INGEST_URL}/admin/in-the-loop/reproject?epoch=<32-hex-epoch>"
```

## 6. Live Log Kill Switch, Purge & Trace Withdrawals

### Pause live log text (keeps safe factory status running)

```sh
curl -fsS -X POST \
  -H "authorization: Bearer ${ADMIN_TOKEN}" \
  -H "content-type: application/json" \
  -d '{"action":"pause"}' \
  "${INGEST_URL}/admin/in-the-loop/logs?epoch=<32-hex-epoch>"
```

- Enforced at both ingestion and read time (`FactoryLive` drops incoming `log-event` text while paused and returns empty `no-store` responses with `x-loop-log-paused: 1`).
- Persisted tenant-wide in private `RAW` (`raw/in-the-loop/withdrawals.json`) so switching or rolling back epochs never re-exposes paused logs.
- Connected `<agent-log>` elements immediately abort in-flight fetches and clear visible rows.

### Purge all retained live log rows

Purge is tenant-wide. It pauses logging first and includes every registered epoch and the
legacy store, even with an epoch in the request URL. It removes staged uploads, sealed blocks
and SQLite tails while retaining transport receipts. A failed delete leaves publication paused.
Retry the purge and check its success before issuing a separate resume. The collector may need
to restage interrupted batches from the original ready directory. Before resuming, verify
that historical streams return no text. Keep live text enrollment off throughout rehearsal.

```sh
curl -fsS -X POST \
  -H "authorization: Bearer ${ADMIN_TOKEN}" \
  -H "content-type: application/json" \
  -d '{"action":"purge"}' \
  "${INGEST_URL}/admin/in-the-loop/logs?epoch=<32-hex-epoch>"
```

### Resume live log text (sets resume cutoff)

```sh
curl -fsS -X POST \
  -H "authorization: Bearer ${ADMIN_TOKEN}" \
  -H "content-type: application/json" \
  -d '{"action":"resume"}' \
  "${INGEST_URL}/admin/in-the-loop/logs?epoch=<32-hex-epoch>"
```

- Sets a fresh `resumeCutoff` timestamp (persisted tenant-wide and returned in `/live/state.json` and `x-loop-resume-cutoff`).
- Both server ingestion/reads and `<agent-log>` reject delayed log text from before `resumeCutoff`.

### Withdraw a session trace archive link

```sh
curl -fsS -X POST \
  -H "authorization: Bearer ${ADMIN_TOKEN}" \
  -H "content-type: application/json" \
  -d '{"session":"<session-id>","reason":"operator withdrawal"}' \
  "${INGEST_URL}/admin/in-the-loop/withdraw-trace"
```

- Trace URLs are never embedded in immutable public documents; `/live/trace/<session>` resolves on demand with `Cache-Control: no-store`.
- Withdrawn sessions immediately return `410` (`archiveState: "withheld", publicUrl: null`) across all epochs and historical snapshots. The private link
  index belongs to the selected snapshot. A pending, missing or retired trace supersedes older links
  until a later permitted representation appears. A withdrawal takes precedence over every representation.

## 7. Rollback Procedure (Verified Prior Epoch)

To roll back to a previously published verified epoch without losing withdrawals or live pause/cutoff state:

1. Verify the target prior epoch has a recorded published snapshot in `GET /admin/in-the-loop/status?epoch=<prior-epoch>`.
2. Execute the rollback:

```sh
curl -fsS -X POST \
  -H "authorization: Bearer ${ADMIN_TOKEN}" \
  -H "content-type: application/json" \
  -d '{"action":"rollback","epoch":"<prior-32-hex-epoch>","release":{"epoch":"<prior-32-hex-epoch>","sourceSha":"<40-hex>","through":123,"batchId":"<64-hex>","snapshot":"s1-<16-hex>"}}' \
  "${INGEST_URL}/admin/in-the-loop/epoch"
```

3. Confirm verification:
   - `data/in-the-loop/active-epoch.json` points to `<prior-32-hex-epoch>`.
   - `data/in-the-loop/latest.json` points to the prior epoch's verified snapshot ID with a strictly higher `generation`.
   - `GET /live/state.json` returns the prior `epoch`, incremented `generation`, and prior `snapshot` ID.
   - `GET /live/trace/<withdrawn-session>` still returns `410` (`withheld`).
   - If live logs were paused prior to rollback, `logsPaused: true` and `resumeCutoff` remain enforced on the rolled-back epoch.

Note: Content already downloaded to a user's browser before a pause or withdrawal cannot be recalled remotely; `no-store` prevents edge and browser caches from serving withdrawn log text or trace URLs to subsequent requests.

### Audit the selected generation

Run this check in the operator's monitoring process after each expected publication.
Pass fresh private JSON observations from the exporter status, epoch-specific ingest status
and the served latest pointer. Keep the audit output with the verified rollback target.
A nonzero exit is an alert, including a missing publication, a newer contradictory boundary,
a destination recovery hold or a coverage regression. It performs no queue or writer work.

```sh
node tools/audit-publication.ts "$private_release_file" "$export_status" "$ingest_status" "$latest"
```
