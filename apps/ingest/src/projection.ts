/**
 * The projection Workflow: raw stream (R2) → adapter → compiler → content-addressed documents, a
 * snapshot and the pointer. Each step is idempotent (documents are named by hash; the snapshot id is a
 * hash of its inputs), so a retried step writes nothing new. The pointer never moves backwards: a slow
 * run that finishes after a newer one leaves the newer pointer in place.
 */
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { applyEvents, parseNdjson, serialize, type Envelope, type Pointer } from '@loop/contract';
import { projectSnapshot } from '@loop/compiler/project';
import { recordsStub, type Env, type ProjectionParams } from './env.ts';
import { tenant as tenantEntry } from './tenants.ts';
import { renderMissingCards } from './cards.ts';

const JSON_META = { httpMetadata: { contentType: 'application/json; charset=utf-8' } };

export class ProjectionWorkflow extends WorkflowEntrypoint<Env, ProjectionParams> {
  async run(event: WorkflowEvent<ProjectionParams>, step: WorkflowStep) {
    const { tenant, upTo } = event.payload;
    try {
      const built = await step.do('project and write documents', { retries: { limit: 3, delay: '5 seconds', backoff: 'exponential' }, timeout: '10 minutes' }, async () => {
        const t = tenantEntry(tenant);
        if (!t) throw new Error(`unknown tenant ${tenant}`);
        const segs = await recordsStub(this.env, tenant).segments(upTo);
        const state = new Map<string, Map<string, unknown>>();
        let last: Envelope | null = null;
        for (const s of segs) {
          const obj = await this.env.RAW.get(s.key);
          if (!obj) throw new Error(`segment ${s.key} is missing`);
          const events = (parseNdjson(await obj.text()) as Envelope[]).filter((e) => e.seq <= upTo);
          applyEvents(state, events);
          if (events.length) last = events[events.length - 1]!;
        }
        const result = await projectSnapshot({
          state,
          tenant: t.manifest,
          adapter: t.adapter,
          source: { seq: upTo, sha: last?.source.sha ?? null, at: last?.at ?? new Date().toISOString() },
          options: { strict: this.env.STRICT_COPY === 'true' },
        });
        // Write only documents that are not there yet: list once instead of a HEAD per document.
        const prefix = `data/${tenant}/docs/`;
        const existing = new Set<string>();
        let cursor: string | undefined;
        do {
          const page = await this.env.STATIC.list({ prefix, cursor, limit: 1000 });
          for (const o of page.objects) existing.add(o.key.slice(prefix.length, -'.json'.length));
          cursor = page.truncated ? page.cursor : undefined;
        } while (cursor);
        let written = 0;
        for (const [hash, doc] of result.blobs) {
          if (existing.has(hash)) continue;
          await this.env.STATIC.put(`${prefix}${hash}.json`, serialize(doc), JSON_META);
          written += 1;
        }
        await this.env.STATIC.put(`data/${tenant}/snapshots/${result.snapshot.id}.json`, serialize(result.snapshot), JSON_META);
        return { snapshot: result.snapshot.id, documents: result.blobs.size, written, timings: result.timings, cards: result.cards };
      });

      // Before the pointer moves, so no page names an image that is not there yet. Only new cards are
      // drawn: a run usually changes two or three.
      await step.do('render link previews', { retries: { limit: 3, delay: '5 seconds', backoff: 'exponential' }, timeout: '5 minutes' }, async () => {
        return { rendered: await renderMissingCards(this.env.STATIC, built.cards) };
      });

      const moved = await step.do('move the pointer forward', async () => {
        const key = `data/${tenant}/latest.json`;
        const cur = await this.env.STATIC.get(key);
        const prev = cur ? ((await cur.json()) as Pointer) : null;
        if (prev && (prev.seq > upTo || (prev.seq === upTo && prev.snapshot === built.snapshot))) return false;
        const next: Pointer = { v: 1, tenant, snapshot: built.snapshot, seq: upTo, at: new Date().toISOString() };
        const put = await this.env.STATIC.put(key, serialize(next), {
          ...JSON_META,
          httpMetadata: { ...JSON_META.httpMetadata, cacheControl: 'public, max-age=5' },
          ...(cur ? { onlyIf: { etagMatches: cur.etag } } : {}),
        });
        // A conditional put that lost a race returns null: let the step retry and re-read.
        if (put === null) throw new Error('the pointer changed while moving it; retrying');
        return true;
      });

      await step.do('report back', async () => {
        await recordsStub(this.env, tenant).markPublished(upTo, built.snapshot);
        return { moved };
      });
      return { ...built, moved };
    } catch (e) {
      await step.do('report failure', async () => {
        await recordsStub(this.env, tenant).markFailed(String((e as Error)?.stack ?? e));
      });
      throw e;
    }
  }
}
