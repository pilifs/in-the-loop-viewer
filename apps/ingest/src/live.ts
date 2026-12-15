/**
 * FactoryLive: one per (tenant, epoch) — or per tenant for legacy v1 fixtures.
 *
 *  - Scopes display rows by (epoch, streamId, displaySeq) while preserving separate case entry
 *    and session references, supporting simultaneous agents in the same phase, session reuse,
 *    and idle -> first run before a case document exists.
 *  - Tracks dropped display sequences / gaps.
 *  - Enforces pause at BOTH ingestion and read time, rejects delayed text from before the last
 *    resume cutoff, purges both sealed R2 blocks and short unsealed tails, and enforces
 *    configurable 24-hour live retention.
 *  - Zero cross-DO dependencies: never calls FactoryRecords.
 */
import { DurableObject } from 'cloudflare:workers';
import {
  FLUSH_IDLE_S,
  FLUSH_WATCHED_S,
  LOG_RANGE_EVENTS,
  MAX_SEGMENT_BYTES,
  RECEIPT_FORMAT,
  WATCH_WINDOW_MS,
  canonicalJson,
  isHex32,
  isHex64,
  isTombstone,
  isPooledState,
  parseNdjson,
  parseSegmentRelPath,
  redactValue,
  segmentName,
  sha256Hex,
  verifyManifestBytes,
  type AcceptedRange,
  type BatchManifest,
  type BatchReceipt,
  type Envelope,
  type IngestReply,
  type LiveLogRangeResult,
  type LiveSessionInfo,
  type LiveStateRecord,
  type LiveView,
  type LogEventRecord,
  type TraceLocation,
  type V2CommitReply,
  type V2LiveHighWater,
  type V2SegmentReply,
} from '@loop/contract';
import { readEpochRegistry, readWithdrawals, recordLivePausePolicy } from './epochs.ts';
import { destinationOf, liveStub, type Env } from './env.ts';
import { traceKey, evidenceKey } from './candidate.ts';
import { tenant as tenantEntryV1, tenantV2 } from './tenants.ts';

const SEAL_EVERY_MS = 5 * 60_000;
const DEFAULT_RETENTION_MS = 24 * 60 * 60_000;
const MAX_RANGE = 1000;
const MAX_DIAGNOSTICS = 50;

interface StageParams {
  guarded?: boolean;
  tenant: string;
  epoch: string;
  batchId: string;
  from: number;
  to: number;
  rawBytes: Uint8Array;
  declaredSchema?: string | null;
  expectedSha256?: string | null;
  expectedType?: string | null;
}

interface CommitParams {
  guarded?: boolean;
  tenant: string;
  epoch: string;
  batchId: string;
  manifestBytes: Uint8Array;
}

export class FactoryLive extends DurableObject<Env> {
  private sql: SqlStorage;

  // Across R2 awaits, a purge, upload, seal or retry must not overtake another
  // mutation on this epoch. Reads continue to see only the last committed state.
  private mutations = Promise.resolve();

  private serial<T>(run: () => Promise<T>): Promise<T> {
    const result = this.mutations.then(run);
    this.mutations = result.then(() => {}, () => {});
    return result;
  }

  private async scheduleMaintenance(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + SEAL_EVERY_MS);
    }
  }

  private async cleanup(): Promise<void> {
    const keys = this.sql.exec<{ key: string }>('SELECT key FROM live_cleanup LIMIT 1000').toArray();
    if (!keys.length) return;
    await this.env.RAW.delete(keys.map(row => row.key));
    for (const row of keys) this.sql.exec('DELETE FROM live_cleanup WHERE key = ?', row.key);
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS events_v2 (
      stream_id TEXT NOT NULL, session TEXT NOT NULL, seq INTEGER NOT NULL, at TEXT NOT NULL,
      kind TEXT NOT NULL, step TEXT, headless INTEGER NOT NULL, body TEXT NOT NULL,
      sealed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (stream_id, seq))`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS streams (
      stream_id TEXT PRIMARY KEY, session TEXT, entry TEXT, phase TEXT, client TEXT, model TEXT,
      effort TEXT, since TEXT, headless INTEGER NOT NULL DEFAULT 0, running INTEGER NOT NULL DEFAULT 0,
      ended_at TEXT, first_seq INTEGER, last_seq INTEGER, last_at TEXT, dropped INTEGER NOT NULL DEFAULT 0)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS sealed_v2 (
      stream_id TEXT NOT NULL, from_seq INTEGER NOT NULL, to_seq INTEGER NOT NULL,
      key TEXT NOT NULL, sealed_at TEXT NOT NULL, PRIMARY KEY (stream_id, from_seq))`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS staged_live (
      batch_id TEXT NOT NULL, from_seq INTEGER NOT NULL, to_seq INTEGER NOT NULL, elem_type TEXT NOT NULL,
      key TEXT NOT NULL, transport_sha256 TEXT NOT NULL, stored_sha256 TEXT NOT NULL,
      count INTEGER NOT NULL, bytes INTEGER NOT NULL, staged_at TEXT NOT NULL,
      PRIMARY KEY (batch_id, from_seq))`);
    this.sql.exec('CREATE TABLE IF NOT EXISTS verified_live (from_seq INTEGER PRIMARY KEY, body TEXT NOT NULL)');
    this.sql.exec('DELETE FROM verified_live'); // retry a crashed preflight from its staged objects
    this.sql.exec('CREATE TABLE IF NOT EXISTS live_cleanup (key TEXT PRIMARY KEY)');
    this.sql.exec(`CREATE TABLE IF NOT EXISTS live_batches (
      batch_id TEXT PRIMARY KEY, from_seq INTEGER NOT NULL, to_seq INTEGER NOT NULL,
      receipt_json TEXT NOT NULL, committed_at TEXT NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS diagnostics (
      id TEXT PRIMARY KEY, key TEXT NOT NULL, created_at TEXT NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
  }

  private get(k: string): string | null {
    const row = this.sql.exec<{ v: string }>('SELECT v FROM meta WHERE k = ?', k).toArray()[0];
    return row ? row.v : null;
  }

  private set(k: string, v: string | number | null): void {
    if (v === null) this.sql.exec('DELETE FROM meta WHERE k = ?', k);
    else this.sql.exec('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, String(v));
  }

  private retentionMs(): number {
    const raw = Number(this.env.LIVE_RETENTION_MS);
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_RETENTION_MS;
  }

  received(): number {
    return Number(this.get('received') ?? 0);
  }

  complete(): number {
    const c = this.get('complete');
    return c !== null ? Number(c) : 0;
  }

  private watched(now = Date.now()): boolean {
    return now - Number(this.get('last_viewer') ?? 0) < WATCH_WINDOW_MS;
  }

  private async recordDiagnostic(tenant: string, epoch: string | null, payload: Record<string, unknown>): Promise<string> {
    const now = new Date().toISOString();
    const id = `${now.replace(/[:.]/g, '')}-${(await sha256Hex(canonicalJson({ now, ...payload }))).slice(0, 12)}`;
    const scope = epoch ? `${tenant}/epochs/${epoch}` : tenant;
    const key = `diagnostics/${scope}/live/${id}.json`;
    await this.env.RAW.put(key, `${canonicalJson({ id, at: now, lane: 'live', ...payload })}\n`, {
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

  private async effectivePauseState(tenant: string): Promise<{ paused: boolean; resumeCutoff: string | null }> {
    let paused = this.get('logs_paused') === '1';
    let resumeCutoff = this.get('resume_cutoff');
    try {
      const w = await readWithdrawals(this.env, tenant);
      if (w.liveLogsPaused) paused = true;
      if (w.liveResumeCutoff && (!resumeCutoff || w.liveResumeCutoff > resumeCutoff)) {
        resumeCutoff = w.liveResumeCutoff;
      }
    } catch {
      // Policy unavailable. Fail closed across epoch rollback.
      paused = true;
    }
    return { paused, resumeCutoff };
  }

  // ---- V2 lane-isolated API -------------------------------------------------------------------------

  highWaterV2(tenant: string, epoch: string, lookupBatchId?: string | null): V2LiveHighWater {
    const staged = this.sql
      .exec<{ from_seq: number; to_seq: number; batch_id: string; transport_sha256: string }>(
        'SELECT from_seq, to_seq, batch_id, transport_sha256 FROM staged_live ORDER BY from_seq ASC',
      )
      .toArray();
    const acceptedRanges: AcceptedRange[] = staged.map((r) => ({
      from: r.from_seq,
      to: r.to_seq,
      batchId: r.batch_id,
      transportSha256: r.transport_sha256,
    }));

    let receipt: BatchReceipt | null | undefined;
    if (lookupBatchId) {
      const row = this.sql.exec<{ receipt_json: string }>('SELECT receipt_json FROM live_batches WHERE batch_id = ?', lookupBatchId).toArray()[0];
      receipt = row ? (JSON.parse(row.receipt_json) as BatchReceipt) : null;
    }

    return {
      v: 2,
      tenant,
      destination: destinationOf(this.env),
      epoch,
      lane: 'live',
      schema: this.get('schema') ?? 'in-the-loop@2',
      received: this.received(),
      complete: this.complete(),
      liveSeq: Number(this.get('live_seq') ?? 0),
      lastBatchId: this.get('last_batch_id'),
      acceptedRanges,
      flushEvery: this.watched() ? FLUSH_WATCHED_S : FLUSH_IDLE_S,
      ...(lookupBatchId ? { receipt } : {}),
    };
  }

  async stageSegmentV2(params: StageParams): Promise<{ status: number; reply: V2SegmentReply }> {
    return this.serial(() => this.stageLive(params));
  }

  private async stageLive(params: StageParams): Promise<{ status: number; reply: V2SegmentReply }> {
    const { tenant, epoch, batchId, from, to, rawBytes, declaredSchema, expectedSha256, expectedType } = params;
    const hw = () => this.highWaterV2(tenant, epoch);

    if (!isHex32(epoch) || !isHex64(batchId)) {
      return { status: 400, reply: { ok: false, problems: ['invalid epoch or batchId'], highWater: hw() } };
    }
    const existingEpoch = this.get('epoch');
    if ((existingEpoch && existingEpoch !== epoch) || (this.get('tenant') && this.get('tenant') !== tenant)) {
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
    if (this.sql.exec('SELECT 1 FROM live_batches WHERE batch_id = ?', batchId).toArray().length) {
      return { status: 200, reply: { ok: true, duplicate: true, transportSha256: transportSha, highWater: hw() } };
    }

    // Check staged duplicate or conflict for same range.
    const overlap = this.sql
      .exec<{ batch_id: string; from_seq: number; to_seq: number; transport_sha256: string; stored_sha256: string }>(
        'SELECT batch_id, from_seq, to_seq, transport_sha256, stored_sha256 FROM staged_live WHERE from_seq <= ? AND to_seq >= ?',
        to, from,
      )
      .toArray();
    for (const s of overlap) {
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
          problems: [`live range ${from}-${to} conflicts with staged segment ${s.from_seq}-${s.to_seq} (batch ${s.batch_id})`],
          highWater: hw(),
        },
      };
    }

    const prepared = await t.validator.prepareForStorage(rawBytes, {
      expectedLane: 'live',
      expectedFrom: from,
      expectedTo: to,
      expectedType: expectedType ?? undefined,
      expectedSha256: expectedSha256 ?? undefined,
      stripDevOnly: this.env.DEV_FIELDS === 'strip',
    });

    if (params.guarded && prepared.ok && !(parseNdjson(prepared.storedNdjson) as Envelope[]).every(isPooledState)) {
      return { status: 422, reply: { ok: false, problems: ['protected live stream requires pooled activity'], highWater: hw() } };
    }
    if (!prepared.ok) {
      const diagnosticId = await this.recordDiagnostic(tenant, epoch, {
        stage: 'segment',
        batchId,
        from,
        to,
        bytes: rawBytes.length,
        transportSha256: prepared.transportSha256,
        secretKinds: prepared.report.secretKinds,
        problems: prepared.problems,
      });
      return { status: 422, reply: { ok: false, diagnosticId, problems: prepared.problems, highWater: hw() } };
    }

    const key = `raw/${tenant}/epochs/${epoch}/staged/live/${batchId}/${segmentName(from, to)}`;
    // Do not retain paused, expired or pre-cutoff text, even in staging.
    let body = prepared.storedNdjson;
    if (prepared.report.type === 'log-event') {
      const policy = await this.effectivePauseState(tenant);
      const cutoff = Math.max(Date.now() - this.retentionMs(), Date.parse(policy.resumeCutoff ?? '') || 0);
      const rows = body.split('\n').filter(Boolean);
      const kept = policy.paused ? [] : rows.filter(line => Date.parse(JSON.parse(line).data.at) >= cutoff);
      if (kept.length !== rows.length) body = kept.length ? kept.join('\n') + '\n' : '';
    }
    const storedSha = await sha256Hex(body);
    await this.scheduleMaintenance();
    // Journal cleanup before PUT so a crash between R2 and SQLite leaves no permanent orphan.
    this.sql.exec('INSERT OR IGNORE INTO live_cleanup(key) VALUES (?)', key);
    await this.env.RAW.put(key, body, {
      httpMetadata: { contentType: 'application/x-ndjson' },
      sha256: storedSha,
    });
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM live_cleanup WHERE key = ?', key);
      this.sql.exec(
        `INSERT INTO staged_live
         (batch_id, from_seq, to_seq, elem_type, key, transport_sha256, stored_sha256, count, bytes, staged_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        batchId,
        from,
        to,
        prepared.report.type!,
        key,
        prepared.transportSha256,
        storedSha,
        prepared.report.events,
        rawBytes.length,
        new Date().toISOString(),
      );
      if (to > this.received()) this.set('received', to);
    });
    return {
      status: 200,
      reply: { ok: true, transportSha256: prepared.transportSha256, storedSha256: storedSha, highWater: hw() },
    };
  }

  async commitBatchV2(params: CommitParams): Promise<{ status: number; reply: V2CommitReply }> {
    return this.serial(() => this.commitLive(params));
  }

  private async commitLive(params: CommitParams): Promise<{ status: number; reply: V2CommitReply }> {
    const { tenant, epoch, batchId, manifestBytes } = params;
    const hw = () => this.highWaterV2(tenant, epoch);

    if (this.get('epoch') !== epoch || this.get('tenant') !== tenant) {
      return { status: 409, reply: { ok: false, conflict: true, problems: ['live identity mismatch'], highWater: hw() } };
    }
    const existing = this.sql
      .exec<{ receipt_json: string }>('SELECT receipt_json FROM live_batches WHERE batch_id = ?', batchId)
      .toArray()[0];
    if (existing) {
      const actualSha = await sha256Hex(manifestBytes);
      if (actualSha !== batchId) {
        return {
          status: 409,
          reply: { ok: false, conflict: true, problems: [`manifest sha256 ${actualSha} != committed batchId ${batchId}`], highWater: hw() },
        };
      }
      return {
        status: 200,
        reply: { ok: true, duplicate: true, receipt: JSON.parse(existing.receipt_json) as BatchReceipt, highWater: hw() },
      };
    }

    const t = tenantV2(tenant);
    if (!t) return { status: 404, reply: { ok: false, problems: ['unknown tenant'], highWater: hw() } };

    const verified = await verifyManifestBytes(manifestBytes, batchId, {
      expectedStream: tenant,
      expectedSchema: t.schema,
      expectedEpoch: epoch,
      expectedLane: 'live',
    });
    if (!verified.ok) {
      const diagnosticId = await this.recordDiagnostic(tenant, epoch, { stage: 'commit', batchId, problems: verified.problems });
      return { status: 422, reply: { ok: false, diagnosticId, problems: verified.problems, highWater: hw() } };
    }
    const manifest: BatchManifest = verified.manifest;
    if (params.guarded && (manifest.source.sha !== null || !/:00\.000Z$/.test(manifest.source.at))) {
      return { status: 422, reply: { ok: false, problems: ['protected live source must be neutral'], highWater: hw() } };
    }
    this.set('tenant', tenant);
    this.set('epoch', epoch);
    this.set('schema', manifest.schema);

    // Check conflicting committed live range (same/overlapping range with different batchId).
    const committedOverlap = this.sql
      .exec<{ batch_id: string; from_seq: number; to_seq: number }>(
        'SELECT batch_id, from_seq, to_seq FROM live_batches WHERE from_seq <= ? AND to_seq >= ?',
        manifest.to, manifest.from,
      )
      .toArray()[0];
    if (committedOverlap) {
      return {
        status: 409,
        reply: {
          ok: false,
          conflict: true,
          problems: [`live batch range ${manifest.from}-${manifest.to} conflicts with committed batch ${committedOverlap.batch_id}`],
          highWater: hw(),
        },
      };
    }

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
      }>('SELECT from_seq, to_seq, elem_type, key, transport_sha256, stored_sha256, count, bytes FROM staged_live WHERE batch_id = ? ORDER BY from_seq ASC', batchId)
      .toArray();
    const stagedByFrom = new Map(stagedRows.map((r) => [r.from_seq, r]));
    if (stagedRows.length !== manifest.segments.length) {
      return {
        status: 409,
        reply: { ok: false, problems: [`incomplete live batch staging: ${stagedRows.length}/${manifest.segments.length} segments`], highWater: hw() },
      };
    }
    for (const seg of manifest.segments) {
      const parsedPath = parseSegmentRelPath(seg.path);
      const st = stagedByFrom.get(seg.from);
      if (!parsedPath.ok || !st || st.to_seq !== seg.to || st.elem_type !== parsedPath.value.type || st.count !== seg.count || st.bytes !== seg.bytes || st.transport_sha256 !== seg.sha256) {
        return {
          status: 409,
          reply: { ok: false, conflict: true, problems: [`staged live segment ${seg.from}-${seg.to} disagrees with manifest`], highWater: hw() },
        };
      }
    }

    // Preflight one bounded object at a time. The scratch table is invisible to readers.
    // A missing or damaged object loses its staging acknowledgement. The
    // collector can then re-send that segment from its retained transport bytes.
    await this.scheduleMaintenance();
    const acceptedAt = new Date().toISOString();
    const receipt: BatchReceipt = {
      format: RECEIPT_FORMAT, stream: tenant, epoch, destination: destinationOf(this.env),
      lane: 'live', batchId, through: manifest.to, status: 'accepted', acceptedAt,
    };
    try {
      for (const st of stagedRows) {
        const obj = await this.env.RAW.get(st.key);
        const bytes = obj && obj.size <= MAX_SEGMENT_BYTES ? new Uint8Array(await obj.arrayBuffer()) : null;
        if (!bytes || await sha256Hex(bytes) !== st.stored_sha256) {
          this.ctx.storage.transactionSync(() => {
            this.sql.exec('INSERT OR IGNORE INTO live_cleanup(key) VALUES (?)', st.key);
            this.sql.exec('DELETE FROM staged_live WHERE batch_id = ? AND from_seq = ?', batchId, st.from_seq);
          });
          return { status: 409, reply: { ok: false, problems: ['missing or damaged staged live object'], highWater: hw() } };
        }
        const body = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        for (const row of parseNdjson(body) as Envelope[]) {
          if (row.source.sha !== manifest.source.sha || (params.guarded && !isPooledState(row))) {
            return { status: 409, reply: { ok: false, problems: ['live segment source mismatch'], highWater: hw() } };
          }
        }
        this.sql.exec('INSERT INTO verified_live VALUES (?, ?)', st.from_seq, body);
      }
      const { paused, resumeCutoff } = await this.effectivePauseState(tenant);
      const cutoffMs = resumeCutoff ? Date.parse(resumeCutoff) : null;
      const minRetainedMs = Date.now() - this.retentionMs();
      this.ctx.storage.transactionSync(() => {
        for (const st of stagedRows) {
          const { body } = this.sql.exec<{ body: string }>('SELECT body FROM verified_live WHERE from_seq = ?', st.from_seq).one();
          for (const raw of parseNdjson(body) as Envelope[]) {
            const { value: data } = redactValue(raw.data);
            const out = t.adapter.toLive(raw.type, data as never);
            if (out?.state) this.applyState(out.state);
            if (out?.event) this.applyEvent(out.event, { paused, cutoffMs, minRetainedMs });
          }
          this.sql.exec('INSERT OR IGNORE INTO live_cleanup(key) VALUES (?)', st.key);
        }
        this.sql.exec('DELETE FROM staged_live WHERE batch_id = ?', batchId);
        this.sql.exec(
          'INSERT INTO live_batches (batch_id, from_seq, to_seq, receipt_json, committed_at) VALUES (?, ?, ?, ?, ?)',
          batchId, manifest.from, manifest.to, canonicalJson(receipt), acceptedAt,
        );
        if (manifest.to > this.complete()) {
          this.set('complete', manifest.to);
          this.set('last_batch_id', batchId);
        }
        this.set('live_seq', Number(this.get('live_seq') ?? 0) + 1);
      });
    } finally {
      this.sql.exec('DELETE FROM verified_live');
    }
    // Receipt and cleanup intent survive a failed delete or a lost response.
    await this.cleanup().catch(() => {});
    return { status: 200, reply: { ok: true, receipt, highWater: hw() } };
  }

  // ---- Legacy v1 accept -----------------------------------------------------------------------------

  async accept(tenant: string, body: string): Promise<{ status: number; reply: Omit<IngestReply, 'highWater'>; liveHighWater: { received: number } }> {
    return this.serial(() => this.acceptLegacy(tenant, body));
  }

  private async acceptLegacy(tenant: string, body: string): Promise<{ status: number; reply: Omit<IngestReply, 'highWater'>; liveHighWater: { received: number } }> {
    this.set('tenant', tenant);
    const t = tenantEntryV1(tenant);
    const lhw = () => ({ received: this.received() });
    if (!t) return { status: 404, reply: { ok: false, problems: ['unknown tenant'] }, liveHighWater: lhw() };
    const report = t.validator.checkSegment(body);
    const flushEvery = this.watched() ? FLUSH_WATCHED_S : FLUSH_IDLE_S;
    if (!report.ok || report.lane !== 'live') {
      return {
        status: 422,
        reply: { ok: false, problems: report.ok ? [`this endpoint takes the live lane, not ${report.lane}`] : report.problems, flushEvery },
        liveHighWater: lhw(),
      };
    }
    const received = this.received();
    if (report.lastSeq! <= received) return { status: 200, reply: { ok: true, duplicate: true, flushEvery }, liveHighWater: lhw() };

    const { paused, resumeCutoff } = await this.effectivePauseState(tenant);
    const cutoffMs = resumeCutoff ? Date.parse(resumeCutoff) : null;
    const minRetainedMs = Date.now() - this.retentionMs();
    let redactions = 0;
    for (const raw of parseNdjson(body) as Envelope[]) {
      if (raw.seq <= received || isTombstone(raw)) continue;
      const { value: data, redactions: n } = redactValue(raw.data);
      redactions += n;
      const out = t.adapter.toLive(raw.type, data as never);
      if (!out) continue;
      if (out.state) this.applyState(out.state);
      if (out.event) this.applyEvent(out.event, { paused, cutoffMs, minRetainedMs });
    }
    this.set('received', report.lastSeq!);
    this.set('complete', report.lastSeq!);
    this.set('live_seq', Number(this.get('live_seq') ?? 0) + 1);
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + SEAL_EVERY_MS);
    return {
      status: 200,
      reply: { ok: true, flushEvery, ...(redactions ? { problems: [`${redactions} possible secrets redacted`] } : {}) },
      liveHighWater: lhw(),
    };
  }

  // ---- State & event application (streamId-scoped) --------------------------------------------------

  private applyState(s: LiveStateRecord) {
    const prev = this.get('as_of');
    if (prev && Date.parse(prev) > Date.parse(s.asOf)) return; // never backwards
    this.set('state', JSON.stringify(s));
    this.set('as_of', s.asOf);

    // Sync streams roster: mark current running streams and end ones no longer active!
    const activeIds = new Set<string>();
    for (const a of s.agents) {
      const sid = a.streamId || a.session || `run:${a.run}:${a.step}`;
      activeIds.add(sid);
      const cur = this.sql.exec<{ stream_id: string }>('SELECT stream_id FROM streams WHERE stream_id = ?', sid).toArray()[0];
      if (!cur) {
        this.sql.exec(
          `INSERT INTO streams (stream_id, session, entry, phase, client, model, effort, since, headless, running, ended_at, last_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?)`,
          sid, a.session, a.run, a.step, a.client, a.model, a.effort, a.since, a.headless ? 1 : 0, s.asOf,
        );
      } else {
        this.sql.exec(
          `UPDATE streams SET session = COALESCE(?, session), entry = ?, phase = ?, client = COALESCE(?, client),
           model = COALESCE(?, model), effort = COALESCE(?, effort), since = COALESCE(?, since),
           headless = ?, running = 1, ended_at = NULL, last_at = COALESCE(last_at, ?) WHERE stream_id = ?`,
          a.session, a.run, a.step, a.client, a.model, a.effort, a.since, a.headless ? 1 : 0, s.asOf, sid,
        );
      }
    }
    const prevRunning = this.sql.exec<{ stream_id: string }>('SELECT stream_id FROM streams WHERE running = 1').toArray();
    for (const r of prevRunning) {
      if (!activeIds.has(r.stream_id)) {
        this.sql.exec('UPDATE streams SET running = 0, ended_at = COALESCE(ended_at, ?) WHERE stream_id = ?', s.asOf, r.stream_id);
      }
    }
  }

  private applyEvent(e: LogEventRecord, opts: { paused: boolean; cutoffMs: number | null; minRetainedMs: number }) {
    const streamId = e.streamId || e.session;
    const evMs = Date.parse(e.at);

    // The active roster comes from state records. Rejected rows must never
    // advance display cursors or revive streams from before a purge.
    if (opts.paused || !Number.isFinite(evMs) || evMs < opts.minRetainedMs ||
        (opts.cutoffMs !== null && evMs < opts.cutoffMs)) return;
    const existing = this.sql
      .exec<{ first_seq: number | null; last_seq: number | null; dropped: number }>(
        'SELECT first_seq, last_seq, dropped FROM streams WHERE stream_id = ?',
        streamId,
      )
      .toArray()[0];

    if (!existing) {
      const initialDrop = e.seq > 1 ? e.seq - 1 : 0;
      this.sql.exec(
        `INSERT INTO streams (stream_id, session, phase, headless, running, first_seq, last_seq, last_at, dropped)
         VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)`,
        streamId,
        e.session,
        e.step,
        e.headless ? 1 : 0,
        e.seq,
        e.seq,
        e.at,
        initialDrop,
      );
    } else {
      let extraDrop = 0;
      if (existing.last_seq !== null && e.seq > existing.last_seq + 1) {
        extraDrop = e.seq - existing.last_seq - 1;
      } else if (existing.last_seq === null && e.seq > 1) {
        extraDrop = e.seq - 1;
      }
      const nextFirst = existing.first_seq === null ? e.seq : Math.min(existing.first_seq, e.seq);
      const nextLast = existing.last_seq === null ? e.seq : Math.max(existing.last_seq, e.seq);
      this.sql.exec(
        `UPDATE streams SET session = COALESCE(?, session), phase = COALESCE(?, phase),
         headless = ?, first_seq = ?, last_seq = ?, last_at = MAX(COALESCE(last_at, ''), ?),
         dropped = dropped + ? WHERE stream_id = ?`,
        e.session, e.step, e.headless ? 1 : 0, nextFirst, nextLast, e.at, extraDrop, streamId,
      );
    }

    this.sql.exec(
      `INSERT INTO events_v2 (stream_id, session, seq, at, kind, step, headless, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(stream_id, seq) DO UPDATE SET
         session = excluded.session, at = excluded.at, kind = excluded.kind,
         step = excluded.step, headless = excluded.headless, body = excluded.body`,
      streamId,
      e.session,
      e.seq,
      new Date(evMs).toISOString(),
      e.kind,
      e.step,
      e.headless ? 1 : 0,
      JSON.stringify(e),
    );
  }

  // ---- Read RPCs (for apps/site) --------------------------------------------------------------------

  async view(opts: { viewer?: boolean } = {}): Promise<LiveView> {
    const now = Date.now();
    if (opts.viewer && now - Number(this.get('last_viewer') ?? 0) > 5_000) this.set('last_viewer', now);
    const tenant = this.get('tenant') ?? '';
    const { paused, resumeCutoff } = tenant ? await this.effectivePauseState(tenant) : { paused: this.get('logs_paused') === '1', resumeCutoff: this.get('resume_cutoff') };

    const since = new Date(now - this.retentionMs()).toISOString();
    const sessions: Record<string, LiveSessionInfo> = {};
    const rows = this.sql
      .exec<{
        stream_id: string;
        session: string | null;
        entry: string | null;
        phase: string | null;
        client: string | null;
        model: string | null;
        effort: string | null;
        since: string | null;
        headless: number;
        running: number;
        ended_at: string | null;
        first_seq: number | null;
        last_seq: number | null;
        last_at: string | null;
        dropped: number;
      }>(
        `SELECT * FROM streams
         WHERE running = 1 OR COALESCE(last_at, ended_at, since, '') >= ?
         ORDER BY running DESC, COALESCE(last_at, ended_at, since, '') DESC LIMIT 60`,
        since,
      )
      .toArray();

    const epoch = this.get('epoch');
    const floor = resumeCutoff && resumeCutoff > since ? resumeCutoff : since;
    for (const r of rows) {
      const retained = paused ? null : this.bounds(r.stream_id, floor);
      const firstSeq = retained?.first ?? 0;
      const lastSeq = retained?.last ?? 0;
      sessions[r.stream_id] = {
        streamId: epoch ? r.stream_id : undefined,
        session: r.session,
        entry: r.entry,
        firstSeq,
        lastSeq,
        lastAt: r.last_at,
        step: r.phase,
        headless: !!r.headless,
        running: !!r.running,
        endedAt: r.ended_at,
        dropped: r.dropped,
        client: r.client,
        model: r.model,
        effort: r.effort,
        since: r.since,
      };
    }

    const state = this.get('state');
    return {
      v: 1,
      tenant,
      epoch: this.get('epoch'),
      asOf: this.get('as_of'),
      liveSeq: Number(this.get('live_seq') ?? 0),
      state: state ? (JSON.parse(state) as LiveStateRecord) : null,
      sessions,
      logsPaused: paused,
      resumeCutoff,
      watched: this.watched(now),
    };
  }

  // Seek from each end of the primary key. A combined MIN/MAX scans the entire
  // stream on every roster poll. SQLite indexes both sealed and unsealed events.
  private bounds(streamId: string, floor: string) {
    return this.sql.exec<{ first: number | null; last: number | null }>(
      `SELECT (SELECT seq FROM events_v2 WHERE stream_id = ? AND at >= ? ORDER BY seq LIMIT 1) AS first,
              (SELECT seq FROM events_v2 WHERE stream_id = ? AND at >= ? ORDER BY seq DESC LIMIT 1) AS last`,
      streamId, floor, streamId, floor,
    ).one();
  }

  private resolveStreamId(streamOrSession: string): string {
    const direct = this.sql.exec<{ stream_id: string }>('SELECT stream_id FROM streams WHERE stream_id = ?', streamOrSession).toArray()[0];
    if (direct || this.get('epoch')) return streamOrSession;
    // Legacy v1 sessions have no stream identity.
    const bySess = this.sql
      .exec<{ stream_id: string }>(
        'SELECT stream_id FROM streams WHERE session = ? ORDER BY running DESC, COALESCE(last_at, ended_at, since, NULL) DESC LIMIT 1',
        streamOrSession,
      )
      .toArray()[0];
    return bySess ? bySess.stream_id : streamOrSession;
  }

  /** Rich range read enforcing pause, resume cutoff, and retention, returning exact bounds. */
  async logRange(streamOrSession: string, from: number, to: number): Promise<LiveLogRangeResult> {
    const tenant = this.get('tenant') ?? '';
    const { paused, resumeCutoff } = tenant ? await this.effectivePauseState(tenant) : { paused: this.get('logs_paused') === '1', resumeCutoff: this.get('resume_cutoff') };
    if (paused) {
      return { events: [], firstSeq: null, lastSeq: null, paused: true, resumeCutoff, dropped: 0 };
    }
    const streamId = this.resolveStreamId(streamOrSession);
    const hi = Math.min(to, from + MAX_RANGE - 1);
    const minRetainedIso = new Date(Date.now() - this.retentionMs()).toISOString();
    const minCutoffIso = resumeCutoff && resumeCutoff > minRetainedIso ? resumeCutoff : minRetainedIso;

    const rows = this.sql
      .exec<{ seq: number; body: string; at: string }>(
        'SELECT seq, body, at FROM events_v2 WHERE stream_id = ? AND seq BETWEEN ? AND ? AND at >= ? ORDER BY seq ASC',
        streamId, from, hi, minCutoffIso,
      )
      .toArray();
    const have = new Set(rows.map((r) => r.seq));
    const out = rows.map((r) => JSON.parse(r.body) as LogEventRecord);

    if (have.size < hi - from + 1) {
      const blocks = this.sql
        .exec<{ from_seq: number; to_seq: number; key: string }>(
          'SELECT from_seq, to_seq, key FROM sealed_v2 WHERE stream_id = ? AND to_seq >= ? AND from_seq <= ? ORDER BY from_seq ASC',
          streamId, from, hi,
        )
        .toArray();
      for (const b of blocks) {
        const obj = await this.env.RAW.get(b.key);
        if (!obj) continue;
        for (const e of parseNdjson(await obj.text()) as LogEventRecord[]) {
          if (e.seq >= from && e.seq <= hi && Date.parse(e.at) >= Date.parse(minCutoffIso) && !have.has(e.seq)) {
            have.add(e.seq);
            out.push(e);
          }
        }
      }
      out.sort((a, b) => a.seq - b.seq);
    }

    // Reading a sealed object can race a pause. Do not serve a response
    // assembled under a superseded policy.
    if (tenant) {
      const policy = await this.effectivePauseState(tenant);
      if (policy.paused || policy.resumeCutoff !== resumeCutoff) {
        return { events: [], firstSeq: null, lastSeq: null, paused: true, resumeCutoff: policy.resumeCutoff, dropped: 0 };
      }
    }
    const streamMeta = this.sql.exec<{ dropped: number }>('SELECT dropped FROM streams WHERE stream_id = ?', streamId).toArray()[0];
    const bounds = this.bounds(streamId, minCutoffIso);
    const next = !out.length ? this.sql.exec<{ seq: number | null }>(
      'SELECT MIN(seq) AS seq FROM events_v2 WHERE stream_id = ? AND seq > ? AND at >= ?', streamId, hi, minCutoffIso,
    ).one().seq : null;
    const previous = !out.length ? this.sql.exec<{ seq: number | null }>(
      'SELECT MAX(seq) AS seq FROM events_v2 WHERE stream_id = ? AND seq < ? AND at >= ?', streamId, from, minCutoffIso,
    ).one().seq : null;
    return {
      events: out,
      firstSeq: bounds.first,
      lastSeq: bounds.last,
      nextSeq: next,
      previousSeq: previous,
      paused: false,
      resumeCutoff,
      dropped: streamMeta?.dropped ?? 0,
    };
  }

  /** Backward-compatible log() wrapper. */
  async log(streamOrSession: string, from: number, to: number): Promise<LogEventRecord[]> {
    const r = await this.logRange(streamOrSession, from, to);
    return r.events;
  }

  /** Where inputs and replies are, up to a seq (enforcing pause & resume cutoff). */
  async logIndex(streamOrSession: string, to: number): Promise<{ io: number[]; first: number | null; paused: boolean; resumeCutoff: string | null }> {
    const tenant = this.get('tenant') ?? '';
    const { paused, resumeCutoff } = tenant ? await this.effectivePauseState(tenant) : { paused: this.get('logs_paused') === '1', resumeCutoff: this.get('resume_cutoff') };
    if (paused) return { io: [], first: null, paused: true, resumeCutoff };
    const streamId = this.resolveStreamId(streamOrSession);
    const minRetainedIso = new Date(Date.now() - this.retentionMs()).toISOString();
    const minCutoffIso = resumeCutoff && resumeCutoff > minRetainedIso ? resumeCutoff : minRetainedIso;

    const io = this.sql
      .exec<{ seq: number }>(
        `SELECT seq FROM events_v2 WHERE stream_id = ? AND seq <= ? AND at >= ? AND kind IN ('input', 'reply') ORDER BY seq ASC`,
        streamId, to, minCutoffIso,
      )
      .toArray()
      .map((r) => r.seq);
    const first =
      this.sql
        .exec<{ f: number | null }>('SELECT MIN(seq) AS f FROM events_v2 WHERE stream_id = ? AND at >= ?', streamId, minCutoffIso)
        .toArray()[0]?.f ?? null;
    return { io, first, paused: false, resumeCutoff };
  }

  /**
   * Resolve a session's public trace URL on demand, honoring tenant-wide withdrawals across all
   * epochs and historical snapshots. Never cached or embedded in immutable public documents.
   */
  async resolveTrace(tenant: string, epoch: string | null, session: string): Promise<TraceLocation> {
    const unavailable: TraceLocation = { archiveState: 'unknown', publicUrl: null };
    const selection = await this.env.STATIC.get('data/' + tenant + '/latest.json');
    if (!selection) return unavailable;
    const ptr = await selection.json<{ epoch?: string; snapshot: string; tenant: string; at: string; seq: number }>();
    if (ptr.tenant !== tenant || (ptr.epoch ?? null) !== epoch) return unavailable;
    const [obj, proofObj] = await Promise.all([
      this.env.RAW.get(traceKey(tenant, ptr.snapshot)), this.env.RAW.get(evidenceKey(tenant, ptr.snapshot)),
    ]);
    // Check current restrictions on every request, even when an older epoch is reselected.
    const policy = await readWithdrawals(this.env, tenant);
    if (Object.hasOwn(policy.sessions, session)) {
      return { archiveState: 'withheld', publicUrl: null };
    }
    if (!obj) return unavailable;
    try {
      const raw = await obj.text();
      const proof = await proofObj?.json<{ tenant: string; epoch: string; snapshot: string; tracesSha256: string }>();
      if (!proof || proof.tenant !== tenant || proof.epoch !== epoch || proof.snapshot !== ptr.snapshot ||
        proof.tracesSha256 !== await sha256Hex(raw)) return unavailable;
      const map = JSON.parse(raw) as Record<string, TraceLocation>;
      const entry = map[session];
      if (!Object.hasOwn(map, session) || !entry) return unavailable;
      if (entry.archiveState !== 'available' || !entry.publicUrl) return { archiveState: entry.archiveState, publicUrl: null };
      const floor = policy.restrictions[session];
      if (floor && (floor.epoch === epoch ? ptr.seq <= floor.through : ptr.at <= floor.at)) return unavailable;
      const url = new URL(entry.publicUrl);
      if (url.protocol !== 'https:' || url.password || url.username) return unavailable;
      if ((await this.env.STATIC.head('data/' + tenant + '/latest.json'))?.etag !== selection.etag) return unavailable;
      return { archiveState: 'available', publicUrl: entry.publicUrl };
    } catch {
      return unavailable;
    }
  }

  /** One controller per tenant. Fence every epoch before touching any local state.
   * A failed purge remains paused until a successful explicit retry. */
  async controlLogs(tenant: string, target: string | null, paused: boolean, purge: boolean) {
    return this.serial(async () => {
      if (purge && !paused) throw new Error('purge requires pause, resume separately after success');
      if (!paused && this.get('purge_pending')) throw new Error('retry unfinished purge before resuming');
      const registry = await readEpochRegistry(this.env, tenant);
      const epochs = new Set(registry.allowed);
      if (target) epochs.add(target);
      if (registry.active) epochs.add(registry.active);
      if (purge) this.set('purge_pending', '1');
      if (paused) await recordLivePausePolicy(this.env, tenant, true, null);
      const cutoff = paused ? null : new Date().toISOString();
      const totals = await this.pauseLocal(tenant, null, paused, purge, cutoff);
      for (const epoch of epochs) {
        const result = await liveStub(this.env, tenant, epoch).setLogsPaused(tenant, epoch, paused, purge, cutoff);
        totals.purged += result.purged;
        totals.purgedSealed += result.purgedSealed;
        totals.purgedStaged += result.purgedStaged;
      }
      if (purge) this.set('purge_pending', null);
      if (!paused) await recordLivePausePolicy(this.env, tenant, false, cutoff);
      return totals;
    });
  }

  async setLogsPaused(tenant: string, epoch: string, paused: boolean, purge: boolean, cutoff: string | null) {
    return this.serial(() => this.pauseLocal(tenant, epoch, paused, purge, cutoff));
  }

  private async pauseLocal(tenant: string, epoch: string | null, paused: boolean, purge: boolean, cutoff: string | null) {
    this.set('logs_paused', paused ? '1' : '0');
    if (cutoff && cutoff > (this.get('resume_cutoff') ?? '')) this.set('resume_cutoff', cutoff);
    let purged = 0;
    let purgedSealed = 0;
    let purgedStaged = 0;
    if (purge) {
      purged = this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM events_v2').one().n;
      // Remove the indexes first. On retry the prefix sweep includes any abandoned
      // uploads and any objects left behind by a crash or a failed delete.
      this.ctx.storage.transactionSync(() => {
        this.sql.exec('DELETE FROM events_v2');
        this.sql.exec('DELETE FROM sealed_v2');
        this.sql.exec('DELETE FROM staged_live');
        this.sql.exec('DELETE FROM verified_live');
        this.sql.exec('UPDATE streams SET first_seq = NULL, last_seq = NULL, dropped = 0');
      });
      const scope = epoch ? tenant + '/epochs/' + epoch : tenant;
      for (const prefix of ['live/' + scope + '/log/', 'raw/' + scope + '/staged/live/']) {
        for (;;) {
          const page = await this.env.RAW.list({ prefix, limit: 1000 });
          if (!page.objects.length) break;
          await this.env.RAW.delete(page.objects.map(o => o.key));
          if (prefix.startsWith('raw/')) purgedStaged += page.objects.length;
          else purgedSealed += page.objects.length;
        }
      }
      this.sql.exec('DELETE FROM live_cleanup');
    }
    this.set('live_seq', Number(this.get('live_seq') ?? 0) + 1);
    return { paused, purged, purgedSealed, purgedStaged, resumeCutoff: this.get('resume_cutoff') };
  }

  /** Enforce configurable live retention (default 24h) across both SQLite rows, sealed R2 blocks, and ended streams. */
  async pruneRetention(nowMs = Date.now()): Promise<{ deletedEvents: number; deletedSealed: number; deletedStreams: number }> {
    return this.serial(() => this.prune(nowMs));
  }

  private async prune(nowMs: number) {
    const cutoffIso = new Date(nowMs - this.retentionMs()).toISOString();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('INSERT OR IGNORE INTO live_cleanup SELECT key FROM staged_live WHERE staged_at < ?', cutoffIso);
      this.sql.exec('DELETE FROM staged_live WHERE staged_at < ?', cutoffIso);
    });
    await this.cleanup();
    const deletedEvents =
      this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM events_v2 WHERE at < ?', cutoffIso).toArray()[0]?.n ?? 0;
    this.sql.exec('DELETE FROM events_v2 WHERE at < ?', cutoffIso);

    const oldSealed = this.sql
      .exec<{ stream_id: string; from_seq: number; key: string }>('SELECT stream_id, from_seq, key FROM sealed_v2 WHERE sealed_at < ?', cutoffIso)
      .toArray();
    if (oldSealed.length) {
      for (let i = 0; i < oldSealed.length; i += 1000) {
        await this.env.RAW.delete(oldSealed.slice(i, i + 1000).map((r) => r.key));
      }
      this.sql.exec('DELETE FROM sealed_v2 WHERE sealed_at < ?', cutoffIso);
    }

    const oldStreams = this.sql
      .exec<{ stream_id: string }>(
        `SELECT stream_id FROM streams WHERE running = 0 AND COALESCE(last_at, ended_at, since, '') < ?`,
        cutoffIso,
      )
      .toArray();
    for (const s of oldStreams) {
      const rem = this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM events_v2 WHERE stream_id = ?', s.stream_id).toArray()[0]?.n ?? 0;
      const remSealed = this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM sealed_v2 WHERE stream_id = ?', s.stream_id).toArray()[0]?.n ?? 0;
      if (rem === 0 && remSealed === 0) {
        this.sql.exec('DELETE FROM streams WHERE stream_id = ?', s.stream_id);
      }
    }
    return { deletedEvents, deletedSealed: oldSealed.length, deletedStreams: oldStreams.length };
  }

  /** Seal full blocks of LOG_RANGE_EVENTS into R2; prune expired live data on configurable 24h retention. */
  async alarm(): Promise<void> {
    return this.serial(() => this.seal());
  }

  private async seal(): Promise<void> {
    const tenant = this.get('tenant');
    if (!tenant) return;
    const epoch = this.get('epoch');
    await this.ctx.storage.setAlarm(Date.now() + SEAL_EVERY_MS);
    await this.prune(Date.now());
    if ((await this.effectivePauseState(tenant)).paused) return;
    const nowIso = new Date().toISOString();

    const streams = this.sql
      .exec<{ stream_id: string; last: number }>('SELECT stream_id, MAX(seq) AS last FROM events_v2 WHERE sealed = 0 GROUP BY stream_id')
      .toArray();
    for (const s of streams) {
      const full = Math.floor(s.last / LOG_RANGE_EVENTS);
      const done =
        this.sql.exec<{ to: number | null }>('SELECT MAX(to_seq) AS "to" FROM sealed_v2 WHERE stream_id = ?', s.stream_id).toArray()[0]?.to ?? 0;
      for (let k = Math.floor(done / LOG_RANGE_EVENTS); k < full; k++) {
        const from = k * LOG_RANGE_EVENTS + 1;
        const to = (k + 1) * LOG_RANGE_EVENTS;
        const rows = this.sql
          .exec<{ body: string }>('SELECT body FROM events_v2 WHERE stream_id = ? AND seq BETWEEN ? AND ? ORDER BY seq ASC', s.stream_id, from, to)
          .toArray();
        if (!rows.length) continue;
        const key = epoch ? `live/${tenant}/epochs/${epoch}/log/${s.stream_id}/${from}-${to}.ndjson` : `live/${tenant}/log/${s.stream_id}/${from}-${to}.ndjson`;
        await this.env.RAW.put(key, rows.map((r) => r.body).join('\n') + '\n');
        this.sql.exec(
          'INSERT OR REPLACE INTO sealed_v2 (stream_id, from_seq, to_seq, key, sealed_at) VALUES (?, ?, ?, ?, ?)',
          s.stream_id, from, to, key, nowIso,
        );
        this.sql.exec('UPDATE events_v2 SET sealed = 1 WHERE stream_id = ? AND seq BETWEEN ? AND ?', s.stream_id, from, to);
      }
    }
  }
}
