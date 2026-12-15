/**
 * FactoryRecords: one per (tenant, epoch) — or per tenant for legacy v1 fixtures.
 *
 * Separates three watermarks:
 *  - received: contiguous staged + committed bytes starting from seq 1;
 *  - complete: full committed batches (only complete boundaries are eligible for projection);
 *  - published: verified active snapshot pointer readback.
 *
 * Zero cross-DO dependencies: never calls FactoryLive.
 */
import { DurableObject } from 'cloudflare:workers';
import {
  RECEIPT_FORMAT,
  canonicalJson,
  findSecrets,
  isHex32,
  isHex64,
  parseNdjson,
  parseSegmentRelPath,
  segmentName,
  sha256Hex,
  utf8RowCompare,
  verifyManifestBytes,
  type AcceptedRange,
  type BatchManifest,
  type BatchReceipt,
  type CoverageMap,
  type Envelope,
  type IngestReply,
  type V2CommitReply,
  type V2RecordsHighWater,
  type V2SegmentReply,
} from '@loop/contract';
import { restrictTraceLinks } from './epochs.ts';
import { activationGeneration, publish, reconcileSelection, registerEpoch, type Publication, type EpochRequest } from './selection.ts';
import { destinationOf, type Env } from './env.ts';
import { tenant as tenantEntryV1, tenantV2 } from './tenants.ts';

const DEBOUNCE_MS = 2_000;
const PROJECTION_STALE_MS = 15 * 60_000;
const MAX_DIAGNOSTICS = 50;
const BASE_RETRY_MS = 5_000;
const MAX_RETRY_MS = 5 * 60_000;

export interface SegmentRow {
  from: number;
  to: number;
  key: string;
  sha256: string;
  transportSha256: string;
  count: number;
  batchId: string;
}

export interface CheckpointMeta {
  seq: number;
  key: string;
  sha256: string;
  adapterVersion: string;
  schema: string;
}

export interface ProjectionBoundary {
  tenant: string;
  epoch: string | null;
  schema: string;
  upTo: number;
  segments: SegmentRow[];
  source: { sha: string | null; at: string | null };
  coverage: CoverageMap | null;
  checkpoint: CheckpointMeta | null;
  previousSnapshot: string | null;
}

export class FactoryRecords extends DurableObject<Env> {
  private sql: SqlStorage;

  // Only the tenant publication instance handles these calls. R2 awaits otherwise
  // permit interleaving. A restart recovers the selection from latest.json.
  private publicationTail = Promise.resolve();
  private ordered<T>(work: () => Promise<T>): Promise<T> {
    const result = this.publicationTail.then(work);
    this.publicationTail = result.then(() => {}, () => {});
    return result;
  }

  async registerEpoch(req: EpochRequest) {
    return this.ordered(() => registerEpoch(this.env, req));
  }

  async reconcileSelection(tenant: string) {
    return this.ordered(() => reconcileSelection(this.env, tenant));
  }

  async publish(req: Publication) {
    return this.ordered(() => publish(this.env, req));
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS segments (
      from_seq INTEGER PRIMARY KEY, to_seq INTEGER NOT NULL, key TEXT NOT NULL, sha256 TEXT NOT NULL,
      transport_sha256 TEXT NOT NULL DEFAULT '', count INTEGER NOT NULL, bytes INTEGER NOT NULL,
      received_at TEXT NOT NULL, batch_id TEXT NOT NULL DEFAULT '')`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS staged_segments (
      batch_id TEXT NOT NULL, from_seq INTEGER NOT NULL, to_seq INTEGER NOT NULL, elem_type TEXT NOT NULL,
      key TEXT NOT NULL, transport_sha256 TEXT NOT NULL, stored_sha256 TEXT NOT NULL,
      count INTEGER NOT NULL, bytes INTEGER NOT NULL, source_sha TEXT, first_key TEXT NOT NULL DEFAULT '',
      last_key TEXT NOT NULL DEFAULT '', staged_at TEXT NOT NULL,
      PRIMARY KEY (batch_id, from_seq))`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS batches (
      batch_id TEXT PRIMARY KEY, kind TEXT NOT NULL, from_seq INTEGER NOT NULL, to_seq INTEGER NOT NULL,
      previous TEXT, source_sha TEXT, source_at TEXT NOT NULL, coverage TEXT,
      receipt_json TEXT NOT NULL, committed_at TEXT NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS diagnostics (
      id TEXT PRIMARY KEY, key TEXT NOT NULL, created_at TEXT NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
    // Migrate existing local v1 tables additively if needed.
    for (const ddl of [
      `ALTER TABLE segments ADD COLUMN transport_sha256 TEXT NOT NULL DEFAULT ''`,
      `ALTER TABLE segments ADD COLUMN batch_id TEXT NOT NULL DEFAULT ''`,
    ]) {
      try {
        this.sql.exec(ddl);
      } catch {
        // Column already exists.
      }
    }
  }

  private get(k: string): string | null {
    const row = this.sql.exec<{ v: string }>('SELECT v FROM meta WHERE k = ?', k).toArray()[0];
    return row ? row.v : null;
  }

  private set(k: string, v: string | number | null): void {
    if (v === null) this.sql.exec('DELETE FROM meta WHERE k = ?', k);
    else this.sql.exec('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, String(v));
  }

  get received(): number {
    return Number(this.get('received') ?? 0);
  }

  get complete(): number {
    const c = this.get('complete');
    if (c !== null) return Number(c);
    // Backward compatibility for legacy v1 DOs that only stored `received`.
    return this.get('epoch') ? 0 : this.received;
  }

  get published(): number {
    return Number(this.get('published') ?? 0);
  }

  get generation(): number {
    return Number(this.get('published_generation') ?? 0);
  }

  state() {
    return {
      tenant: this.get('tenant'),
      epoch: this.get('epoch'),
      schema: this.get('schema') ?? 'in-the-loop@1',
      received: this.received,
      complete: this.complete,
      published: this.published,
      generation: this.generation,
      snapshot: this.get('snapshot'),
      lastBatchId: this.get('last_batch_id'),
      projecting: this.get('projecting'),
      lastError: this.get('last_error'),
    };
  }

  private recomputeReceived(): number {
    let cursor = this.complete;
    const staged = this.sql
      .exec<{ from_seq: number; to_seq: number }>('SELECT from_seq, to_seq FROM staged_segments WHERE to_seq > ? ORDER BY from_seq ASC', cursor)
      .toArray();
    for (const row of staged) {
      if (row.from_seq <= cursor + 1 && row.to_seq > cursor) {
        cursor = row.to_seq;
      } else if (row.from_seq > cursor + 1) {
        break;
      }
    }
    this.set('received', cursor);
    return cursor;
  }

  private async recordDiagnostic(tenant: string, epoch: string | null, lane: 'records', payload: Record<string, unknown>): Promise<string> {
    const now = new Date().toISOString();
    const id = `${now.replace(/[:.]/g, '')}-${(await sha256Hex(canonicalJson({ now, ...payload }))).slice(0, 12)}`;
    const scope = epoch ? `${tenant}/epochs/${epoch}` : tenant;
    const key = `diagnostics/${scope}/${lane}/${id}.json`;
    await this.env.RAW.put(key, `${canonicalJson({ id, at: now, lane, ...payload })}\n`, {
      httpMetadata: { contentType: 'application/json; charset=utf-8' },
    });
    this.sql.exec('INSERT OR REPLACE INTO diagnostics (id, key, created_at) VALUES (?, ?, ?)', id, key, now);
    const old = this.sql
      .exec<{ id: string; key: string }>('SELECT id, key FROM diagnostics ORDER BY created_at DESC LIMIT -1 OFFSET ?', MAX_DIAGNOSTICS)
      .toArray();
    if (old.length) {
      await this.env.RAW.delete(old.map((r) => r.key));
      for (const r of old) this.sql.exec('DELETE FROM diagnostics WHERE id = ?', r.id);
    }
    return id;
  }

  // ---- V2 lane-isolated API -------------------------------------------------------------------------

  highWaterV2(tenant: string, epoch: string, lookupBatchId?: string | null): V2RecordsHighWater {
    const dest = destinationOf(this.env);
    const staged = this.sql
      .exec<{ from_seq: number; to_seq: number; batch_id: string; transport_sha256: string }>(
        'SELECT from_seq, to_seq, batch_id, transport_sha256 FROM staged_segments ORDER BY from_seq ASC',
      )
      .toArray();
    const committed = this.sql
      .exec<{ from_seq: number; to_seq: number; batch_id: string; transport_sha256: string; sha256: string }>(
        'SELECT from_seq, to_seq, batch_id, transport_sha256, sha256 FROM segments ORDER BY from_seq DESC LIMIT 64',
      )
      .toArray()
      .reverse();
    const acceptedRanges: AcceptedRange[] = [
      ...committed.map((r) => ({ from: r.from_seq, to: r.to_seq, batchId: r.batch_id, transportSha256: r.transport_sha256 || r.sha256 })),
      ...staged.map((r) => ({ from: r.from_seq, to: r.to_seq, batchId: r.batch_id, transportSha256: r.transport_sha256 })),
    ];

    let receipt: BatchReceipt | null | undefined;
    if (lookupBatchId) {
      const row = this.sql.exec<{ receipt_json: string }>('SELECT receipt_json FROM batches WHERE batch_id = ?', lookupBatchId).toArray()[0];
      receipt = row ? (JSON.parse(row.receipt_json) as BatchReceipt) : null;
    }

    return {
      v: 2,
      tenant,
      destination: dest,
      epoch,
      lane: 'records',
      schema: this.get('schema') ?? 'in-the-loop@2',
      received: this.received,
      complete: this.complete,
      published: this.published,
      generation: this.generation,
      snapshot: this.get('snapshot'),
      lastBatchId: this.get('last_batch_id'),
      acceptedRanges,
      ...(lookupBatchId ? { receipt } : {}),
    };
  }

  async stageSegmentV2(params: {
    tenant: string;
    epoch: string;
    batchId: string;
    from: number;
    to: number;
    rawBytes: Uint8Array;
    declaredSchema?: string | null;
    expectedSha256?: string | null;
    expectedType?: string | null;
  }): Promise<{ status: number; reply: V2SegmentReply }> {
    const { tenant, epoch, batchId, from, to, rawBytes, declaredSchema, expectedSha256, expectedType } = params;
    const hw = () => this.highWaterV2(tenant, epoch);

    if (!isHex32(epoch) || !isHex64(batchId)) {
      return { status: 400, reply: { ok: false, problems: ['invalid epoch or batchId'], highWater: hw() } };
    }
    const existingEpoch = this.get('epoch');
    if (existingEpoch && existingEpoch !== epoch) {
      return { status: 409, reply: { ok: false, conflict: true, problems: [`DO epoch mismatch: ${existingEpoch} != ${epoch}`], highWater: hw() } };
    }
    const t = tenantV2(tenant, declaredSchema ?? undefined);
    if (!t) {
      return { status: 422, reply: { ok: false, problems: [`unsupported tenant/schema: ${tenant} / ${declaredSchema ?? 'in-the-loop@2'}`], highWater: hw() } };
    }
    this.set('tenant', tenant);
    this.set('epoch', epoch);
    this.set('schema', t.schema);

    const transportSha = await sha256Hex(rawBytes);

    // Check idempotency / conflicts against committed segments first!
    const committedOverlap = this.sql
      .exec<{ from_seq: number; to_seq: number; transport_sha256: string; sha256: string; batch_id: string }>(
        'SELECT from_seq, to_seq, transport_sha256, sha256, batch_id FROM segments WHERE from_seq <= ? AND to_seq >= ?',
        to, from,
      )
      .toArray();
    for (const c of committedOverlap) {
      const cSha = c.transport_sha256 || c.sha256;
      if (c.from_seq === from && c.to_seq === to && cSha === transportSha && (!c.batch_id || c.batch_id === batchId)) {
        return { status: 200, reply: { ok: true, duplicate: true, transportSha256: transportSha, storedSha256: c.sha256, highWater: hw() } };
      }
      return {
        status: 409,
        reply: {
          ok: false,
          conflict: true,
          problems: [`range ${from}-${to} conflicts with committed segment ${c.from_seq}-${c.to_seq} (batch ${c.batch_id})`],
          highWater: hw(),
        },
      };
    }

    // Check staged segments for exact duplicate or conflict on same/overlapping range.
    const stagedOverlap = this.sql
      .exec<{ batch_id: string; from_seq: number; to_seq: number; transport_sha256: string; stored_sha256: string }>(
        'SELECT batch_id, from_seq, to_seq, transport_sha256, stored_sha256 FROM staged_segments WHERE from_seq <= ? AND to_seq >= ?',
        to, from,
      )
      .toArray();
    for (const s of stagedOverlap) {
      if (s.batch_id === batchId && s.from_seq === from && s.to_seq === to && s.transport_sha256 === transportSha) {
        return {
          status: 200,
          reply: { ok: true, duplicate: true, transportSha256: s.transport_sha256, storedSha256: s.stored_sha256, highWater: hw() },
        };
      }
      return {
        status: 409,
        reply: {
          ok: false,
          conflict: true,
          problems: [`range ${from}-${to} conflicts with staged segment ${s.from_seq}-${s.to_seq} (batch ${s.batch_id})`],
          highWater: hw(),
        },
      };
    }

    // Validate exact transport bytes, strip dev-only fields if configured, and re-validate after stripping.
    const prepared = await t.validator.prepareForStorage(rawBytes, {
      expectedLane: 'records',
      expectedFrom: from,
      expectedTo: to,
      expectedType: expectedType ?? undefined,
      expectedSha256: expectedSha256 ?? undefined,
      stripDevOnly: this.env.DEV_FIELDS === 'strip',
    });

    if (!prepared.ok) {
      const diagnosticId = await this.recordDiagnostic(tenant, epoch, 'records', {
        stage: 'segment',
        batchId,
        from,
        to,
        bytes: rawBytes.length,
        transportSha256: prepared.transportSha256,
        secretKinds: prepared.report.secretKinds,
        problems: prepared.problems,
      });
      return {
        status: 422,
        reply: { ok: false, diagnosticId, problems: prepared.problems, highWater: hw() },
      };
    }

    // Extract source.sha from first line (already validated uniformly across segment by checkSegmentBytes? Let's confirm all lines agree on source.sha!).
    const parsedEnvs = parseNdjson(prepared.storedNdjson) as Envelope[];
    const sourceSha = parsedEnvs[0]!.source.sha;
    const firstKey = parsedEnvs[0]!.key;
    const lastKey = parsedEnvs[parsedEnvs.length - 1]!.key;
    for (let i = 1; i < parsedEnvs.length; i++) {
      if (parsedEnvs[i]!.source.sha !== sourceSha) {
        const problems = [`line ${i + 1}: inconsistent source.sha within segment`];
        const diagnosticId = await this.recordDiagnostic(tenant, epoch, 'records', { stage: 'segment', batchId, from, to, problems });
        return { status: 422, reply: { ok: false, diagnosticId, problems, highWater: hw() } };
      }
    }

    const key = `raw/${tenant}/epochs/${epoch}/staged/records/${batchId}/${segmentName(from, to)}`;
    await this.env.RAW.put(key, prepared.storedNdjson, {
      httpMetadata: { contentType: 'application/x-ndjson' },
      sha256: prepared.storedSha256,
    });
    this.sql.exec(
      `INSERT INTO staged_segments
       (batch_id, from_seq, to_seq, elem_type, key, transport_sha256, stored_sha256, count, bytes, source_sha, first_key, last_key, staged_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      batchId,
      from,
      to,
      prepared.report.type!,
      key,
      prepared.transportSha256,
      prepared.storedSha256,
      prepared.report.events,
      rawBytes.length,
      sourceSha,
      firstKey,
      lastKey,
      new Date().toISOString(),
    );
    this.recomputeReceived();
    return {
      status: 200,
      reply: {
        ok: true,
        transportSha256: prepared.transportSha256,
        storedSha256: prepared.storedSha256,
        highWater: hw(),
      },
    };
  }

  async commitBatchV2(params: {
    tenant: string;
    epoch: string;
    batchId: string;
    manifestBytes: Uint8Array;
  }): Promise<{ status: number; reply: V2CommitReply }> {
    const { tenant, epoch, batchId, manifestBytes } = params;
    const hw = () => this.highWaterV2(tenant, epoch);

    // 1. Check idempotent retry on an already-committed batch BEFORE modifying anything.
    const existingBatch = this.sql
      .exec<{ receipt_json: string; from_seq: number; to_seq: number }>('SELECT receipt_json, from_seq, to_seq FROM batches WHERE batch_id = ?', batchId)
      .toArray()[0];
    if (existingBatch) {
      const actualSha = await sha256Hex(manifestBytes);
      if (actualSha !== batchId) {
        return {
          status: 409,
          reply: { ok: false, conflict: true, problems: [`manifest sha256 ${actualSha} != committed batchId ${batchId}`], highWater: hw() },
        };
      }
      return {
        status: 200,
        reply: { ok: true, duplicate: true, receipt: JSON.parse(existingBatch.receipt_json) as BatchReceipt, highWater: hw() },
      };
    }

    const t = tenantV2(tenant);
    if (!t) return { status: 404, reply: { ok: false, problems: ['unknown tenant'], highWater: hw() } };

    // 2. Verify manifest bytes against batchId, stream, schema, epoch, and lane.
    const verified = await verifyManifestBytes(manifestBytes, batchId, {
      expectedStream: tenant,
      expectedSchema: t.schema,
      expectedEpoch: epoch,
      expectedLane: 'records',
    });
    if (!verified.ok) {
      const diagnosticId = await this.recordDiagnostic(tenant, epoch, 'records', {
        stage: 'commit',
        batchId,
        problems: verified.problems,
      });
      return { status: 422, reply: { ok: false, diagnosticId, problems: verified.problems, highWater: hw() } };
    }
    const manifest: BatchManifest = verified.manifest;

    const existingEpoch = this.get('epoch');
    if (existingEpoch && existingEpoch !== epoch) {
      return { status: 409, reply: { ok: false, conflict: true, problems: [`DO epoch mismatch: ${existingEpoch} != ${epoch}`], highWater: hw() } };
    }
    this.set('tenant', tenant);
    this.set('epoch', epoch);
    this.set('schema', manifest.schema);

    // 3. Validate predecessor & sequence continuity against last committed batch.
    const lastBatchId = this.get('last_batch_id');
    const complete = this.complete;
    if (manifest.kind === 'snapshot') {
      if (manifest.previous !== null || manifest.from !== 1 || lastBatchId !== null || complete !== 0) {
        return {
          status: 409,
          reply: {
            ok: false,
            conflict: true,
            problems: [`snapshot batch requires empty epoch (complete=${complete}, lastBatchId=${lastBatchId ?? 'null'})`],
            highWater: hw(),
          },
        };
      }
    } else {
      if (manifest.previous !== lastBatchId) {
        return {
          status: 409,
          reply: {
            ok: false,
            conflict: true,
            problems: [`predecessor mismatch: manifest.previous=${manifest.previous ?? 'null'}, expected ${lastBatchId ?? 'null'}`],
            highWater: hw(),
          },
        };
      }
      if (manifest.from !== complete + 1) {
        return {
          status: 409,
          reply: {
            ok: false,
            conflict: true,
            problems: [`sequence gap: expected from=${complete + 1}, got ${manifest.from}`],
            highWater: hw(),
          },
        };
      }
    }

    // 4. Verify every declared segment is staged for this batchId with exact range, type, count, bytes, transportSha256, source.sha, and cross-segment ordering.
    const stagedRows = this.sql
      .exec<{
        from_seq: number;
        to_seq: number;
        elem_type: string;
        key: string;
        transport_sha256: string;
        stored_sha256: string;
        count: number;
        bytes: number;
        source_sha: string | null;
        first_key: string;
        last_key: string;
      }>('SELECT from_seq, to_seq, elem_type, key, transport_sha256, stored_sha256, count, bytes, source_sha, first_key, last_key FROM staged_segments WHERE batch_id = ? ORDER BY from_seq ASC', batchId)
      .toArray();
    const stagedByFrom = new Map(stagedRows.map((r) => [r.from_seq, r]));

    if (stagedRows.length !== manifest.segments.length) {
      return {
        status: 409,
        reply: {
          ok: false,
          problems: [`incomplete batch staging: ${stagedRows.length} staged vs ${manifest.segments.length} declared in manifest`],
          highWater: hw(),
        },
      };
    }

    let prevRow: { type: string; key: string } | null = null;
    for (const seg of manifest.segments) {
      const parsedPath = parseSegmentRelPath(seg.path);
      if (!parsedPath.ok) {
        return { status: 422, reply: { ok: false, problems: [parsedPath.error], highWater: hw() } };
      }
      const st = stagedByFrom.get(seg.from);
      if (!st) {
        return { status: 409, reply: { ok: false, problems: [`missing staged segment ${seg.from}-${seg.to}`], highWater: hw() } };
      }
      if (
        st.to_seq !== seg.to ||
        st.elem_type !== parsedPath.value.type ||
        st.count !== seg.count ||
        st.bytes !== seg.bytes ||
        st.transport_sha256 !== seg.sha256 ||
        st.source_sha !== manifest.source.sha
      ) {
        return {
          status: 409,
          reply: {
            ok: false,
            conflict: true,
            problems: [`staged segment ${seg.from}-${seg.to} disagrees with manifest metadata or source.sha`],
            highWater: hw(),
          },
        };
      }
      if (prevRow && utf8RowCompare({ type: st.elem_type, key: st.first_key }, prevRow) <= 0) {
        return {
          status: 422,
          reply: { ok: false, problems: [`batch rows out of UTF-8 order or duplicate key across segments at ${st.elem_type}/${st.first_key}`], highWater: hw() },
        };
      }
      prevRow = { type: st.elem_type, key: st.last_key };
    }

    // Deny superseded URLs across epochs before acknowledging the restriction. Failure
    // after this point leaves a conservative denial in force until idempotent retry.
    const unavailable: string[] = [], withdrawn: string[] = [];
    for (const row of stagedRows) {
      if (row.elem_type !== 'session') continue;
      const bytes = await (await this.env.RAW.get(row.key))?.text();
      if (!bytes || (await sha256Hex(bytes)) !== row.stored_sha256) {
        return { status: 409, reply: { ok: false, problems: ['missing or corrupt staged session data'], highWater: hw() } };
      }
      for (const entry of parseNdjson(bytes) as Envelope<{ archiveState: string; publicUrl: string | null }>[]) {
        if (entry.data?.archiveState === 'withheld') withdrawn.push(entry.key);
        else if (entry.deleted || entry.data?.archiveState !== 'available' || !entry.data.publicUrl) unavailable.push(entry.key);
      }
    }
    await restrictTraceLinks(this.env, tenant, epoch, manifest.to, manifest.source.at, unavailable, withdrawn);

    // 5. Persist immutable original manifest bytes to RAW before committing metadata atomically.
    const manifestKey = `raw/${tenant}/epochs/${epoch}/manifests/records/${batchId}.json`;
    await this.env.RAW.put(manifestKey, manifestBytes, {
      httpMetadata: { contentType: 'application/json; charset=utf-8' },
      sha256: batchId,
    });

    const acceptedAt = new Date().toISOString();
    const receipt: BatchReceipt = {
      format: RECEIPT_FORMAT,
      stream: tenant,
      epoch,
      destination: destinationOf(this.env),
      lane: 'records',
      batchId,
      through: manifest.to,
      status: 'complete',
      acceptedAt,
    };
    const receiptJson = canonicalJson(receipt);

    // Promote staged segments to committed segments atomically inside SQLite!
    for (const st of stagedRows) {
      this.sql.exec(
        `INSERT INTO segments (from_seq, to_seq, key, sha256, transport_sha256, count, bytes, received_at, batch_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        st.from_seq,
        st.to_seq,
        st.key,
        st.stored_sha256,
        st.transport_sha256,
        st.count,
        st.bytes,
        acceptedAt,
        batchId,
      );
    }
    this.sql.exec('DELETE FROM staged_segments WHERE batch_id = ?', batchId);
    this.sql.exec(
      `INSERT INTO batches (batch_id, kind, from_seq, to_seq, previous, source_sha, source_at, coverage, receipt_json, committed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      batchId,
      manifest.kind,
      manifest.from,
      manifest.to,
      manifest.previous,
      manifest.source.sha,
      manifest.source.at,
      manifest.coverage ? canonicalJson(manifest.coverage) : null,
      receiptJson,
      acceptedAt,
    );
    this.set('complete', manifest.to);
    this.set('last_batch_id', batchId);
    this.set('complete_source_sha', manifest.source.sha);
    this.set('complete_source_at', manifest.source.at);
    this.set('complete_coverage', manifest.coverage ? canonicalJson(manifest.coverage) : null);
    this.recomputeReceived();

    // A protected release is a wake-up. A later batch must not postpone it.
    const due = Date.now() + (this.env.PUBLICATION_GUARD_EPOCH === epoch ? 0 : DEBOUNCE_MS);
    if ((await this.ctx.storage.getAlarm() ?? Infinity) > due) await this.ctx.storage.setAlarm(due);
    return { status: 200, reply: { ok: true, receipt, highWater: hw() } };
  }

  // ---- Legacy v1 accept (local fixture compatibility, zero cross-DO calls) --------------------------

  async accept(tenant: string, body: string): Promise<{ status: number; reply: Omit<IngestReply, 'highWater'>; recordsHighWater: { received: number; complete: number; published: number; snapshot: string | null } }> {
    this.set('tenant', tenant);
    const t = tenantEntryV1(tenant);
    const rhw = () => ({ received: this.received, complete: this.complete, published: this.published, snapshot: this.get('snapshot') });
    if (!t) return { status: 404, reply: { ok: false, problems: ['unknown tenant'] }, recordsHighWater: rhw() };
    const report = t.validator.checkSegment(body);
    const transportSha = await sha256Hex(body);
    const stored = report.ok && this.env.DEV_FIELDS === 'strip' ? t.validator.stripSegment(body) : body;
    const sha = await sha256Hex(stored);

    if (report.firstSeq !== null) {
      const same = this.sql
        .exec<{ sha256: string; transport_sha256: string; to_seq: number }>('SELECT sha256, transport_sha256, to_seq FROM segments WHERE from_seq = ?', report.firstSeq)
        .toArray()[0];
      if (same && (same.sha256 === sha || same.transport_sha256 === transportSha)) {
        return { status: 200, reply: { ok: true, duplicate: true }, recordsHighWater: rhw() };
      }
    }

    const problems = [...report.problems];
    if (report.ok && report.lane !== 'records') problems.push(`this endpoint takes the records lane, not ${report.lane}`);
    const secrets = findSecrets(body);
    if (secrets.length) problems.push(...[...new Set(secrets.map((s) => s.kind))].map((r) => `possible secret (${r}): the segment was not accepted`));
    if (!report.ok || problems.length) {
      const diagId = await this.recordDiagnostic(tenant, null, 'records', {
        stage: 'v1-segment',
        transportSha256: transportSha,
        bytes: body.length,
        problems,
      });
      return { status: 422, reply: { ok: false, quarantined: diagId, problems }, recordsHighWater: rhw() };
    }

    const expected = this.complete + 1;
    if (report.lastSeq! <= this.complete) return { status: 200, reply: { ok: true, duplicate: true }, recordsHighWater: rhw() };
    if (report.firstSeq !== expected) {
      return { status: 409, reply: { ok: false, problems: [`expected a segment starting at seq ${expected}, got ${report.firstSeq}`] }, recordsHighWater: rhw() };
    }

    const key = `raw/${tenant}/segments/records/${segmentName(report.firstSeq!, report.lastSeq!)}`;
    await this.env.RAW.put(key, stored, { httpMetadata: { contentType: 'application/x-ndjson' }, sha256: sha });
    this.sql.exec(
      'INSERT INTO segments (from_seq, to_seq, key, sha256, transport_sha256, count, bytes, received_at, batch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      report.firstSeq, report.lastSeq, key, sha, transportSha, report.events, stored.length, new Date().toISOString(), '',
    );
    this.set('received', report.lastSeq!);
    this.set('complete', report.lastSeq!);
    await this.ctx.storage.setAlarm(Date.now() + DEBOUNCE_MS);
    return { status: 200, reply: { ok: true }, recordsHighWater: rhw() };
  }

  laneHighWater() {
    return { received: this.received, complete: this.complete, published: this.published, snapshot: this.get('snapshot') };
  }

  // ---- Projection coordination ----------------------------------------------------------------------

  /** Committed segments covering seq 1..upTo, in order, for the projection. */
  segments(upTo: number): SegmentRow[] {
    return this.sql
      .exec<{ from_seq: number; to_seq: number; key: string; sha256: string; transport_sha256: string; count: number; batch_id: string }>(
        'SELECT from_seq, to_seq, key, sha256, transport_sha256, count, batch_id FROM segments WHERE to_seq <= ? ORDER BY from_seq ASC',
        upTo,
      )
      .toArray()
      .map((r) => ({
        from: r.from_seq,
        to: r.to_seq,
        key: r.key,
        sha256: r.sha256,
        transportSha256: r.transport_sha256 || r.sha256,
        count: r.count,
        batchId: r.batch_id,
      }));
  }

  /** Complete-boundary projection inputs: segments, frozen manifest source SHA/at, coverage, latest checkpoint, and prior snapshot. */
  projectionBoundary(upTo: number): ProjectionBoundary {
    const tenant = this.get('tenant') ?? '';
    const epoch = this.get('epoch');
    const schema = this.get('schema') ?? 'in-the-loop@1';
    // Resolve the committed batch at or before upTo for frozen source metadata.
    const batch = this.sql
      .exec<{ to_seq: number; source_sha: string | null; source_at: string; coverage: string | null }>(
        'SELECT to_seq, source_sha, source_at, coverage FROM batches WHERE to_seq <= ? ORDER BY to_seq DESC LIMIT 1',
        upTo,
      )
      .toArray()[0];
    const effectiveUpTo = batch ? batch.to_seq : Math.min(upTo, this.complete);
    const cpRaw = this.get('checkpoint_meta');
    const cp = cpRaw ? (JSON.parse(cpRaw) as CheckpointMeta) : null;
    const compatibleCp = cp && cp.seq <= effectiveUpTo ? cp : null;
    return {
      tenant,
      epoch,
      schema,
      upTo: effectiveUpTo,
      segments: this.segments(effectiveUpTo),
      source: {
        sha: batch ? batch.source_sha : this.get('complete_source_sha'),
        at: batch ? batch.source_at : this.get('complete_source_at'),
      },
      coverage: batch?.coverage ? (JSON.parse(batch.coverage) as CoverageMap) : null,
      checkpoint: compatibleCp,
      previousSnapshot: this.get('snapshot'),
    };
  }

  saveCheckpointMeta(meta: CheckpointMeta): void {
    const prevRaw = this.get('checkpoint_meta');
    const prev = prevRaw ? (JSON.parse(prevRaw) as CheckpointMeta) : null;
    if (!prev || meta.seq >= prev.seq) {
      this.set('checkpoint_meta', canonicalJson(meta));
    }
  }

  /** Called by the Workflow once pointer readback verified the switch (or pointer was already ahead). */
  async markPublished(
    seq: number,
    snapshot: string,
    opts: { generation?: number; runId?: string; verifiedPointer?: boolean } = {},
  ): Promise<{ accepted: boolean; reason?: string }> {
    const activeRun = this.get('projecting_run_id') ?? this.get('projecting');
    if (opts.runId && opts.runId !== activeRun) {
      return { accepted: false, reason: `superseded workflow callback (${opts.runId} != ${activeRun})` };
    }
    const gen = opts.generation ?? Number(this.get('projecting_generation') ?? 0);
    const curPub = this.published;
    const curGen = this.generation;
    if (seq < curPub || (seq === curPub && gen > 0 && gen < curGen)) {
      return { accepted: false, reason: `stale publication (${seq}/g${gen} behind ${curPub}/g${curGen})` };
    }
    if (opts.verifiedPointer === false) {
      return { accepted: false, reason: 'pointer readback not verified' };
    }

    if (seq > curPub || (seq === curPub && (gen > curGen || snapshot !== this.get('snapshot')))) {
      this.set('published', seq);
      if (gen > 0) this.set('published_generation', Math.max(curGen, gen));
      this.set('snapshot', snapshot);
    }
    this.set('last_error', null);
    this.set('retry_count', 0);
    this.set('projecting', null);
    this.set('projecting_run_id', null);
    this.set('projecting_at', null);
    this.set('reproject_requested', null);

    if (this.complete > this.published) {
      await this.ctx.storage.setAlarm(Date.now() + 100);
    }
    return { accepted: true };
  }

  /** Called by the Workflow when it fails; schedules a retry alarm even with no new input. */
  async markFailed(error: string, opts: { runId?: string; generation?: number } = {}): Promise<{ accepted: boolean }> {
    const activeRun = this.get('projecting_run_id') ?? this.get('projecting');
    if (opts.runId && opts.runId !== activeRun) {
      return { accepted: false };
    }
    this.set('projecting', null);
    this.set('projecting_run_id', null);
    this.set('projecting_at', null);
    if (this.complete === this.published) this.set('reproject_requested', '1');
    this.set('last_error', error.slice(0, 1500));
    const retries = Number(this.get('retry_count') ?? 0) + 1;
    this.set('retry_count', retries);
    const backoff = Math.min(MAX_RETRY_MS, BASE_RETRY_MS * 2 ** Math.min(retries - 1, 6));
    await this.ctx.storage.setAlarm(Date.now() + backoff);
    return { accepted: true };
  }

  /** Re-run the projection at the current complete boundary (admin, or after a compiler release). */
  async reproject(): Promise<string | null> {
    if (this.complete <= 0) return null;
    this.set('reproject_requested', '1');
    this.set('retry_count', 0);
    await this.alarm();
    return this.get('projecting');
  }

  async alarm(): Promise<void> {
    const tenant = this.get('tenant');
    if (!tenant) return;
    const upTo = this.complete;
    if (upTo <= 0) return;

    const reprojectRequested = this.get('reproject_requested') === '1';
    if (!reprojectRequested && upTo <= this.published) return;

    const busy = this.get('projecting');
    const since = Number(this.get('projecting_at') ?? 0);
    if (busy && Date.now() - since < PROJECTION_STALE_MS) {
      await this.ctx.storage.setAlarm(Date.now() + 5_000);
      return;
    }

    const epoch = this.get('epoch');
    const schema = this.get('schema') ?? 'in-the-loop@1';
    const nextGen = Math.max(this.generation, Number(this.get('next_generation') ?? 0)) + 1;
    this.set('next_generation', nextGen);

    const epPart = epoch ? epoch.slice(0, 12) : 'v1';
    const id = `${tenant}-${epPart}-${upTo}-g${nextGen}-${Date.now().toString(36)}`;
    try {
      await this.env.PROJECTION.create({
        id,
        params: { tenant, epoch, upTo, generation: nextGen, runId: id, schema,
          activation: await activationGeneration(this.env, tenant) },
      });
      this.set('projecting', id);
      this.set('projecting_run_id', id);
      this.set('projecting_generation', nextGen);
      this.set('projecting_at', Date.now());
      this.set('reproject_requested', null);
    } catch (err) {
      await this.markFailed(String((err as Error)?.stack ?? err));
    }
  }
}
