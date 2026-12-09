/**
 * Redacted samples of a few sessions' log events, so the Live page has real shapes before the live
 * lane exists. Reads the newest redacted log snapshot on disk (traces/<id>/logs/<sha>.jsonl.gz),
 * which in-the-loop's publication already redacted (redaction_policy in the metrics files), and maps
 * each line to the data plan's log schema: time, kind, who, text, tool, arg, step, headless.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { RawLogEvent } from '../../packages/adapters/in-the-loop/src/raw.ts';

const TEXT_MAX = 600;
const ARG_MAX = 240;

export interface LogSample {
  session: string;
  step: string | null;
  headless: boolean;
  maxEvents: number;
}

export function pullLogEvents(repo: string, samples: LogSample[]): { events: RawLogEvent[]; notes: string[] } {
  const events: RawLogEvent[] = [];
  const notes: string[] = [];
  for (const s of samples) {
    const dir = join(repo, 'llm-dlc/traces', s.session);
    const manifestPath = join(dir, 'manifest.json');
    if (!existsSync(manifestPath)) {
      notes.push(`no trace folder for session ${s.session}`);
      continue;
    }
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const sha = manifest?.log?.sha256;
    const logPath = sha ? join(dir, 'logs', `${sha}.jsonl.gz`) : null;
    if (!logPath || !existsSync(logPath)) {
      notes.push(`log snapshot for session ${s.session} is not on disk`);
      continue;
    }
    const lines = gunzipSync(readFileSync(logPath)).toString('utf8').split('\n');
    const parsed: Omit<RawLogEvent, 'seq'>[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      let d: any;
      try {
        d = JSON.parse(line);
      } catch {
        continue;
      }
      for (const e of manifest?.client?.tool === 'codex' ? fromCodex(d) : fromClaude(d)) {
        parsed.push({ session: s.session, step: s.step, headless: s.headless, ...e });
      }
    }
    const start = Math.max(0, parsed.length - s.maxEvents);
    parsed.slice(start).forEach((e, i) => events.push({ ...e, seq: start + i + 1 }));
    notes.push(`session ${s.session.slice(0, 8)}: ${parsed.length} events, kept the last ${parsed.length - start}`);
  }
  return { events, notes };
}

type Ev = Pick<RawLogEvent, 'at' | 'kind' | 'who' | 'text' | 'tool' | 'arg'>;

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

/** A short argument for a tool call: the command, path or pattern it was given. */
function argOf(name: string, input: unknown): string | null {
  if (typeof input === 'string') return clip(input.split('\n')[0] ?? '', ARG_MAX);
  if (!input || typeof input !== 'object') return null;
  const i = input as Record<string, unknown>;
  const v = i.command ?? i.cmd ?? i.file_path ?? i.path ?? i.pattern ?? i.url ?? i.query ?? i.description ?? i.prompt;
  if (typeof v === 'string') return clip(v, ARG_MAX);
  if (Array.isArray(v)) return clip(v.join(' '), ARG_MAX);
  return clip(JSON.stringify(input), ARG_MAX);
}

const SKIP_INPUT = /^(# AGENTS\.md|<environment_context>|<user_instructions>|<system-reminder>|Caveat:|<command-name>|<local-command)/;

function fromClaude(d: any): Ev[] {
  const at = d.timestamp;
  if (!at || (d.type !== 'user' && d.type !== 'assistant')) return [];
  const msg = typeof d.message === 'object' ? d.message : null;
  if (!msg) return [];
  const who = d.isSidechain ? `subagent ${String(d.agentId ?? '').slice(0, 6)}` : d.type === 'user' ? 'user' : 'agent';
  const content = typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : Array.isArray(msg.content) ? msg.content : [];
  const out: Ev[] = [];
  for (const c of content) {
    if (d.type === 'user' && c.type === 'text' && typeof c.text === 'string' && !d.isSidechain && !SKIP_INPUT.test(c.text.trim()) && !d.isMeta) {
      out.push({ at, kind: 'input', who, text: clip(c.text, TEXT_MAX), tool: null, arg: null });
    } else if (d.type === 'user' && c.type === 'tool_result' && c.is_error) {
      const t = typeof c.content === 'string' ? c.content : Array.isArray(c.content) ? c.content.map((x: any) => x.text ?? '').join(' ') : '';
      out.push({ at, kind: 'error', who, text: clip(t || 'tool error', TEXT_MAX), tool: null, arg: null });
    } else if (d.type === 'assistant' && c.type === 'text' && c.text?.trim()) {
      out.push({ at, kind: 'reply', who, text: clip(c.text, TEXT_MAX), tool: null, arg: null });
    } else if (d.type === 'assistant' && c.type === 'tool_use') {
      out.push({ at, kind: 'tool', who, text: '', tool: String(c.name ?? 'tool'), arg: argOf(c.name, c.input) });
    }
  }
  if (d.type === 'user' && typeof d.content === 'string' && d.subtype === 'compact_boundary') {
    out.push({ at, kind: 'compaction', who: 'system', text: 'Context compacted', tool: null, arg: null });
  }
  return out;
}

function fromCodex(d: any): Ev[] {
  const at = d.timestamp;
  const p = d.payload;
  if (!at || !p || typeof p !== 'object') return [];
  if (d.type === 'compacted' || p.type === 'context_compacted') return [{ at, kind: 'compaction', who: 'system', text: 'Context compacted', tool: null, arg: null }];
  if (d.type !== 'response_item') return [];
  if (p.type === 'message') {
    const text = (p.content ?? []).map((c: any) => c.text ?? '').join(' ').trim();
    if (!text) return [];
    if (p.role === 'user' && !SKIP_INPUT.test(text)) return [{ at, kind: 'input', who: 'user', text: clip(text, TEXT_MAX), tool: null, arg: null }];
    if (p.role === 'assistant') return [{ at, kind: 'reply', who: 'agent', text: clip(text, TEXT_MAX), tool: null, arg: null }];
    return [];
  }
  if (p.type === 'custom_tool_call' || p.type === 'function_call' || p.type === 'local_shell_call') {
    const input = p.input ?? safeJson(p.arguments) ?? p.action;
    return [{ at, kind: 'tool', who: 'agent', text: '', tool: String(p.name ?? 'shell'), arg: argOf(p.name, input) }];
  }
  if ((p.type === 'custom_tool_call_output' || p.type === 'function_call_output') && /"?exit_code"?\s*[:=]\s*[1-9]|^error|Traceback/i.test(String(p.output ?? ''))) {
    return [{ at, kind: 'error', who: 'agent', text: clip(String(p.output ?? ''), TEXT_MAX), tool: null, arg: null }];
  }
  return [];
}

function safeJson(s: unknown): unknown {
  if (typeof s !== 'string') return undefined;
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}
