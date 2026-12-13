/**
 * <filter-count view="proofs" base="/proofs"> around the filter panel.
 *
 * Without JS every option is a direct link. With JS, options stage choices and update "Show N changes":
 * when the warmed browse index is ready, counts compute locally in memory (zero network requests);
 * otherwise falls back to /count/<view>.json with sequenced fetch guards.
 */
import { aggregateProjectsFromChanges, filterChanges, type FilterCriteria } from '@loop/contract/browse';
import { getBrowseIndex, warmBrowse } from './browse-store.ts';

const ORDER = ['source', 'project', 'outcome', 'claims', 'kind', 'verified', 'sort'];

function localCountLabel(view: string, n: number): string {
  const noun = view === 'proofs' ? ['change', 'changes'] : view === 'projects' ? ['project', 'projects'] : ['finding', 'findings'];
  return `${n.toLocaleString('en-US')} ${n === 1 ? noun[0] : noun[1]}`;
}

class FilterCount extends HTMLElement {
  private staged = new Map<string, string>();
  private keep = new Map<string, string>();
  private seq = 0;

  connectedCallback() {
    const q = new URLSearchParams(location.search);
    for (const k of ORDER) {
      const v = q.get(k);
      if (v) (k === 'sort' ? this.keep : this.staged).set(k, v);
    }
    this.addEventListener('click', this.onClick);
    const search = this.querySelector<HTMLInputElement>('.proj-search');
    if (search) {
      search.hidden = false;
      search.addEventListener('input', () => {
        const t = search.value.trim().toLowerCase();
        this.querySelectorAll<HTMLElement>('.proj-list .opt').forEach((o) => {
          o.hidden = !!t && !(o.dataset.name ?? '').includes(t);
        });
      });
    }
  }

  disconnectedCallback() {
    this.removeEventListener('click', this.onClick);
  }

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
    }
  };

  private computeLocalCount(view: string): number | null {
    const idx = getBrowseIndex();
    if (!idx) return null;
    const criteria: FilterCriteria = {
      source: this.staged.get('source'),
      project: this.staged.get('project'),
      outcome: this.staged.get('outcome'),
      claims: this.staged.get('claims'),
      verified: this.staged.get('verified'),
    };
    if (view === 'proofs') {
      return filterChanges(idx.doc.changes, criteria, idx.doc.periods).length;
    }
    if (view === 'projects') {
      const subset = filterChanges(
        idx.doc.changes,
        { source: criteria.source, claims: criteria.claims, verified: criteria.verified },
        idx.doc.periods,
      );
      return aggregateProjectsFromChanges(subset).length;
    }
    return null;
  }

  private update() {
    const base = this.getAttribute('base') ?? location.pathname;
    const view = this.getAttribute('view') ?? 'proofs';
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
      countEl.textContent = localCountLabel(view, local);
      return;
    }

    // Warm browse on intent while falling back to the sequenced count endpoint.
    void warmBrowse(true);
    const n = ++this.seq;
    fetch(`/count/${view}.json${q}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((j: { label: string } | null) => {
        if (j && countEl && n === this.seq) countEl.textContent = j.label;
      })
      .catch(() => {});
  }
}

if (!customElements.get('filter-count')) customElements.define('filter-count', FilterCount);
