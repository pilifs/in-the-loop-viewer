/**
 * FactoryRecords: one per tenant. Orders the records lane: a segment is accepted only when it starts
 * right after the last one received, so the raw stream in R2 has no gaps and no duplicates. Accepted
 * segments are validated against the tenant's schema and scanned for secrets first; a failing segment
 * goes to quarantine and the high-water mark does not move.
 *
 * After a burst of segments it starts one projection (debounced by an alarm), never two at once. The
 * Workflow reports back with markPublished.
 */
import { DurableObject } from 'cloudflare:workers';
import { findSecrets, sha256Hex, segmentName, type IngestReply } from '@loop/contract';
import { liveStub, type Env } from './env.ts';
import { tenant as tenantEntry } from './tenants.ts';

const DEBOUNCE_MS = 2_000;
const PROJECTION_STALE_MS = 15 * 60_000;

export interface SegmentRow {
  from: number;
  to: number;
  key: string;
  sha256: string;
  count: number;
}

export class FactoryRecords extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS segments (
      from_seq INTEGER PRIMARY KEY, to_seq INTEGER NOT NULL, key TEXT NOT NULL, sha256 TEXT NOT NULL,
      count INTEGER NOT NULL, bytes INTEGER NOT NULL, received_at TEXT NOT NULL)`);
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

  get received(): number {
    return Number(this.get('received') ?? 0);
  }

  state(): { tenant: string | null; received: number; published: number; snapshot: string | null; projecting: string | null; lastError: string | null } {
    return {
      tenant: this.get('tenant'),
      received: this.received,
      published: Number(this.get('published') ?? 0),
      snapshot: this.get('snapshot'),
      projecting: this.get('projecting'),
      lastError: this.get('last_error'),
    };
  }

  async accept(tenant: string, body: string): Promise<{ status: number; reply: Omit<IngestReply, 'highWater'> }> {
    this.set('tenant', tenant);
    const t = tenantEntry(tenant);
    if (!t) return { status: 404, reply: { ok: false, problems: ['unknown tenant'] } };
    const report = t.validator.checkSegment(body);
    // Production keeps no dev-only fields (contract/devonly.ts): strip them before anything is stored,
    // and hash what is stored, so a re-sent segment is still recognised.
    const stored = report.ok && this.env.DEV_FIELDS === 'strip' ? t.validator.stripSegment(body) : body;
    const sha = await sha256Hex(stored);

    // Idempotent: the same segment again is a no-op.
    if (report.firstSeq !== null) {
      const same = this.sql.exec<{ sha256: string; to_seq: number }>('SELECT sha256, to_seq FROM segments WHERE from_seq = ?', report.firstSeq).toArray()[0];
      if (same && same.sha256 === sha) return { status: 200, reply: { ok: true, duplicate: true } };
    }

    const problems = [...report.problems];
    if (report.ok && report.lane !== 'records') problems.push(`this endpoint takes the records lane, not ${report.lane}`);
    const secrets = findSecrets(body);
    if (secrets.length) problems.push(...[...new Set(secrets.map((s) => s.kind))].map((r) => `possible secret (${r}): the segment was not accepted`));
    if (!report.ok || problems.length) {
      const key = `quarantine/${tenant}/records/${new Date().toISOString().replace(/[:.]/g, '')}-${sha.slice(0, 12)}.ndjson`;
      await this.env.RAW.put(key, body, { customMetadata: { problems: JSON.stringify(problems).slice(0, 1800) } });
      return { status: 422, reply: { ok: false, quarantined: key, problems } };
    }

    const expected = this.received + 1;
    if (report.lastSeq! <= this.received) return { status: 200, reply: { ok: true, duplicate: true } };
    if (report.firstSeq !== expected) return { status: 409, reply: { ok: false, problems: [`expected a segment starting at seq ${expected}, got ${report.firstSeq}`] } };

    const key = `raw/${tenant}/segments/records/${segmentName(report.firstSeq!, report.lastSeq!)}`;
    await this.env.RAW.put(key, stored, { httpMetadata: { contentType: 'application/x-ndjson' }, sha256: sha });
    this.sql.exec(
      'INSERT INTO segments (from_seq, to_seq, key, sha256, count, bytes, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      report.firstSeq, report.lastSeq, key, sha, report.events, stored.length, new Date().toISOString(),
    );
    this.set('received', report.lastSeq!);
    await this.ctx.storage.setAlarm(Date.now() + DEBOUNCE_MS);
    return { status: 200, reply: { ok: true } };
  }

  /** Segments covering seq 1..upTo, in order, for the projection. */
  segments(upTo: number): SegmentRow[] {
    return this.sql
      .exec<{ from_seq: number; to_seq: number; key: string; sha256: string; count: number }>(
        'SELECT from_seq, to_seq, key, sha256, count FROM segments WHERE from_seq <= ? ORDER BY from_seq', upTo,
      )
      .toArray()
      .map((r) => ({ from: r.from_seq, to: r.to_seq, key: r.key, sha256: r.sha256, count: r.count }));
  }

  /** Called by the Workflow once the pointer has moved (or was already ahead). */
  async markPublished(seq: number, snapshot: string): Promise<void> {
    if (seq >= Number(this.get('published') ?? 0)) {
      this.set('published', seq);
      this.set('snapshot', snapshot);
    }
    this.set('last_error', null);
    this.set('projecting', null);
    this.set('projecting_at', null);
    if (this.received > seq) await this.ctx.storage.setAlarm(Date.now() + 100);
  }

  /** Called by the Workflow when it gives up, so the next segment can start another. */
  async markFailed(error: string): Promise<void> {
    this.set('projecting', null);
    this.set('projecting_at', null);
    this.set('last_error', error.slice(0, 1500));
  }

  /** Re-run the projection for what is already received (admin, or after a compiler release). */
  async reproject(): Promise<string | null> {
    this.set('published', 0);
    await this.alarm();
    return this.get('projecting');
  }

  async alarm(): Promise<void> {
    const tenant = this.get('tenant');
    if (!tenant) return;
    const published = Number(this.get('published') ?? 0);
    if (this.received <= published) return;
    const busy = this.get('projecting');
    const since = Number(this.get('projecting_at') ?? 0);
    if (busy && Date.now() - since < PROJECTION_STALE_MS) {
      await this.ctx.storage.setAlarm(Date.now() + 5_000);
      return;
    }
    const upTo = this.received;
    const id = `${tenant}-${upTo}-${Date.now().toString(36)}`;
    await this.env.PROJECTION.create({ id, params: { tenant, upTo } });
    this.set('projecting', id);
    this.set('projecting_at', Date.now());
  }

  async highWater(tenant: string) {
    const live = await liveStub(this.env, tenant).received();
    const s = this.state();
    return { v: 1 as const, tenant, records: { received: s.received, published: s.published, snapshot: s.snapshot }, live: { received: live } };
  }
}
