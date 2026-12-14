/** Run outside the writer. Snapshots are operator-supplied private files, never request credentials. */
import { readFileSync } from 'node:fs';

const [evidencePath, exportPath, ingestPath, pointerPath] = process.argv.slice(2);
if (!evidencePath || !exportPath || !ingestPath || !pointerPath) {
  throw new Error('Expected release evidence, exporter status, ingest status and latest pointer file');
}
const load = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const { release, tenant, compiler } = load(evidencePath);
const producer = load(exportPath);
const local = producer.records;
const remote = load(ingestPath).records;
const pointer = load(pointerPath);
const alerts: string[] = [];
if (!release?.snapshot || !Number.isSafeInteger(release.through) || !(release.through > 0) ||
    !tenant || !local?.initialized || local.pausedReason || local.shadowMode ||
    local.conflictingIdentities?.length || local.recoveryRequired?.length) alerts.push('unverified or paused');
if (producer.epoch !== release.epoch || local.sourcePin?.sha !== release.sourceSha ||
    local.lastBatchId !== release.batchId || local.finalSeq !== release.through) alerts.push('export boundary changed');
if (!remote || remote.tenant !== tenant || remote.epoch !== release.epoch ||
    remote.complete !== release.through || remote.published !== release.through ||
    remote.lastBatchId !== release.batchId || remote.snapshot !== release.snapshot || remote.lastError) {
  alerts.push('publication missing or divergent');
}
if (pointer.tenant !== tenant || pointer.epoch !== release.epoch || pointer.seq !== release.through ||
    pointer.snapshot !== release.snapshot || !Number.isSafeInteger(pointer.generation) || pointer.generation < 1) {
  alerts.push('wrong active pointer');
}
if (!local.coverage || Object.values(local.coverage).some(c => c !== 'complete') ||
    local.exceptions?.new || local.exceptions?.regressed || local.pendingCoverage) alerts.push('coverage needs attention');
console.log(JSON.stringify({
  at: new Date().toISOString(), release, compiler, generation: pointer.generation,
  received: remote?.received, complete: remote?.complete, published: remote?.published,
  publicationLag: remote ? local.finalSeq - remote.published : null, seed: local.seedId,
  oldestOpen: local.oldestOpen, lastAudit: local.lastAudit, exceptions: local.exceptions,
  alerts, decision: alerts.length ? 'hold' : 'verified',
}));
if (alerts.length) process.exitCode = 1;
