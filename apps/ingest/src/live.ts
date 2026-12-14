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
  RECEIPT_FORMAT,
  WATCH_WINDOW_MS,
  canonicalJson,
  isHex32,
  isHex64,
  isTombstone,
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
import { destinationOf, type Env } from './env.ts';
import { publicTraceIndexKey, readWithdrawals } from './epochs.ts';
import { tenant as tenantEntryV1, tenantV2 } from './tenants.ts';

const SEAL_EVERY_MS = 5 * 60_000;
const DEFAULT_RETENTION_MS = 24 * 60 * 60_000;
const MAX_RANGE = 1000;
const MAX_DIAGNOSTICS = 50;

export class FactoryLive extends DurableObject<Env> {
  private sql: SqlStorage;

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
    return c !== null ? Number(c) : this.received();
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
      // Fall back to DO-local pause state.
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
    await this.env.RAW.put(key, prepared.storedNdjson, {
      httpMetadata: { contentType: 'application/x-ndjson' },
      sha256: prepared.storedSha256,
    });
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
      prepared.storedSha256,
      prepared.report.events,
      rawBytes.length,
      new Date().toISOString(),
    );
    if (to > this.received()) this.set('received', to);
    return {
      status: 200,
      reply: { ok: true, transportSha256: prepared.transportSha256, storedSha256: prepared.storedSha256, highWater: hw() },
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

    // Apply all staged live segments in order (gaps between batches allowed!).
    const { paused, resumeCutoff } = await this.effectivePauseState(tenant);
    const cutoffMs = resumeCutoff ? Date.parse(resumeCutoff) : null;
    const minRetainedMs = Date.now() - this.retentionMs();

    for (const st of stagedRows) {
      const obj = await this.env.RAW.get(st.key);
      if (!obj) {
        return { status: 409, reply: { ok: false, problems: [`staged live object missing: ${st.key}`], highWater: hw() } };
      }
      const envs = parseNdjson(await obj.text()) as Envelope[];
      for (const raw of envs) {
        if (isTombstone(raw)) continue;
        const { value: data } = redactValue(raw.data);
        const out = t.adapter.toLive(raw.type, data as never);
        if (!out) continue;
        if (out.state) this.applyState(out.state);
        if (out.event) {
          this.applyEvent(out.event, { paused, cutoffMs, minRetainedMs });
        }
      }
    }

    // Clean up temporary staged objects (best-effort) and commit batch receipt!
    const stagedKeys = stagedRows.map((r) => r.key);
    this.sql.exec('DELETE FROM staged_live WHERE batch_id = ?', batchId);
    if (stagedKeys.length) {
      try {
        await this.env.RAW.delete(stagedKeys);
      } catch {
        // non-fatal cleanup
      }
    }

    const acceptedAt = new Date().toISOString();
    const receipt: BatchReceipt = {
      format: RECEIPT_FORMAT,
      stream: tenant,
      epoch,
      destination: destinationOf(this.env),
      lane: 'live',
      batchId,
      through: manifest.to,
      status: 'accepted',
      acceptedAt,
    };
    this.sql.exec(
      'INSERT INTO live_batches (batch_id, from_seq, to_seq, receipt_json, committed_at) VALUES (?, ?, ?, ?, ?)',
      batchId, manifest.from, manifest.to, canonicalJson(receipt), acceptedAt,
    );
    if (manifest.to > this.complete()) this.set('complete', manifest.to);
    if (manifest.to > this.received()) this.set('received', manifest.to);
    this.set('last_batch_id', batchId);
    this.set('live_seq', Number(this.get('live_seq') ?? 0) + 1);

    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + SEAL_EVERY_MS);
    }
    return { status: 200, reply: { ok: true, receipt, highWater: hw() } };
  }

  // ---- Legacy v1 accept -----------------------------------------------------------------------------

  async accept(tenant: string, body: string): Promise<{ status: number; reply: Omit<IngestReply, 'highWater'>; liveHighWater: { received: number } }> {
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

    // Always ensure stream row exists and track gaps even if text is paused (safe metadata only!).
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
        opts.paused ? null : e.seq,
        opts.paused ? null : e.seq,
        e.at,
        initialDrop,
      );
    } else if (!opts.paused) {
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

    // Enforce pause, resume cutoff, and retention window at ingestion time!
    if (opts.paused) return;
    if (opts.cutoffMs !== null && !Number.isNaN(evMs) && evMs < opts.cutoffMs) return;
    if (!Number.isNaN(evMs) && evMs < opts.minRetainedMs) return;

    this.sql.exec(
      `INSERT INTO events_v2 (stream_id, session, seq, at, kind, step, headless, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(stream_id, seq) DO UPDATE SET
         session = excluded.session, at = excluded.at, kind = excluded.kind,
         step = excluded.step, headless = excluded.headless, body = excluded.body`,
      streamId,
      e.session,
      e.seq,
      e.at,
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

    for (const r of rows) {
      const sealedMin = this.sql
        .exec<{ f: number | null }>('SELECT MIN(from_seq) AS f FROM sealed_v2 WHERE stream_id = ?', r.stream_id)
        .toArray()[0]?.f;
      const firstSeq = paused ? 0 : r.first_seq !== null ? Math.min(r.first_seq, sealedMin ?? r.first_seq) : (sealedMin ?? 0);
      const lastSeq = paused ? 0 : (r.last_seq ?? 0);
      sessions[r.stream_id] = {
        streamId: r.stream_id,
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

  private resolveStreamId(streamOrSession: string): string {
    const direct = this.sql.exec<{ stream_id: string }>('SELECT stream_id FROM streams WHERE stream_id = ?', streamOrSession).toArray()[0];
    if (direct) return direct.stream_id;
    // Fallback for legacy session-id prefix/exact lookups (newest leg for that session).
    const bySess = this.sql
      .exec<{ stream_id: string }>(
        'SELECT stream_id FROM streams WHERE session = ? ORDER BY running DESC, COALESCE(last_at, ended_at, since, "") DESC LIMIT 1',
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
          if (e.seq >= from && e.seq <= hi && e.at >= minCutoffIso && !have.has(e.seq)) {
            have.add(e.seq);
            out.push(e);
          }
        }
      }
      out.sort((a, b) => a.seq - b.seq);
    }

    const streamMeta = this.sql.exec<{ dropped: number }>('SELECT dropped FROM streams WHERE stream_id = ?', streamId).toArray()[0];
    return {
      events: out,
      firstSeq: out[0]?.seq ?? null,
      lastSeq: out.at(-1)?.seq ?? null,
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
    const withdrawals = await readWithdrawals(this.env, tenant);
    if (withdrawals.sessions[session]) {
      return { archiveState: 'withheld', publicUrl: null };
    }
    const key = publicTraceIndexKey(tenant, epoch);
    const obj = await this.env.RAW.get(key);
    if (!obj) return { archiveState: 'unknown', publicUrl: null };
    try {
      const map = (await obj.json()) as Record<string, TraceLocation>;
      const entry = map[session];
      if (!entry) return { archiveState: 'unknown', publicUrl: null };
      if (entry.archiveState !== 'available' || !entry.publicUrl) {
        return { archiveState: entry.archiveState, publicUrl: null };
      }
      return { archiveState: 'available', publicUrl: entry.publicUrl };
    } catch {
      return { archiveState: 'unknown', publicUrl: null };
    }
  }

  /**
   * The kill switch.
   *  - Pausing stops publishing log text at ingestion AND read time while keeping status flowing.
   *  - Resuming advances resumeCutoff so delayed text from before resume is rejected.
   *  - Purging deletes ALL stored rows (both sealed blocks in R2 and short unsealed tails in SQLite).
   */
  async setLogsPaused(paused: boolean, purge = false): Promise<{ paused: boolean; purged: number; purgedSealed: number; resumeCutoff: string | null }> {
    this.set('logs_paused', paused ? '1' : '0');
    let resumeCutoff = this.get('resume_cutoff');
    if (!paused) {
      resumeCutoff = new Date().toISOString();
      this.set('resume_cutoff', resumeCutoff);
    }
    let purged = 0;
    let purgedSealed = 0;
    if (purge) {
      purged = this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM events_v2').toArray()[0]?.n ?? 0;
      this.sql.exec('DELETE FROM events_v2');
      const keys = this.sql.exec<{ key: string }>('SELECT key FROM sealed_v2').toArray().map((r) => r.key);
      purgedSealed = keys.length;
      for (let i = 0; i < keys.length; i += 1000) await this.env.RAW.delete(keys.slice(i, i + 1000));
      this.sql.exec('DELETE FROM sealed_v2');
      // Also sweep any R2 objects under this epoch's live log prefix so no sealed tail survives.
      const tenant = this.get('tenant');
      const epoch = this.get('epoch');
      if (tenant) {
        const prefix = epoch ? `live/${tenant}/epochs/${epoch}/log/` : `live/${tenant}/log/`;
        let cursor: string | undefined;
        do {
          const page = await this.env.RAW.list({ prefix, cursor, limit: 1000 });
          if (page.objects.length) {
            await this.env.RAW.delete(page.objects.map((o) => o.key));
            purgedSealed += page.objects.length;
          }
          cursor = page.truncated ? page.cursor : undefined;
        } while (cursor);
      }
      // Keep safe roster rows running, but clear log sequence pointers.
      this.sql.exec('UPDATE streams SET first_seq = NULL, last_seq = NULL');
      this.set('live_seq', Number(this.get('live_seq') ?? 0) + 1);
    } else {
      this.set('live_seq', Number(this.get('live_seq') ?? 0) + 1);
    }
    return { paused, purged, purgedSealed, resumeCutoff };
  }

  /** Enforce configurable live retention (default 24h) across both SQLite rows, sealed R2 blocks, and ended streams. */
  async pruneRetention(nowMs = Date.now()): Promise<{ deletedEvents: number; deletedSealed: number; deletedStreams: number }> {
    const cutoffIso = new Date(nowMs - this.retentionMs()).toISOString();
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
    const tenant = this.get('tenant');
    if (!tenant) return;
    const epoch = this.get('epoch');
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

    await this.pruneRetention();
    await this.ctx.storage.setAlarm(Date.now() + SEAL_EVERY_MS);
  }
}
