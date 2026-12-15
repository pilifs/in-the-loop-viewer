/** Eligibility is determined before any per-change totals are computed. The v1
 * snapshot has no public marker. Only its eight documented routes may survive. */
import type { FindingAssessment, FindingRecord, ProjectRef } from '@loop/contract';
import type { RawIssue } from './raw.ts';

// Published at 4e07bdb48ec3 on 2026-12-09. A route still requires a live,
// non-withdrawn source row. Never read an earlier state to recover its detail.
const published: Record<string, string> = {
  'RC-06f827b619': 'Pool return when read and close throw the same exception',
  'RC-f422f19834': 'Read and close rethrowing the same exception produces IllegalArgumentException',
  'RC-7b7aa07c58': 'A throwing recycler replaces a pending write error',
  'RC-90e7f11e8c': 'Write and close rethrowing one exception changes the exception seen by the caller',
  'RC-ec0cc6d6f6': 'Overflow signalling after a decimal read at 2⁶³',
  'RC-f640fc9808': 'Rounding after a decimal read at 2⁵³ + 1',
  'RC-9dafe4c4e9': 'Getter order affects the conversion of NaN to BigInteger',
  'RC-7c2907a2fd': 'The generic filename matcher misses the generated archive name',
};

export function titleFrom(statement: string): string {
  const first = statement.split(/(?<=[.!?])\s+/)[0] ?? statement;
  const t = first.replace(/\.$/, '');
  return t.length > 110 ? `${t.slice(0, 107).replace(/\s+\S*$/, '')}…` : t;
}

function statusFor(issue: RawIssue, a: FindingAssessment): FindingRecord['status'] {
  if (a.status === 'legacy') return 'legacy';
  if (issue.publicStatus === 'not-observed') return 'history';
  if (issue.publicStatus === 'stale' || a.review !== 'reviewed' || a.origin === 'proposal-only'
    || !a.checks.some(c => c.result === 'reproduced') || !a.obligation.trim() || !a.control.trim()) return 'history';
  const external = (a.surface === 'public-api' || a.surface === 'extension') && a.impact === 'demonstrated';
  if (a.status === 'question' && a.interpretation === 'ambiguous' && external) return 'question';
  if (a.interpretation !== 'breach') return 'history';
  if (a.status === 'internal' && a.surface === 'internal' && a.impact !== 'demonstrated') return 'internal';
  return a.status === 'external' && external ? 'confirmed' : 'history';
}

function legacyReason(i: RawIssue): string {
  const prior = published[i.id] ? 'Listed on 9 December 2026. ' : '';
  if (i.publicStatus === 'stale') return prior + 'The evidence changed. This assessment needs another review.';
  if (i.current === false) return prior + 'The latest assessment did not revisit this claim.';
  if (i.classification === 'intended') return prior + 'The later classification explains this behavior as intended.';
  if (i.classification === 'artefact') return prior + 'The later review identified a fixture or harness problem.';
  if (i.classification === 'question') return prior + 'A question for maintainers remains open.';
  return prior + 'The earlier classification awaits review of the contract, caller and control.';
}

function project(pr: RawIssue['pr']): ProjectRef {
  return pr
    ? { id: `github.com/${pr.org.toLowerCase()}/${pr.repo.toLowerCase()}`, name: pr.repo, owner: pr.org, url: `https://github.com/${pr.org}/${pr.repo}` }
    : { id: 'unknown', name: 'Unknown project', owner: null, url: null };
}

function findingOf(i: RawIssue): FindingRecord {
  // A stale delivery cannot retain an earlier positive assertion in the
  // current summary, including during transitions between reader versions.
  const a = i.assessment && i.publicStatus === 'stale' ? {
    ...i.assessment, status: 'unresolved' as const, review: 'needs-review' as const, action: 'hold' as const,
    summary: 'Evidence changed. The earlier decision needs review.',
  } : i.assessment;
  const positive = i.classification === 'regression' || i.classification === 'left-in-place';
  const legacy = positive && i.current === true && i.publicStatus === 'registered' &&
    !['Maintainer questions', 'Not observed'].includes(i.section);
  const status = a ? statusFor(i, a) : legacy ? 'legacy' : published[i.id] ? 'history' : 'candidate';
  // A historical title authorizes a dated explanation only. Never render an updated
  // pending candidate's statement or private notes to keep an old link alive.
  const detail = a || legacy || (i.publicStatus === undefined && published[i.id] && positive);
  const eligible = a ? a.polarity !== 'other' : i.publicStatus === undefined ? null
    : i.publicStatus !== 'not-observed' && !['Maintainer questions', 'Not observed'].includes(i.section);
  return {
    ...(i.publication && { publication: i.publication }),
    id: i.id, change: detail ? i.change : null, project: project(i.pr),
    ref: i.pr ? { label: `#${i.pr.number}`, number: i.pr.number, url: i.pr.url } : { label: '', number: null, url: null },
    kind: a ? a.origin === 'introduced' ? 'new' : a.origin
      : !detail ? 'unknown' : i.classification === 'left-in-place' ? 'pre-existing' : i.classification === 'regression' ? 'new' : 'unknown',
    status, eligible, ...(a ? { assessment: a } : {}),
    section: null, representative: false,
    title: a?.title ?? published[i.id] ?? (legacy ? titleFrom(i.statement) || 'Earlier assessment' : ''),
    statement: detail ? i.statement : '',
    before: detail ? i.observed.parent : null,
    after: detail ? i.observed.fix : null,
    decisionAt: a?.at ?? i.classifiedAt,
    confirmedAt: status === 'confirmed' && a ? a.reviewedAt ?? a.at : null,
    why: a?.summary ?? (status !== 'candidate' ? legacyReason(i) : null),
    links: { review: detail ? i.links.review : null, evidence: detail ? i.links.evidence : null, change: detail ? i.change : null, session: null },
  };
}

export function findingsOf(issues: RawIssue[]): FindingRecord[] {
  const visible = issues.filter(i => !('assessment' in i) || (i.assessment?.version === 1 && i.assessment.status !== 'withdrawn'));
  const rows = new Map(visible.map(i => [i.id, i]));
  const records = visible.filter(i => {
    const a = i.assessment;
    if (!a) return true;
    // A partially delivered group cannot publish dangling aliases or identifiers
    // of withdrawn members. Every member must declare the same group.
    const ids = new Set(a.members);
    return ids.size === a.members.length && ids.has(i.id) && ids.has(a.primary) &&
      a.members.every(id => {
        const other = rows.get(id)?.assessment;
        return rows.get(id)?.pr && other && other.primary === a.primary && other.members.length === ids.size &&
          new Set(other.members).size === ids.size && other.members.every(m => ids.has(m));
      });
  }).map(findingOf);

  // The stable primary is an identity. Another member can remain current when
  // the primary goes stale. Prefer a current witness and use the primary on ties.
  const rank: Partial<Record<FindingRecord['status'], number>> = {
    confirmed: 0, internal: 1, question: 2, legacy: 3, history: 4,
  };
  const leads = new Map<string, FindingRecord>();
  for (const row of records) {
    const rowRank = rank[row.status];
    if (!row.project.owner || rowRank === undefined) continue;
    const group = row.assessment?.primary ?? row.id;
    const lead = leads.get(group);
    const leadRank = lead ? rank[lead.status]! : Infinity;
    if (!lead || rowRank < leadRank || (lead.status === row.status && row.id === group)) leads.set(group, row);
  }
  for (const lead of leads.values()) lead.representative = true;
  return records;
}
