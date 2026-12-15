/** Public decisions in old and new raw snapshots, including the two overlapping cohorts. */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  applyEvents, buildViewerIndex, filterIssues, STREAM_SCHEMAS, StreamValidator,
  type Envelope, type FindingAssessment, type RawState, type TenantManifest, type ViewerDocV1,
} from '@loop/contract';
import adapter from '@loop/adapter-in-the-loop';
import type { RawChange, RawIssue } from '@loop/adapter-in-the-loop/raw';
import { findingDetail, findingSections } from '@loop/client/screens/findings';
import { compile } from '../src/index.ts';
import { buildCards } from '../src/cards.ts';

const tenant = JSON.parse(readFileSync(new URL('../../../tenants/in-the-loop/tenant.json', import.meta.url), 'utf8')) as TenantManifest;
const source = { at: '2026-12-15T12:00:00.000Z', seq: 10, sha: '1'.repeat(40) };
const change = 'pr:github.com/acme/demo#1';
const pr = { org: 'acme', repo: 'demo', number: 1, url: 'https://github.com/acme/demo/pull/1' };
const primary = 'RC-352996179f';
const member = 'RC-5481539ce2';
const revision = { rev: '2'.repeat(40), value: 'null' };
const assessment = (id: string, overrides: Partial<FindingAssessment> = {}): FindingAssessment => ({
  version: 1, status: 'external', title: 'A copy drops the original exception',
  summary: 'The copy loses the caller’s exception.', scope: 'Both original JVM builds only',
  at: '2026-12-15', lastTested: '2026-12-12', primary: id, members: [id],
  review: 'reviewed', interpretation: 'breach', surface: 'public-api', impact: 'demonstrated',
  origin: 'pre-existing', upstream: 'no-match', action: 'draft-issue', choice: 'pending',
  obligation: 'Preserve every other property.', control: 'The original keeps its exception.',
  history: [{ at: '2026-12-14', summary: 'Checked both copy methods.' }],
  issues: [], fixes: [], checks: [{target: 'merge', result: 'reproduced', detail: 'The exception is null.'}],
  receipts: {parent: 'verification/projects/x/parent.json', fix: 'verification/projects/x/fix.json'},
  role: 'Remaining defect', expected: {parent: 'null', fix:'null'}, polarity: 'matched-defect',
  ...overrides,
});

function issue(id: string, extra: Partial<RawIssue> = {}): RawIssue {
  return {
    id, pr, change, section: 'In the register', statement: 'The copy returns a null exception.',
    observed: {parent: revision, fix: revision}, links: {review: 'verification/projects/x/review.json', evidence: null},
    classification: null, classifiedAt: null, why: 'Private rationale', register: {},
    current: true, publicStatus: 'registered', classifiedBySession: 'guess-session',
    ...extra,
  };
}

const event = (data: RawIssue): Envelope => ({
  v: 1, stream: 'in-the-loop', seq: 1, type: 'issue', key: data.id, source: {sha: source.sha}, at: source.at, data,
});

function project(rows: RawIssue[], state: RawState = new Map()) {
  const c: RawChange = {
    id: change, origin: 'open-source',
    upstream: {...pr, kind: 'pull-request', commit: null, repository: 'https://github.com/acme/demo'},
    title: 'Demo', verifiedAt: source.at, reviews: [], examples: [], system: null,
  };
  state.set('change', new Map([[change, c]]));
  applyEvents(state, rows.map(event));
  const records = adapter.toRecords(state, { tenant, source });
  const docs = compile(records, tenant);
  const viewer = docs.get('viewer') as ViewerDocV1;
  return { docs, viewer, cards: buildCards(docs), list: viewer.regressions, details: viewer.regressionDetails };
}

describe('decisions and public finding routes', () => {
  it('gives legacy labels to just three of seven current citations at 011ba9a5841d and keeps the eight published URLs', () => {
    const positives = ['RC-7b7aa07c58','RC-90e7f11e8c','RC-ec0cc6d6f6'];
    const otherPublic = ['RC-f422f19834','RC-06f827b619','RC-9dafe4c4e9'];
    const {list, details, viewer, cards} = project([
      ...positives.map(id => issue(id, {classification:'regression'})),
      ...otherPublic.map(id => issue(id, {current:false, classification:'regression', statement:'New private content'})),
      issue('RC-f640fc9808', {classification:'intended'}),
      issue('RC-7c2907a2fd', {publicStatus:'classified', register:null, classification:'left-in-place'}),
      issue('RC-2459a9c1ba', {current:false}), issue('RC-374d74c99e', {current:false}),
      issue('RC-6faa6ff922'), issue(primary), issue(member),
    ]);
    expect(list.rows).toEqual([]);
    expect(list.sections!.legacy.map(r => r.id).sort()).toEqual(positives.sort());
    expect(Object.keys(details).sort()).toEqual([...positives,...otherPublic,'RC-f640fc9808','RC-7c2907a2fd'].sort());
    expect(details['RC-f640fc9808']?.issue).toMatchObject({kind:'unknown', why: expect.stringContaining('intended')});
    expect(JSON.stringify(viewer)).not.toMatch(/Private rationale|New private content|guess-session/);
    expect(cards.get('issues/RC-f640fc9808')?.kicker).toContain('REVIEW HISTORY');
    expect(viewer.meta.nav.issues).toBe(0);
  });

  it('validates the public subset, rejects drafts and unverified fields, and preserves public details after production stripping', () => {
    const validator = new StreamValidator(STREAM_SCHEMAS['in-the-loop@2']!);
    const data = issue(primary, { role: 'dev-only', assessment: assessment(primary) });
    const e = event(data);
    expect(validator.check(e)).toEqual([]);
    const stripped = validator.strip(e);
    expect(validator.check(stripped, {forbidDevOnly:true})).toEqual([]);
    expect(project([stripped.data as RawIssue]).viewer).toEqual(project([data]).viewer);
    for (const extra of [{draft: 'private'}, {version:2}, {issues:['file:///home/me']}, {review:'approved'},
      {receipts: {...data.assessment!.receipts, scratch: 'work'}}]) {
      expect(validator.check({...e, data: {...data, assessment: {...data.assessment, ...extra}}})).not.toEqual([]);
    }
  });

  it('counts one primary report and two witnesses, retaining the member route and branch-specific evidence', () => {
    const state: RawState = new Map();
    const rows = [primary, member].map(id => issue(id, {assessment: assessment(id, {
      primary, members:[primary, member], choice:'reported', upstream:'verified-fixed',
      issues:['https://example.org/issues/1'], fixes:['https://example.org/fixes/2'],
      checks:[{target:'maintenance',result:'reproduced',detail:'Still observable.'},{target:'main',result:'absent',detail:'Passed after repair.'}],
    })}));
    const {list,viewer,details,docs,cards} = project(rows, state);
    expect(list.rows).toHaveLength(1);
    expect(list.coverage).toMatchObject({eligible:2,reviewed:2,confirmedWitnesses:2,reported:1,repairs:1,verifiedFixes:1});
    expect(filterIssues(list.rows,{kind:'pre-existing'},viewer.meta)).toHaveLength(1);
    expect(viewer.changes[0]?.issues).toBe(1);
    expect(viewer.projects[0]?.issues).toBe(1);
    expect(viewer.meta.nav.issues).toBe(1);
    expect(viewer.proofs.day.issues.all).toBe(1);
    const doc = details[member]!;
    expect(docs.get('regressions/' + member)).toEqual(buildViewerIndex(viewer).regressionsById.get(member));
    const html = findingDetail(doc, viewer.meta);
    for (const text of ['/issues/'+primary,source.sha+'/verification/projects/x/parent.json',
      source.sha+'/verification/projects/x/fix.json','https://example.org/issues/1','https://example.org/fixes/2',
      'Execution matched', 'Preserve every other property', '12 Dec 2026']) expect(html).toContain(text);
    expect(cards.has('issues/'+member)).toBe(true);
    const stale = project([{ ...rows[0]!, publicStatus: 'stale' }, rows[1]!]);
    expect(stale.list.rows.map(r => r.id)).toEqual([member]);
    expect(stale.list.coverage?.confirmedWitnesses).toBe(1);
    expect(stale.viewer.changes[0]?.issues).toBe(1);
    expect(stale.details[primary]?.issue.status).toBe('history');
    expect(stale.list.coverage?.reviewed).toBe(1);
    expect(stale.details[primary]?.issue.assessment?.review).toBe('needs-review');
    const bothStale = project(rows.map(r => ({ ...r, publicStatus: 'stale' as const })));
    expect(bothStale.list.coverage?.verifiedFixes).toBe(0);
    expect(bothStale.list.coverage?.reported).toBe(1);
    expect(bothStale.list.coverage?.repairs).toBe(1);

    applyEvents(state, [{...event(rows[0]!),data:undefined,deleted:true}]);
    const after = project([], state);
    expect(after.details).toEqual({});
    expect(after.cards.has('issues/'+member)).toBe(false);
    expect(after.viewer).toEqual(project([rows[1]!]).viewer);
  });

  it('keeps questions and internal findings separate even when legacy metadata suggests confirmation', () => {
    const rows = [
      issue(primary, {assessment:assessment(primary,{status:'internal', surface:'internal', impact:'excluded-in-scope'})}),
      issue(member, {assessment:assessment(member,{status:'question', interpretation:'ambiguous', action:'draft-question'})}),
      issue('RC-0000000001', {section:'Maintainer questions', publicStatus:'candidate'}),
      issue('RC-0000000002', {publicStatus:'not-observed'}),
    ];
    const {list,viewer}=project(rows);
    expect(list.coverage).toMatchObject({eligible:2, excluded:2, reviewed:2, confirmedWitnesses:0});
    const html = findingSections(list, list.rows, {}, viewer.meta);
    expect(html).toContain('Questions for maintainers');
    expect(html).toContain('Internal contract mismatches');
    expect(list.rows).toEqual([]);
    expect(findingSections(list, [], {kind:'new'}, viewer.meta)).not.toContain('Internal contract mismatches');
  });

  it('cannot resurrect a stale, corrected, absent, untested, private, blocked, or proposal-only result through a legacy positive', () => {
    for (const change of [{interpretation:'intended'}, {interpretation:'artefact'}, {interpretation:'claim-error'},
      {origin:'proposal-only'}, {surface:'model-only'}, {impact:'unknown'}, {review:'needs-review'},
      {review:'blocked'}, {checks:[]}, {control:''}, {status:'fixed'}, {status:'withdrawn'}] as const) {
      const a = assessment(primary, change as Partial<FindingAssessment>);
      const {list,details}=project([issue(primary,{classification:'regression',assessment:a})]);
      expect(list.rows).toEqual([]);
      if (a.status === 'withdrawn') expect(details).toEqual({});
    }
    const row = issue('RC-06f827b619', {assessment:assessment('RC-06f827b619',{status:'withdrawn'})});
    expect(project([row]).details).toEqual({});
    expect(project([issue(primary,{assessment:assessment(primary),publicStatus:'stale'})]).list.rows).toEqual([]);
  });

  it('labels pre-decision snapshots, keeps unknown origin, and omits non-public paths and missing links', () => {
    const row = issue(primary, {assessment: assessment(primary, {
      origin: 'unknown', receipts: {parent:'verification/.state/private.json',fix:null},
    }), links: {review:'../other/path', evidence:'runs/raw.json'}});
    const {list, details, viewer, cards} = project([row]);
    expect(list.rows[0]?.kind).toBe('unknown');
    expect(cards.get('issues')?.sub).toContain('1 mixed or unknown');
    expect(JSON.stringify(viewer)).not.toMatch(/private.json|runs\/raw|other\/path/);
    const older = {v: 1 as const, rows: list.rows, candidates: 1};
    expect(findingSections(older, older.rows, {}, viewer.meta)).toContain('Historical snapshot');
    const detail = details[primary]!;
    expect(findingDetail({...detail, issue:{...detail.issue,status:undefined}}, viewer.meta)).toContain('Historical snapshot');
  });

  it('routes verified public sessions through the revocable resolver, without guessing from classification', () => {
    const records = adapter.toRecords(new Map([['issue',new Map([[primary, issue(primary,{assessment:assessment(primary,{
      discoverySession:'discovery-id',confirmationSession:'confirmation-id',
    })})]])]]), {tenant,source});
    records.traceIndex = {
      'discovery-id':{archiveState:'available',publicUrl:'https://cdn.example/discovery.gz'},
      'confirmation-id':{archiveState:'withheld',publicUrl:null},
    };
    const docs=compile(records,tenant);
    const body=JSON.stringify(docs.get('viewer'));
    expect(body).toContain('/live/trace/discovery-id?go=1');
    expect(body).not.toMatch(/confirmation-id|guess-session|cdn.example/);
  });
});

it('separates disclosure from Git availability and rebuilds every public view on the same pin', async () => {
  const { activityPanel } = await import('../../client/src/screens/publication.ts');
  const { renderChangeStoryScreen } = await import('../../client/src/screens/detail.ts');
  const { projectSnapshot } = await import('../src/project.ts');
  const occurredAt = '2026-12-15T11:50:00.000Z';
  const publication = { v: 1 as const, occurredAt, publishedAt: source.at, gitAvailable: false };
  const state: RawState = new Map();
  const live = async () => {
    const p = await projectSnapshot({state, source, tenant, adapter});
    const viewer = p.blobs.get(p.snapshot.documents.viewer!) as ViewerDocV1;
    const index = buildViewerIndex(viewer);
    const row = viewer.changes[0];
    const html = row && renderChangeStoryScreen({
      key: row.key, section: 'proofs', kind: 'change', canonical: '/proofs/changes/' + row.key, hash: '',
    }, index)?.html;
    return {p, viewer, html, list: activityPanel(undefined, viewer.recent.publications)};
  };
  const empty = await live();
  const title = 'Synthetic check for nested lists';
  const update = (gitAvailable: boolean) => {
    const release = { ...publication, gitAvailable };
    const reviewed = issue(primary, { publication: release, assessment: assessment(primary) });
    const c = { id: change, origin: 'open-source', title, verifiedAt: occurredAt, examples: [], system: null,
      publication: release, upstream: {...pr, kind: 'pull-request', commit: null, repository: 'https://github.com/acme/demo'},
      reviews: [{path:'verification/projects/acme/demo/1/pair', summary:title, claims:[], revisions:{parent:'left',fix:'right'}}] };
    state.set('change', new Map([[change, c]]));
    state.set('issue', new Map([[primary, reviewed]]));
  };
  update(false);
  const first = await live();
  expect(first.p.snapshot.id).not.toBe(empty.p.snapshot.id);
  expect(first.list).toContain(title);
  expect(first.html).toContain(occurredAt);
  expect(first.html).toContain(source.at);
  expect(first.html).not.toContain('View evidence on GitHub');
  expect(first.viewer.regressionDetails[primary]?.issue.links.review).toBeNull();
  expect(JSON.stringify(first.viewer)).not.toContain('verification/projects/acme/demo');
  update(true);
  const linked = await live();
  expect(linked.p.snapshot.id).not.toBe(first.p.snapshot.id);
  expect(linked.html).toContain('View evidence on GitHub');
  expect(linked.viewer.regressionDetails[primary]?.issue.links.review).toContain(source.sha);
  expect(linked.viewer.recent.publications).toEqual(first.viewer.recent.publications);
  expect((await live()).p.snapshot.id).toBe(linked.p.snapshot.id);
  for (const [type,key] of [['issue',primary], ['change',change]] as const) {
    applyEvents(state, [{ ...event(issue(primary)), type, key, deleted:true, data:undefined }]);
  }
  const removed = await live();
  expect(removed.p.snapshot).toEqual(empty.p.snapshot);
  expect(JSON.stringify([...removed.p.blobs])).not.toContain(title);
  expect(removed.list).not.toContain(title);

  // Project Git link must not depend on lexicographical sort order of gitAvailable:false before gitAvailable:true.
  const earlierId = 'pr:github.com/acme/demo#10';
  const laterId = 'pr:github.com/acme/demo#2';
  state.set('change', new Map([
    [earlierId, { id: earlierId, origin: 'open-source', title: 'Unlinked PR', verifiedAt: occurredAt, examples: [], system: null,
      publication: { ...publication, gitAvailable: false }, upstream: { ...pr, number: 10, kind: 'pull-request', commit: null, repository: 'https://github.com/acme/demo' },
      reviews: [{ path: 'verification/projects/acme/demo/10/pair', summary: 'Unlinked', claims: [], revisions: { parent: 'left', fix: 'right' } }] }],
    [laterId, { id: laterId, origin: 'open-source', title: 'Linked PR', verifiedAt: occurredAt, examples: [], system: null,
      publication: { ...publication, gitAvailable: true }, upstream: { ...pr, number: 2, kind: 'pull-request', commit: null, repository: 'https://github.com/acme/demo' },
      reviews: [{ path: 'verification/projects/acme/demo/2/pair', summary: 'Linked', claims: [], revisions: { parent: 'left', fix: 'right' } }] }],
  ]));
  const mixed = await live();
  expect(mixed.viewer.projects[0]?.href).toContain('verification/projects/acme/demo');
});
