/**
 * <filter-count view="proofs" base="/proofs"> around the filter panel.
 *
 * Without JS every option is a direct link. With JS, options stage choices and compute counts
 * locally for all three views (proofs, projects, issues) from the warmed ViewerIndex (falling back
 * to BrowseIndex or /count/<view>.json when cold). Every update increments seq so an older async
 * count can never overwrite a newer local or remote count.
 */
import { aggregateProjectsFromChanges, filterChanges, type FilterCriteria } from '@loop/contract/browse';
import { countLabel, filterIssues, filterProjects, filterReviews, type View } from '@loop/contract/viewer';
import { getBrowseIndex, getViewerIndex, warmViewer } from './browse-store.ts';

const ORDER = ['source', 'project', 'outcome', 'claims', 'kind', 'verified', 'sort'];

class FilterCount extends HTMLElement {
  private staged = new Map<string, string>();
  private keep = new Map<string, string>();
  private seq = 0;

  /** `q` is the page's own query, so the panel follows when the page changes around it. */
  static observedAttributes = ['q'];

  attributeChangedCallback() {
    this.seq++;
    this.staged.clear();
    this.keep.clear();
    const q = new URLSearchParams(this.getAttribute('q') ?? '');
    for (const k of ORDER) {
      const v = q.get(k);
      if (v) (k === 'sort' ? this.keep : this.staged).set(k, v);
    }
    const search = this.querySelector<HTMLInputElement>('.proj-search');
    if (search) search.value = '';
  }

  connectedCallback() {
    this.addEventListener('click', this.onClick);
    this.addEventListener('input', this.onSearch);
  }

  disconnectedCallback() {
    this.removeEventListener('click', this.onClick);
    this.removeEventListener('input', this.onSearch);
  }

  private onSearch = (e: Event) => {
    const t = (e.target as HTMLInputElement).value.trim().toLowerCase();
    const list = this.querySelector<HTMLElement>('.proj-list');
    if (!list) return;
    list.style.minHeight ||= `${list.offsetHeight}px`; // fewer matches don't pull up the groups below
    list.querySelectorAll<HTMLElement>('.opt').forEach((o) => {
      o.hidden = !!t && !(o.dataset.name ?? '').includes(t);
    });
  };

  private query(over?: Map<string, string>): string {
    const m = over ?? this.staged;
    const p = new URLSearchParams();
    for (const k of ORDER) {
      const v = m.get(k) ?? this.keep.get(k);
      if (v) p.set(k, v);
    }
    const s = p.toString();
    return s ? `?${s}` : '';
  }

  private onClick = (e: MouseEvent) => {
    const a = (e.target as Element).closest('a');
    if (!a || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    if (a.classList.contains('opt')) {
      e.preventDefault();
      const k = a.dataset.k!;
      const v = a.dataset.v!;
      if (this.staged.get(k) === v) this.staged.delete(k);
      else this.staged.set(k, v);
      this.update();
    } else if (a.classList.contains('fp-clear')) {
      e.preventDefault();
      this.staged.clear();
      this.update();
    } else if (a.classList.contains('fp-show')) {
      const panel = this.querySelector<HTMLElement>('#filters');
      if (panel && typeof panel.hidePopover === 'function') {
        try {
          panel.hidePopover();
        } catch {
          // ignore if already closed
        }
      }
    }
  };

  private computeLocalCount(view: View): number | null {
    const vIdx = getViewerIndex();
    const f = {
      source: this.staged.get('source'),
      project: this.staged.get('project'),
      outcome: this.staged.get('outcome'),
      claims: this.staged.get('claims'),
      kind: this.staged.get('kind'),
      verified: this.staged.get('verified'),
    };
    if (vIdx) {
      if (view === 'proofs') return filterReviews(vIdx.doc.changes, f, vIdx.doc.meta).length;
      if (view === 'projects') return filterProjects(vIdx.doc.projects, f, vIdx.doc.changes, vIdx.doc.meta).length;
      if (view === 'issues') return filterIssues(vIdx.doc.regressions.rows, f, vIdx.doc.meta).length;
    }
    const bIdx = getBrowseIndex();
    if (!bIdx) return null;
    const criteria: FilterCriteria = {
      source: f.source,
      project: f.project,
      outcome: f.outcome,
      claims: f.claims,
      verified: f.verified,
    };
    if (view === 'proofs') {
      return filterChanges(bIdx.doc.changes, criteria, bIdx.doc.periods).length;
    }
    if (view === 'projects') {
      const subset = filterChanges(
        bIdx.doc.changes,
        { source: criteria.source, claims: criteria.claims, verified: criteria.verified },
        bIdx.doc.periods,
      );
      return aggregateProjectsFromChanges(subset).length;
    }
    return null;
  }

  private update() {
    // A local result must also invalidate an older in-flight count.
    const n = ++this.seq;
    const base = this.getAttribute('base') ?? location.pathname;
    const view = (this.getAttribute('view') ?? 'proofs') as View;
    this.querySelectorAll<HTMLAnchorElement>('a.opt').forEach((o) => {
      const k = o.dataset.k!;
      const v = o.dataset.v!;
      const on = this.staged.get(k) === v;
      o.toggleAttribute('aria-current', on);
      if (on) o.setAttribute('aria-current', 'true');
      const next = new Map(this.staged);
      if (on) next.delete(k);
      else next.set(k, v);
      o.href = base + this.query(next);
    });
    const show = this.querySelector<HTMLAnchorElement>('.fp-show');
    const q = this.query();
    if (show) show.href = base + q;

    const countEl = this.querySelector('[data-count]');
    const local = this.computeLocalCount(view);
    if (local !== null && countEl) {
      countEl.removeAttribute('aria-busy');
      countEl.textContent = countLabel(view, local);
      return;
    }

    // Warm viewer on intent while falling back to the sequenced count endpoint.
    void warmViewer(true);
    countEl?.setAttribute('aria-busy', 'true');
    fetch(`/count/${view}.json${q}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((j: { label: string } | null) => {
        if (j && countEl && n === this.seq) countEl.textContent = j.label;
      })
      .catch(() => {})
      .finally(() => {
        if (n === this.seq) countEl?.removeAttribute('aria-busy');
      });
  }
}

if (!customElements.get('filter-count')) customElements.define('filter-count', FilterCount);
