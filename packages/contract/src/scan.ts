/**
 * A scanner for key-shaped strings. The publisher redacts before anything enters the stream; ingest
 * runs this again on both lanes and refuses (records) or redacts (live) whatever slips through.
 *
 * It is deliberately conservative about hashes: this factory's text is full of sha256 and git ids,
 * which are not secrets, so pure-hex runs never match the generic rule.
 */

export interface SecretFinding {
  kind: string;
  /** Character offset in the scanned string. */
  index: number;
  /** A short, safe preview: the first four characters and the length. */
  preview: string;
}

interface Rule {
  kind: string;
  re: RegExp;
  /** Optional extra check on the matched secret part. */
  accept?: (m: string) => boolean;
  /** Which capture group holds the secret (default 0). */
  group?: number;
}

const RULES: Rule[] = [
  { kind: 'private-key', re: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/g },
  { kind: 'aws-access-key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{36,255}\b/g },
  { kind: 'github-pat', re: /\bgithub_pat_[A-Za-z0-9_]{50,255}\b/g },
  { kind: 'anthropic-key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { kind: 'openai-key', re: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}/g, accept: (m) => /[A-Za-z]/.test(m) && /\d/.test(m) },
  { kind: 'stripe-key', re: /\b(?:sk|rk)_live_[A-Za-z0-9]{20,}\b/g },
  { kind: 'slack-token', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g },
  { kind: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  {
    kind: 'assigned-secret',
    re: /\b(?:api[_-]?key|secret[_-]?key|client[_-]?secret|access[_-]?token|auth[_-]?token|password|passwd)\b["']?\s*[:=]\s*["']?([A-Za-z0-9/+_\-.]{16,})/gi,
    group: 1,
    accept: (m) => !/^[0-9a-f]+$/i.test(m) && /[A-Za-z]/.test(m) && /\d/.test(m) && !/^\$\{?[A-Z_]+\}?$/.test(m),
  },
  {
    kind: 'url-password',
    re: /https?:\/\/[^\s:/@]+:([^\s/@]{6,})@/g,
    group: 1,
  },
  {
    kind: 'bearer',
    re: /\bBearer\s+([A-Za-z0-9._~+/=-]{20,})\b/g,
    group: 1,
    accept: (m) => !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(m),
  },
];

export function findSecrets(text: string): SecretFinding[] {
  const out: SecretFinding[] = [];
  if (!text || text.length < 16) return out;
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    for (let m = rule.re.exec(text); m; m = rule.re.exec(text)) {
      const secret = m[rule.group ?? 0] ?? m[0];
      if (rule.accept && !rule.accept(secret)) continue;
      const index = m.index + m[0].indexOf(secret);
      out.push({ kind: rule.kind, index, preview: `${secret.slice(0, 4)}… (${secret.length})` });
    }
  }
  return out.sort((a, b) => a.index - b.index);
}

/** Replace every key-shaped string with a marker naming its kind. */
export function redactSecrets(text: string): { text: string; findings: SecretFinding[] } {
  const findings: SecretFinding[] = [];
  let result = text;
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    result = result.replace(rule.re, (...args) => {
      const match = args[0] as string;
      const secret = (rule.group ? (args[rule.group] as string | undefined) : match) ?? match;
      if (rule.accept && !rule.accept(secret)) return match;
      findings.push({ kind: rule.kind, index: -1, preview: `${secret.slice(0, 4)}… (${secret.length})` });
      return match.replace(secret, `[redacted:${rule.kind}]`);
    });
  }
  return { text: result, findings };
}

/** Walk a JSON value and report every string that holds a key-shaped substring, with its JSON path. */
export function scanValue(value: unknown, path = '$'): Array<SecretFinding & { path: string }> {
  const out: Array<SecretFinding & { path: string }> = [];
  const walk = (v: unknown, p: string) => {
    if (typeof v === 'string') {
      for (const f of findSecrets(v)) out.push({ ...f, path: p });
    } else if (Array.isArray(v)) {
      v.forEach((x, i) => walk(x, `${p}[${i}]`));
    } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) walk(x, `${p}.${k}`);
    }
  };
  walk(value, path);
  return out;
}

/** Return a copy of a JSON value with every key-shaped substring redacted. */
export function redactValue<T>(value: T): { value: T; redactions: number } {
  let redactions = 0;
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      const r = redactSecrets(v);
      redactions += r.findings.length;
      return r.text;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return { value: walk(value) as T, redactions };
}
