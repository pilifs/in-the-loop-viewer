/**
 * Verified changes, reconciled: merged-PR reviews and the older examples, merged by upstream URL,
 * with verification dates backfilled from git history. And the register of review candidates.
 */
import type { GitAt } from './git.ts';
import type { RawChange, RawClaim, RawExample, RawIssue, RawReview } from '../../packages/adapters/in-the-loop/src/raw.ts';

export interface Upstream {
  url: string;
  repository: string;
  org: string;
  repo: string;
  kind: 'pull-request' | 'commit' | 'other';
  number: number | null;
  commit: string | null;
}

/** Parse a GitHub URL into an upstream reference. Org and repo keep their display case. */
export function parseUpstream(url: string | null | undefined): Upstream | null {
  if (!url) return null;
  const m = url.match(/^https?:\/\/github\.com\/([^/]+)\/([^/#?]+)(?:\/(pull|commit|blob|tree|compare)\/([^/#?]+))?/i);
  if (!m) return null;
  const [, org = '', repo = '', what, ref] = m;
  const repository = `https://github.com/${org}/${repo}`;
  if (what === 'pull' && ref && /^\d+$/.test(ref)) {
    return { url: `${repository}/pull/${ref}`, repository, org, repo, kind: 'pull-request', number: Number(ref), commit: null };
  }
  if (what === 'commit' && ref) {
    return { url: `${repository}/commit/${ref}`, repository, org, repo, kind: 'commit', number: null, commit: ref };
  }
  return { url, repository, org, repo, kind: 'other', number: null, commit: null };
}

/** The reconciliation key: one upstream change is one verified change. */
export function changeId(u: Upstream): string {
  const base = `github.com/${u.org.toLowerCase()}/${u.repo.toLowerCase()}`;
  if (u.kind === 'pull-request') return `pr:${base}#${u.number}`;
  if (u.kind === 'commit') return `commit:${base}@${(u.commit ?? '').slice(0, 12)}`;
  return `other:${u.url.toLowerCase()}`;
}

export function pullChanges(git: GitAt): { changes: RawChange[]; notes: string[] } {
  const notes: string[] = [];
  const reviewPaths = git.list('verification/projects').filter((p) => p.endsWith('/review.json'));
  const exampleJson = git.list('examples').filter((p) => /^examples\/[^/]+\/(example|result)\.json$/.test(p));
  const files = git.readMany([...reviewPaths, ...exampleJson, 'examples/index.json']);
  const added = git.firstAdded(['verification/projects/*review.json', 'examples/*/example.json']);

  const byId = new Map<string, RawChange>();
  const ensure = (id: string, init: () => RawChange) => {
    let c = byId.get(id);
    if (!c) {
      c = init();
      byId.set(id, c);
    }
    return c;
  };

  // 1. Proof Workflow reviews of pull requests.
  let reviewCount = 0;
  for (const path of reviewPaths) {
    const d = JSON.parse(files.get(path) ?? 'null') as any;
    if (!d || !Array.isArray(d.claims)) continue;
    const up = parseUpstream(d.url);
    if (!up) {
      notes.push(`review without a GitHub URL skipped: ${path}`);
      continue;
    }
    reviewCount += 1;
    const review: RawReview = {
      path: path.slice(0, -'/review.json'.length),
      kind: d.kind ?? 'landed',
      state: d.state ?? 'reported',
      workflow: d.workflow ?? null,
      summary: oneLine(d.summary ?? ''),
      revisions: { parent: d.revisions?.parent ?? null, fix: d.revisions?.fix ?? null },
      primaryOutcome: typeof d.primaryOutcome === 'string' ? d.primaryOutcome : (d.primaryOutcome?.outcome ?? null),
      claims: (d.claims as any[]).map(
        (c): RawClaim => ({
          id: String(c.id ?? ''),
          role: c.role ?? null,
          statement: oneLine(c.statement ?? ''),
          sides: {
            ...(c.sides?.parent ? { parent: { kind: c.sides.parent.kind ?? null, conclusion: c.sides.parent.conclusion ?? null } } : {}),
            ...(c.sides?.fix ? { fix: { kind: c.sides.fix.kind ?? null, conclusion: c.sides.fix.conclusion ?? null } } : {}),
          },
        }),
      ),
      addedAt: added.get(path) ?? null,
    };
    const id = changeId(up);
    const c = ensure(id, () => ({ id, origin: 'open-source', upstream: up, system: null, title: '', verifiedAt: null, reviews: [], examples: [] }));
    c.reviews.push(review);
  }

  // 2. Examples: constructed ones are synthetic changes; real-world ones are older open-source verifications.
  const index = JSON.parse(files.get('examples/index.json') ?? '{"examples":[]}') as { examples: any[] };
  let merged = 0;
  for (const e of index.examples) {
    const dir = String(e.path ?? '').replace(/^examples\//, '');
    const ex = JSON.parse(files.get(`examples/${dir}/example.json`) ?? 'null') as any;
    const res = JSON.parse(files.get(`examples/${dir}/result.json`) ?? 'null') as any;
    const origin = e.origin === 'real-world' ? 'real-world' : 'constructed';
    const example: RawExample = {
      id: String(e.id),
      path: `examples/${dir}`,
      title: oneLine(e.title ?? ex?.title ?? ''),
      summary: oneLine(e.summary ?? ex?.summary ?? ''),
      origin,
      system: e.system ?? ex?.subject?.system ?? null,
      changeKind: e.changeKind ?? ex?.change?.kind ?? null,
      verdict: res?.verdict ?? e.verdict ?? null,
      verdictLabel: res?.verdictLabel ?? e.verdictLabel ?? null,
      expectedVerdict: ex?.expected?.verdict ?? null,
      existingTestsPassed: res?.existingTests?.passed ?? e.existingTestsPassed ?? null,
      addedAt: added.get(`examples/${dir}/example.json`) ?? null,
    };
    if (origin === 'constructed') {
      const id = `example:${example.id}`;
      ensure(id, () => ({ id, origin: 'constructed', upstream: null, system: example.system ?? null, title: example.title, verifiedAt: null, reviews: [], examples: [] })).examples.push(example);
      continue;
    }
    const srcUrl = typeof e.source === 'string' ? e.source : (ex?.source?.url ?? null);
    const up = parseUpstream(srcUrl);
    if (!up) {
      notes.push(`real-world example ${example.id} has no GitHub source; kept as its own change`);
      const id = `example:${example.id}`;
      ensure(id, () => ({ id, origin: 'open-source', upstream: null, system: example.system ?? null, title: example.title, verifiedAt: null, reviews: [], examples: [] })).examples.push(example);
      continue;
    }
    const id = changeId(up);
    if (byId.has(id)) merged += 1;
    const c = ensure(id, () => ({ id, origin: 'open-source', upstream: up, system: example.system ?? null, title: '', verifiedAt: null, reviews: [], examples: [] }));
    c.examples.push(example);
    if (!c.system) c.system = example.system ?? null;
  }

  // 3. Titles and dates.
  for (const c of byId.values()) {
    const dates = [...c.reviews.map((r) => r.addedAt), ...c.examples.map((x) => x.addedAt)].filter((d): d is string => !!d).sort();
    c.verifiedAt = dates[0] ?? null;
    if (!c.title) {
      const ex = c.examples.find((x) => x.title);
      const newest = [...c.reviews].sort((a, b) => (b.addedAt ?? '').localeCompare(a.addedAt ?? ''))[0];
      c.title = ex ? stripRefPrefix(ex.title) : (newest?.summary ?? '');
    }
    c.reviews.sort((a, b) => (a.addedAt ?? '').localeCompare(b.addedAt ?? '') || a.path.localeCompare(b.path));
    c.examples.sort((a, b) => a.id.localeCompare(b.id));
  }

  const changes = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  const realWorld = index.examples.filter((e) => e.origin === 'real-world').length;
  const constructed = index.examples.length - realWorld;
  const undated = changes.filter((c) => !c.verifiedAt).length;
  notes.push(
    `reconciled ${reviewCount} reviews and ${realWorld} real-world examples into ${changes.filter((c) => c.origin === 'open-source').length} open-source changes (${merged} examples merged into a change another record already verified); ${constructed} constructed examples are synthetic changes`,
  );
  if (undated) notes.push(`${undated} changes have no verification date in git history`);
  return { changes, notes };
}

/** "apache/commons-numbers#223: ArithmeticUtils.pow …" → "ArithmeticUtils.pow …" */
function stripRefPrefix(title: string): string {
  return title.replace(/^[\w.-]+\/[\w.-]+#\d+:\s*/, '').replace(/^[\w.-]+\/[\w.-]+@[0-9a-f]+:\s*/i, '');
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/**
 * The register of review candidates: parsed from verification/review-candidates.md, which the factory
 * renders from every published review, plus the classifications in review-candidates.json.
 */
export function pullIssues(git: GitAt): { issues: RawIssue[]; notes: string[] } {
  const md = git.read('verification/review-candidates.md') ?? '';
  const decisions = (git.json<{ decisions: Record<string, any> }>('verification/review-candidates.json')?.decisions ?? {}) as Record<string, any>;
  const issues: RawIssue[] = [];
  const notes: string[] = [];
  let section = '';
  const lines = md.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const h = line.match(/^#{2,3}\s+(.*)$/);
    if (h) {
      section = h[1]!.replace(/\s*\(\d+\)\s*$/, '').trim();
      continue;
    }
    const m = line.match(/^- <a id="(rc-[0-9a-f]+)"><\/a>\*\*`(RC-[0-9a-f]+)`\*\*\s*·\s*(.*)$/i);
    if (!m) continue;
    const id = m[2]!;
    const rest = m[3]!;
    const pr = rest.match(/\[([^\]]+?)\s+#(\d+)\]\((https:\/\/github\.com\/[^)]+)\)/);
    const claim = rest.match(/`([^`]+)`\s*\(([^)]+)\)/);
    const heading = rest.split('·').slice(claim ? 2 : 1).join('·').trim();
    // The indented lines that follow belong to this candidate.
    const body: string[] = [];
    for (let j = i + 1; j < lines.length && /^\s{2,}\S/.test(lines[j]!); j++) body.push(lines[j]!.trim());
    const linkLine = body.find((b) => b.startsWith('[Review]')) ?? '';
    const observedLine = body.find((b) => /returned|threw|observed/.test(b) && /`/.test(b)) ?? '';
    const statement = body.find((b) => b !== linkLine && b !== observedLine) ?? '';
    const obs = parseObserved(observedLine);
    const review = linkLine.match(/\[Review\]\(([^)#]+)/)?.[1] ?? null;
    const evidence = linkLine.match(/\[Evidence\]\(([^)]+)\)/)?.[1] ?? null;
    const up = pr ? parseUpstream(pr[3]) : null;
    const dec = decisions[id] ?? {};
    const by: string = dec.by ?? '';
    issues.push({
      id,
      pr: up && up.number !== null ? { url: up.url, org: up.org, repo: up.repo, number: up.number } : null,
      change: up ? changeId(up) : null,
      claimId: claim?.[1] ?? null,
      role: claim?.[2] ?? null,
      heading,
      section,
      statement,
      observed: obs,
      links: {
        review: review ? `verification/${review}` : null,
        evidence: evidence ? `verification/${evidence}` : null,
      },
      classification: dec.classification ?? null,
      classifiedAt: dec.at ?? null,
      why: dec.why ? String(dec.why).replace(/\s+/g, ' ').trim() : null,
      register: dec.register ? { finding: String(dec.register.finding), entry: Number(dec.register.entry) } : null,
      classifiedBySession: by.match(/session ([0-9a-f-]{36})/)?.[1] ?? null,
    });
  }
  // A decision whose candidate the page no longer lists is still a fact worth keeping.
  for (const id of Object.keys(decisions)) {
    if (!issues.some((x) => x.id === id)) notes.push(`classification for ${id} has no listed candidate`);
  }
  // A candidate can appear in more than one section; keep the first (the page lists the strongest first).
  const seen = new Set<string>();
  const unique = issues.filter((x) => (seen.has(x.id) ? false : (seen.add(x.id), true)));
  notes.push(`${unique.length} review candidates, ${unique.filter((x) => x.classification).length} classified`);
  return { issues: unique.sort((a, b) => a.id.localeCompare(b.id)), notes };
}

function parseObserved(line: string): RawIssue['observed'] {
  const side = (re: RegExp) => {
    const m = line.match(re);
    return m ? { rev: m[1]!, value: m[2]! } : null;
  };
  return {
    parent: side(/Parent `([0-9a-f]+)` (?:returned|threw|observed) `([^`]*)`/),
    fix: side(/(?:Merge|Fix|Submitted|Landed) `([0-9a-f]+)` (?:returned|threw|observed) `([^`]*)`/),
  };
}
