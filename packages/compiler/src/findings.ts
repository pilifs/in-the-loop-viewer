import { VIEWS_VERSION, type ChangeRecord, type FactoryRecords, type FindingAssessment, type FindingRecord, type FindingSection, type IssueRow, type RegressionDoc, type RegressionsDoc } from '@loop/contract';

type Visible = FindingRecord & { status: FindingSection };

// The exporter has resolved and checked paths against the pinned tree. Never
// append an older, assessment-relative path to the root of a different tree.
function evidenceLinks(f: Visible, base: string, traces: FactoryRecords['traceIndex']) {
  const blob = (path: string | null) => {
    if (f.publication?.gitAvailable === false || !path || !/^(verification|jobs|examples|llm-dlc\/loops)\//.test(path) || /[\\?#%:\x00-\x1f]/.test(path)) return null;
    if (path.split('/').some(p => !p || p.startsWith('.'))) return null;
    return base + path.split('/').map(encodeURIComponent).join('/');
  };
  const links = { pr: f.ref.url, review: blob(f.links.review), evidence: blob(f.links.evidence), change: f.links.change, session: null };
  const evidence: { label: string; href: string }[] = [];
  const add = (label: string, href: string | null) => {
    if (href && /^https:\/\/[^/?#@\s]+(?:[/?#][^\s]*)?$/.test(href)) evidence.push({ label, href });
  };
  add('Pull request', links.pr);
  add('Review and claims', links.review);
  const a = f.assessment;
  if (a) {
    const left = blob(a.receipts.parent);
    const right = blob(a.receipts.fix);
    if (left && left === right) add('Parent and comparison receipts', left);
    else {
      add('Parent receipt', left);
      add('Comparison receipt', right);
    }
    a.issues.forEach((href, i) => add(`Upstream issue ${i + 1}`, href));
    a.fixes.forEach((href, i) => add(`Upstream repair ${i + 1}`, href));
    for (const [label, id] of [['Discovery session', a.discoverySession], ['Confirmation session', a.confirmationSession]] as const) {
      if (id && /^[A-Za-z0-9_.:-]{4,128}$/.test(id) && traces?.[id]?.archiveState === 'available' && traces[id]?.publicUrl) {
        evidence.push({ label, href: `/live/trace/${encodeURIComponent(id)}?go=1` });
      }
    }
  } else add('Recorded observations', links.evidence);
  return { links, evidenceLinks: evidence };
}

function coverage(findings: FindingRecord[], shown: Visible[]): RegressionsDoc['coverage'] {
  if (findings.some(f => f.eligible == null)) return undefined;
  const eligible = findings.filter(f => f.eligible);
  const current = eligible.filter(f => f.assessment?.review === 'reviewed');
  const countReports = (test: (a: FindingAssessment) => boolean) =>
    new Set(shown.filter(f => f.assessment && test(f.assessment)).map(f => f.assessment!.primary)).size;
  return {
    eligible: eligible.length,
    excluded: findings.length - eligible.length,
    reviewed: current.length,
    blocked: eligible.filter(f => f.assessment?.review === 'blocked').length,
    unresolved: current.filter(f => f.assessment?.status === 'unresolved').length,
    confirmedWitnesses: shown.filter(f => f.status === 'confirmed').length,
    demonstrated: current.filter(f => f.assessment?.impact === 'demonstrated').length,
    breaches: current.filter(f => f.assessment?.interpretation === 'breach').length,
    reported: countReports(a => a.choice === 'reported'),
    repairs: countReports(a => a.fixes.length > 0),
    verifiedFixes: countReports(a => a.review === 'reviewed' && a.upstream === 'verified-fixed'),
  };
}

/** One decision about which routes exist for both the server and the embedded
 * browser dataset. Every public witness retains its URL. Group totals use one primary. */
export function compileFindings(records: FactoryRecords, keyOf: (id: string) => string, changes: Map<string, ChangeRecord>, blobBase: string) {
  const visible = records.findings.filter((f): f is Visible =>
    f.status !== 'candidate' && f.status !== 'dismissed' && !!f.project.owner);
  const byId = new Map(visible.map(f => [f.id, f]));
  const byChange = new Map<string, Visible[]>();
  for (const f of visible) {
    if (f.change) {
      let group = byChange.get(f.change);
      if (!group) {
        group = [];
        byChange.set(f.change, group);
      }
      group.push(f);
    }
  }
  const v = VIEWS_VERSION;
  const row = (f: Visible): IssueRow => ({
    id: f.id, kind: f.kind, status: f.status, disposition: f.assessment?.status,
    project: keyOf(f.project.id), name: f.project.name, owner: f.project.owner,
    pr: f.ref.number, prUrl: f.ref.url, section: f.section, title: f.title,
    before: f.before?.value ?? null, after: f.after?.value ?? null,
    confirmedAt: f.confirmedAt, decisionAt: f.decisionAt, scope: f.assessment?.scope,
    witnesses: f.assessment?.members.filter(id => byId.get(id)?.status === f.status).length ?? 1,
  });
  const list = (status: FindingSection) => visible.filter(f => f.representative && f.status === status).map(row)
    .sort((a, b) => (b.decisionAt ?? '').localeCompare(a.decisionAt ?? '') || a.id.localeCompare(b.id));
  const index: RegressionsDoc = {
    v, rows: list('confirmed'), candidates: records.findings.length,
    sections: { internal: list('internal'), question: list('question'), legacy: list('legacy'), history: list('history') },
    coverage: coverage(records.findings, visible),
  };
  const details: Record<string, RegressionDoc> = {};
  for (const f of visible) {
    const c = f.change && changes.get(f.change);
    const a = f.assessment;
    // The immutable documents carry only resolver links for verified sessions.
    details[f.id] = {
      v,
      issue: {
        ...(f.publication && { publication: f.publication }),
        ...row(f), statement: f.statement, why: f.why,
        beforeRev: f.before?.rev ?? null, afterRev: f.after?.rev ?? null, note: null,
        change: c ? { title: c.title, summary: c.summary, assessments: c.assessments } : null,
        ...(a ? { assessment: {
          primary: a.primary, members: a.members, review: a.review, interpretation: a.interpretation,
          surface: a.surface, impact: a.impact, upstream: a.upstream, choice: a.choice,
          lastTested: a.lastTested, obligation: a.obligation, scope: a.scope, control: a.control,
          history: a.history.map(({at, summary}) => ({at, summary})),
          checks: a.checks.map(({target, result, detail}) => ({target, result, detail})),
          role: a.role, expected: { parent: a.expected.parent, fix: a.expected.fix }, polarity: a.polarity,
        }} : {}),
        ...evidenceLinks(f, blobBase, records.traceIndex),
      },
      related: (f.change ? byChange.get(f.change) ?? [] : [])
        .filter(other => f.id !== other.id && !a?.members.includes(other.id))
        .map(o => ({ id: o.id, kind: o.kind, title: o.title })),
    };
  }
  return { index, details };
}
