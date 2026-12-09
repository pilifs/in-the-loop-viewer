/**
 * FactoryLive: one per tenant. Holds the live tail: the latest live state and recent agent log events.
 * The site reads it through RPC (view, log, logIndex); it never renders anything itself.
 *
 *  - Demand-driven freshness: a viewer poll marks the object watched; the reply to the collector then
 *    asks for a flush every 2 s instead of every 30 s.
 *  - Log ranges are sealed into R2 in fixed blocks of 500 events, so old events leave SQLite and a
 *    closed range never changes (the site caches it for a year).
 *  - The kill switch stops publishing log text (status still flows) and can purge what is stored.
 *  - Live text is redacted on the way in, whatever the publisher already did.
 */
import { DurableObject } from 'cloudflare:workers';
import {
  FLUSH_IDLE_S, FLUSH_WATCHED_S, LOG_RANGE_EVENTS, WATCH_WINDOW_MS,
  isTombstone, parseNdjson, redactValue,
  type Envelope, type IngestReply, type LiveSessionInfo, type LiveStateRecord, type LiveView, type LogEventRecord,
} from '@loop/contract';
import type { Env } from './env.ts';
import { tenant as tenantEntry } from './tenants.ts';

const SEAL_EVERY_MS = 5 * 60_000;
const KEEP_SEALED_MS = 24 * 60 * 60_000;
const SESSION_WINDOW_MS = 7 * 24 * 60 * 60_000;
const MAX_RANGE = 1000;

export class FactoryLive extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS events (
      session TEXT NOT NULL, seq INTEGER NOT NULL, at TEXT NOT NULL, kind TEXT NOT NULL, step TEXT,
      headless INTEGER NOT NULL, body TEXT NOT NULL, sealed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (session, seq))`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS sealed (session TEXT NOT NULL, from_seq INTEGER NOT NULL, to_seq INTEGER NOT NULL, key TEXT NOT NULL, PRIMARY KEY (session, from_seq))`);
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

  received(): number {
    return Number(this.get('received') ?? 0);
  }

  private watched(now = Date.now()): boolean {
    return now - Number(this.get('last_viewer') ?? 0) < WATCH_WINDOW_MS;
  }

  async accept(tenant: string, body: string): Promise<{ status: number; reply: Omit<IngestReply, 'highWater'> }> {
    this.set('tenant', tenant);
    const t = tenantEntry(tenant);
    if (!t) return { status: 404, reply: { ok: false, problems: ['unknown tenant'] } };
    const report = t.validator.checkSegment(body);
    const flushEvery = this.watched() ? FLUSH_WATCHED_S : FLUSH_IDLE_S;
    if (!report.ok || report.lane !== 'live') {
      return { status: 422, reply: { ok: false, problems: report.ok ? [`this endpoint takes the live lane, not ${report.lane}`] : report.problems, flushEvery } };
    }
    const received = this.received();
    if (report.lastSeq! <= received) return { status: 200, reply: { ok: true, duplicate: true, flushEvery } };

    // The live tail is best-effort: a gap (the collector restarted past some events) is accepted.
    const paused = this.get('logs_paused') === '1';
    let redactions = 0;
    for (const raw of parseNdjson(body) as Envelope[]) {
      if (raw.seq <= received || isTombstone(raw)) continue;
      const { value: data, redactions: n } = redactValue(raw.data);
      redactions += n;
      const out = t.adapter.toLive(raw.type, data as never);
      if (!out) continue;
      if (out.state) this.applyState(out.state);
      if (out.event && !paused) this.applyEvent(out.event);
    }
    this.set('received', report.lastSeq!);
    this.set('live_seq', Number(this.get('live_seq') ?? 0) + 1);
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + SEAL_EVERY_MS);
    return { status: 200, reply: { ok: true, flushEvery, ...(redactions ? { problems: [`${redactions} possible secrets redacted`] } : {}) } };
  }

  private applyState(s: LiveStateRecord) {
    const prev = this.get('as_of');
    if (prev && Date.parse(prev) > Date.parse(s.asOf)) return; // never backwards
    this.set('state', JSON.stringify(s));
    this.set('as_of', s.asOf);
  }

  private applyEvent(e: LogEventRecord) {
    this.sql.exec(
      `INSERT INTO events (session, seq, at, kind, step, headless, body) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session, seq) DO UPDATE SET at = excluded.at, kind = excluded.kind, step = excluded.step, headless = excluded.headless, body = excluded.body`,
      e.session, e.seq, e.at, e.kind, e.step, e.headless ? 1 : 0, JSON.stringify(e),
    );
  }

  /** The live view model for the site. A viewer call marks the object watched (cheaply). */
  view(opts: { viewer?: boolean } = {}): LiveView {
    const now = Date.now();
    if (opts.viewer && now - Number(this.get('last_viewer') ?? 0) > 5_000) this.set('last_viewer', now);
    const sessions: Record<string, LiveSessionInfo> = {};
    const since = new Date(now - SESSION_WINDOW_MS).toISOString();
    const rows = this.sql
      .exec<{ session: string; first: number; last: number; last_at: string }>(
        `SELECT session, MIN(seq) AS first, MAX(seq) AS last, MAX(at) AS last_at FROM events GROUP BY session HAVING MAX(at) >= ? ORDER BY last_at DESC LIMIT 50`,
        since,
      )
      .toArray();
    for (const r of rows) {
      const tail = this.sql.exec<{ step: string | null; headless: number }>('SELECT step, headless FROM events WHERE session = ? AND seq = ?', r.session, r.last).toArray()[0];
      const sealedFirst = this.sql.exec<{ f: number | null }>('SELECT MIN(from_seq) AS f FROM sealed WHERE session = ?', r.session).toArray()[0]?.f;
      sessions[r.session] = { firstSeq: Math.min(r.first, sealedFirst ?? r.first), lastSeq: r.last, lastAt: r.last_at, step: tail?.step ?? null, headless: !!tail?.headless };
    }
    const state = this.get('state');
    return {
      v: 1,
      tenant: this.get('tenant') ?? '',
      asOf: this.get('as_of'),
      liveSeq: Number(this.get('live_seq') ?? 0),
      state: state ? (JSON.parse(state) as LiveStateRecord) : null,
      sessions,
      logsPaused: this.get('logs_paused') === '1',
      watched: this.watched(now),
    };
  }

  /** Log events from..to (inclusive) of one session: from SQLite, or from sealed ranges in R2. */
  async log(session: string, from: number, to: number): Promise<LogEventRecord[]> {
    if (this.get('logs_paused') === '1') return [];
    const hi = Math.min(to, from + MAX_RANGE - 1);
    const rows = this.sql
      .exec<{ seq: number; body: string }>('SELECT seq, body FROM events WHERE session = ? AND seq BETWEEN ? AND ? ORDER BY seq', session, from, hi)
      .toArray();
    const have = new Set(rows.map((r) => r.seq));
    const out = rows.map((r) => JSON.parse(r.body) as LogEventRecord);
    if (have.size < hi - from + 1) {
      const blocks = this.sql
        .exec<{ from_seq: number; to_seq: number; key: string }>('SELECT from_seq, to_seq, key FROM sealed WHERE session = ? AND to_seq >= ? AND from_seq <= ? ORDER BY from_seq', session, from, hi)
        .toArray();
      for (const b of blocks) {
        const obj = await this.env.RAW.get(b.key);
        if (!obj) continue;
        for (const e of parseNdjson(await obj.text()) as LogEventRecord[]) if (e.seq >= from && e.seq <= hi && !have.has(e.seq)) out.push(e);
      }
      out.sort((a, b) => a.seq - b.seq);
    }
    return out;
  }

  /** Where inputs and replies are, up to a seq: what the ↑↓ navigator walks. */
  logIndex(session: string, to: number): { io: number[]; first: number | null } {
    const io = this.sql
      .exec<{ seq: number }>(`SELECT seq FROM events WHERE session = ? AND seq <= ? AND kind IN ('input', 'reply') ORDER BY seq`, session, to)
      .toArray()
      .map((r) => r.seq);
    const first = this.sql.exec<{ f: number | null }>('SELECT MIN(seq) AS f FROM events WHERE session = ?', session).toArray()[0]?.f ?? null;
    return { io, first };
  }

  /** The kill switch. Pausing stops publishing log text; purge also deletes what is stored. */
  async setLogsPaused(paused: boolean, purge = false): Promise<{ paused: boolean; purged: number }> {
    this.set('logs_paused', paused ? '1' : '0');
    let purged = 0;
    if (purge) {
      purged = this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM events').toArray()[0]?.n ?? 0;
      this.sql.exec('DELETE FROM events');
      const keys = this.sql.exec<{ key: string }>('SELECT key FROM sealed').toArray().map((r) => r.key);
      for (let i = 0; i < keys.length; i += 1000) await this.env.RAW.delete(keys.slice(i, i + 1000));
      this.sql.exec('DELETE FROM sealed');
    }
    return { paused, purged };
  }

  /** Seal full blocks of LOG_RANGE_EVENTS into R2; drop sealed events from SQLite after a day. */
  async alarm(): Promise<void> {
    const tenant = this.get('tenant');
    if (!tenant) return;
    const sessions = this.sql.exec<{ session: string; last: number }>('SELECT session, MAX(seq) AS last FROM events WHERE sealed = 0 GROUP BY session').toArray();
    for (const s of sessions) {
      const full = Math.floor(s.last / LOG_RANGE_EVENTS);
      const done = this.sql.exec<{ to: number | null }>('SELECT MAX(to_seq) AS "to" FROM sealed WHERE session = ?', s.session).toArray()[0]?.to ?? 0;
      for (let k = Math.floor(done / LOG_RANGE_EVENTS); k < full; k++) {
        const from = k * LOG_RANGE_EVENTS + 1;
        const to = (k + 1) * LOG_RANGE_EVENTS;
        const rows = this.sql.exec<{ body: string }>('SELECT body FROM events WHERE session = ? AND seq BETWEEN ? AND ? ORDER BY seq', s.session, from, to).toArray();
        if (!rows.length) continue;
        const key = `live/${tenant}/log/${s.session}/${from}-${to}.ndjson`;
        await this.env.RAW.put(key, rows.map((r) => r.body).join('\n') + '\n');
        this.sql.exec('INSERT OR REPLACE INTO sealed (session, from_seq, to_seq, key) VALUES (?, ?, ?, ?)', s.session, from, to, key);
        this.sql.exec('UPDATE events SET sealed = 1 WHERE session = ? AND seq BETWEEN ? AND ?', s.session, from, to);
      }
    }
    this.sql.exec('DELETE FROM events WHERE sealed = 1 AND at < ?', new Date(Date.now() - KEEP_SEALED_MS).toISOString());
    await this.ctx.storage.setAlarm(Date.now() + SEAL_EVERY_MS);
  }
}
