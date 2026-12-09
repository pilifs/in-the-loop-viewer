/**
 * <filter-count view="proofs" base="/proofs"> around the filter panel.
 *
 * Without JavaScript every option is a link that applies at once. With it, options toggle staged
 * choices: the links, the pressed states and "Show N changes" follow, and the count comes from
 * /count/<view>.json with the same canonical query (cached like any page). The project list gets a
 * search box.
 */
const ORDER = ['source', 'project', 'outcome', 'kind', 'verified', 'sort'];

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
        this.querySelectorAll<HTMLElement>('.proj-list .opt').forEach((o) => (o.hidden = !!t && !(o.dataset.name ?? '').includes(t)));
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
    if (!a || e.metaKey || e.ctrlKey || e.shiftKey) return;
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

  private update() {
    const base = this.getAttribute('base') ?? location.pathname;
    this.querySelectorAll<HTMLAnchorElement>('a.opt').forEach((o) => {
      const k = o.dataset.k!;
      const v = o.dataset.v!;
      const on = this.staged.get(k) === v;
      // Links: the chosen option is aria-current (aria-pressed is for buttons).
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
    const n = ++this.seq;
    fetch(`/count/${this.getAttribute('view')}.json${q}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((j: { label: string } | null) => {
        const c = this.querySelector('[data-count]');
        if (j && c && n === this.seq) c.textContent = j.label;
      })
      .catch(() => {});
  }
}

if (!customElements.get('filter-count')) customElements.define('filter-count', FilterCount);
