# Viewer v2 Deployment, Operations & Rollback Runbook

This runbook documents operating the continuously updating v2 viewer (`in-the-loop@2`, envelope `v=1`) across `local`, `dev`, and `production` environments without rebuilding the application to publish new data snapshots.

## 1. Contract Bundle & Digest Pinning

The viewer repository owns the published v2 schema bundle and byte test vectors:

- Bundle directory: `packages/contract/schemas/streams/in-the-loop/v2/`
- Digest inventory: `packages/contract/schemas/streams/in-the-loop/v2/digests.json`
- Bundle SHA-256: `de4fa49767aadfd7c97570052edbafcbfa2a2366c86f3248b1c8264708478e26`
- 222-byte interop vector (`vectors/commit-day-interop.ndjson`):
  - SHA-256: `5506dd795ff5d592b0c5eb0236399be8a8f3fae476a95fd2fc43c72b87640874`

Verify the bundle and strict production policy locally before any deployment:

```sh
node tools/verify-release-v2.ts --strict --strip
```

To gate against a real production ready directory:

```sh
node tools/verify-release-v2.ts --strict --strip --ready-dir /path/to/<outbox>/<epoch>/ready/records
```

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
node tools/verify-release-v2.ts --strict --strip

# 2. Deploy ingest Worker (dev or production)
cd apps/ingest && npx wrangler deploy --env <dev|production>

# 3. Build and deploy site Worker
CLOUDFLARE_ENV=<dev|production> STATIC_ORIGIN=<static-origin> LOOP_DEV_INGEST=0 npm run -w @loop/site build
cd apps/site && npx wrangler deploy --env <dev|production>
```

Data publication itself requires **no application rebuild** once deployed.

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

3. Inspect ingest progress (separate `received`, `complete`, `published`, and `generation`):

```sh
curl -fsS \
  -H "authorization: Bearer ${ADMIN_TOKEN}" \
  "${INGEST_URL}/admin/in-the-loop/status?epoch=<32-hex-epoch>"
```

4. Activate the epoch explicitly once its initial verified snapshot is published:

```sh
curl -fsS -X POST \
  -H "authorization: Bearer ${ADMIN_TOKEN}" \
  -H "content-type: application/json" \
  -d '{"action":"activate","epoch":"<32-hex-epoch>"}' \
  "${INGEST_URL}/admin/in-the-loop/epoch"
```

Activation switches `data/in-the-loop/active-epoch.json` and conditionally updates `data/in-the-loop/latest.json` with an incremented `generation` and verified pointer readback. Open browser tabs adopt the new version atomically via `/live/state.json` without reload.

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
- Persisted tenant-wide in private `RAW` (`private/in-the-loop/withdrawals.json`) so switching or rolling back epochs never re-exposes paused logs.
- Connected `<agent-log>` elements immediately abort in-flight fetches and clear visible rows.

### Purge all retained live log rows (sealed R2 ranges and short SQLite tails)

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
- Withdrawn sessions immediately return `410` (`archiveState: "withheld", publicUrl: null`) across all epochs and historical snapshots.

## 7. Rollback Procedure (Verified Prior Epoch)

To roll back to a previously published verified epoch without losing withdrawals or live pause/cutoff state:

1. Verify the target prior epoch has a recorded published snapshot in `GET /admin/in-the-loop/status?epoch=<prior-epoch>`.
2. Execute the rollback:

```sh
curl -fsS -X POST \
  -H "authorization: Bearer ${ADMIN_TOKEN}" \
  -H "content-type: application/json" \
  -d '{"action":"rollback","epoch":"<prior-32-hex-epoch>"}' \
  "${INGEST_URL}/admin/in-the-loop/epoch"
```

3. Confirm verification:
   - `data/in-the-loop/active-epoch.json` points to `<prior-32-hex-epoch>`.
   - `data/in-the-loop/latest.json` points to the prior epoch's verified snapshot ID with a strictly higher `generation`.
   - `GET /live/state.json` returns the prior `epoch`, incremented `generation`, and prior `snapshot` ID.
   - `GET /live/trace/<withdrawn-session>` still returns `410` (`withheld`).
   - If live logs were paused prior to rollback, `logsPaused: true` and `resumeCutoff` remain enforced on the rolled-back epoch.

Note: Content already downloaded to a user's browser before a pause or withdrawal cannot be recalled remotely; `no-store` prevents edge and browser caches from serving withdrawn log text or trace URLs to subsequent requests.
