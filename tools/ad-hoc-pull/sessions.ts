/** Sessions, usage by day × model × effort, commits by day, and the trace archive totals. */
import type { GitAt } from './git.ts';
import type { RawCommitDay, RawSession, RawTraceArchive, RawUsageDay, TokenCounts } from '../../packages/adapters/in-the-loop/src/raw.ts';

interface MetricsRow {
  api_calls?: number;
  tool_calls?: number;
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
}

const tokensOf = (r: MetricsRow | undefined): TokenCounts => ({
  input: r?.input_tokens ?? 0,
  output: r?.output_tokens ?? 0,
  thinking: r?.thinking_tokens ?? 0,
  cacheRead: r?.cache_read_tokens ?? 0,
  cacheWrite: r?.cache_write_tokens ?? 0,
});

const TRACES = 'llm-dlc/traces';

export interface QueueSessionInfo {
  kind?: string;
  primary?: boolean;
  parent?: string | null;
  worked?: Array<{ entry: string; phase: string; run: string; started: string }>;
}

export function pullSessions(git: GitAt, queueSessions: Record<string, QueueSessionInfo>) {
  const paths = git.list(TRACES).filter((p) => /^llm-dlc\/traces\/[^/]+\/(manifest|metrics)\.json$/.test(p));
  const files = git.readMany(paths);
  const ids = [...new Set(paths.map((p) => p.split('/')[2]!))].sort();

  const sessions: RawSession[] = [];
  const usage = new Map<string, RawUsageDay>();
  let latestGzip = 0;
  let allGzip = 0;
  let snapshots = 0;
  let empty = 0;
  let publicBase = 'https://terminalvalue.net/raw-traces/';

  for (const id of ids) {
    const manifest = parse(files.get(`${TRACES}/${id}/manifest.json`)) as any;
    const metrics = parse(files.get(`${TRACES}/${id}/metrics.json`)) as any;
    if (!manifest && !metrics) continue;
    const totals: MetricsRow & Record<string, number> = metrics?.totals ?? {};
    const byModel: Array<MetricsRow & { model: string }> = metrics?.by_model ?? [];
    const byEffort: Array<MetricsRow & { effort: string }> = metrics?.by_effort ?? [];
    const byDay: Array<MetricsRow & { date: string }> = metrics?.by_day ?? [];
    const time = metrics?.time ?? {};
    const log = manifest?.log;
    const logs: Record<string, { gzip_bytes?: number; url?: string }> = manifest?.logs ?? {};

    if (log?.gzip_bytes) latestGzip += log.gzip_bytes;
    for (const l of Object.values(logs)) {
      snapshots += 1;
      allGzip += l.gzip_bytes ?? 0;
      if (l.url) publicBase = l.url.slice(0, l.url.indexOf('/raw-traces/') + '/raw-traces/'.length) || publicBase;
    }
    const apiCalls = totals.api_calls ?? manifest?.stats?.api_calls ?? 0;
    if (!apiCalls) empty += 1;

    const q = queueSessions[id];
    sessions.push({
      id,
      title: manifest?.title ?? null,
      client: manifest?.client?.tool ?? null,
      models: (manifest?.models as string[] | undefined) ?? byModel.map((m) => m.model),
      efforts: byEffort.map((e) => e.effort).filter((e): e is string => typeof e === 'string' && e !== ''),
      started: manifest?.started ?? null,
      ended: manifest?.ended ?? null,
      status: manifest?.status ?? null,
      prompts: totals.prompts ?? 0,
      apiCalls,
      toolCalls: totals.tool_calls ?? 0,
      toolErrors: totals.tool_errors ?? 0,
      compactions: totals.compactions ?? 0,
      subagents: totals.subagents ?? 0,
      commits: totals.commits ?? (manifest?.commits?.length ?? 0),
      peakContextTokens: totals.peak_context_tokens ?? manifest?.stats?.peak_context_tokens ?? null,
      tokens: tokensOf(totals),
      time: {
        elapsedMs: time.elapsed_ms ?? 0,
        agentMs: time.agent_ms ?? 0,
        modelMs: time.model_ms ?? 0,
        toolMs: time.tool_ms ?? 0,
      },
      log: log ? { lines: log.lines ?? 0, bytes: log.bytes ?? 0, gzipBytes: log.gzip_bytes ?? 0, sha256: log.sha256 ?? '' } : null,
      queue: q
        ? {
            kind: q.kind ?? null,
            primary: q.primary ?? null,
            parent: q.parent ?? null,
            worked: (q.worked ?? []).map((w) => ({ entry: w.entry, phase: w.phase, run: w.run, started: w.started })),
          }
        : null,
    });

    // Usage by day × model × effort. Exact when the session ran one model at one effort; otherwise each
    // day is apportioned by the session's share of model calls per model and per effort.
    const totalCalls = byModel.reduce((a, m) => a + (m.api_calls ?? 0), 0) || 1;
    const totalEffortCalls = byEffort.reduce((a, e) => a + (e.api_calls ?? 0), 0) || 1;
    const models = byModel.length ? byModel : [{ model: 'unknown', api_calls: totalCalls }];
    const efforts = byEffort.length ? byEffort : [{ effort: 'unknown', api_calls: totalEffortCalls }];
    const exact = models.length === 1 && efforts.length === 1;
    for (const day of byDay) {
      for (const m of models) {
        for (const e of efforts) {
          const share = exact ? 1 : ((m.api_calls ?? 0) / totalCalls) * ((e.api_calls ?? 0) / totalEffortCalls);
          if (share === 0) continue;
          const model = m.model || 'unknown';
          const effort = e.effort || 'unknown';
          const key = `${day.date}|${model}|${effort}`;
          let u = usage.get(key);
          if (!u) {
            u = { date: day.date, model, effort, apiCalls: 0, toolCalls: 0, tokens: tokensOf(undefined), sessions: 0, exact: true };
            usage.set(key, u);
          }
          const t = tokensOf(day);
          u.apiCalls += (day.api_calls ?? 0) * share;
          u.toolCalls += (day.tool_calls ?? 0) * share;
          u.tokens.input += t.input * share;
          u.tokens.output += t.output * share;
          u.tokens.thinking = (u.tokens.thinking ?? 0) + (t.thinking ?? 0) * share;
          u.tokens.cacheRead += t.cacheRead * share;
          u.tokens.cacheWrite += t.cacheWrite * share;
          u.sessions = (u.sessions ?? 0) + 1;
          if (!exact) u.exact = false;
        }
      }
    }
  }

  const usageDays = [...usage.values()]
    .map((u) => ({
      ...u,
      apiCalls: Math.round(u.apiCalls),
      toolCalls: Math.round(u.toolCalls),
      tokens: {
        input: Math.round(u.tokens.input),
        output: Math.round(u.tokens.output),
        thinking: Math.round(u.tokens.thinking ?? 0),
        cacheRead: Math.round(u.tokens.cacheRead),
        cacheWrite: Math.round(u.tokens.cacheWrite),
      },
    }))
    .sort((a, b) => (a.date + a.model + a.effort).localeCompare(b.date + b.model + b.effort));

  const archive: RawTraceArchive = {
    sessions: sessions.length,
    emptySessions: empty,
    latestGzipBytes: latestGzip,
    allSnapshotsGzipBytes: allGzip,
    snapshots,
    publicBase,
  };
  return { sessions, usageDays, archive };
}

export function pullCommitDays(git: GitAt): RawCommitDay[] {
  const days = new Map<string, RawCommitDay>();
  for (const c of git.commits()) {
    const date = c.at.slice(0, 10);
    const d = days.get(date) ?? { date, commits: 0, traced: 0 };
    d.commits += 1;
    if (c.traced) d.traced += 1;
    days.set(date, d);
  }
  return [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
}

function parse(s: string | undefined): unknown {
  if (s === undefined) return undefined;
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}
