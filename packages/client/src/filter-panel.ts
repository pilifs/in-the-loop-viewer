/**
 * <filter-panel view="proofs" q="?outcome=refuted"> around the filter panel.
 *
 * Every option is a link, so it works without JavaScript. In the app, choosing one changes the list at
 * once and the panel stays open beside it. Where links load whole pages (older browsers, data saver),
 * choices gather here instead, with their counts, until "Show" is pressed.
 */
import { canonicalPath } from '@loop/contract/canonical';
import { FILTER_KEYS, filterGroups, readFilters, VIEW_PATH, type View } from '@loop/contract/viewer';
import { getViewerIndex, warmViewer } from './browse-store.ts';
import { quoted } from './screens/empty.ts';
import { filterPanelBody } from './screens/filters.ts';
import { updateInPlace } from './update-in-place.ts';
import { viewerNav } from './viewer-nav.ts';

class FilterPanel extends HTMLElement {
  /** The choices so far. Ahead of the page while it catches up, so quick clicks add up. */
  private chosen = new URLSearchParams();
  private next = 0;

  static observedAttributes = ['q'];

  /** The page has changed around the panel. Its options follow in the same update, so the search is applied after them. */
  attributeChangedCallback() {
    this.follow();
    queueMicrotask(this.search);
  }

  connectedCallback() {
    this.addEventListener('click', this.onClick);
    this.addEventListener('input', this.search);
    this.addEventListener('toggle', this.onToggle, true);
  }

  disconnectedCallback() {
    this.removeEventListener('click', this.onClick);
    this.removeEventListener('input', this.search);
    this.removeEventListener('toggle', this.onToggle, true);
  }

  private follow(): void {
    this.chosen = new URLSearchParams(this.getAttribute('q') ?? '');
    this.chosen.delete('show');
  }

  private get view(): View {
    return this.getAttribute('view') as View;
  }

  private get url(): string {
    return canonicalPath(new URL(`${VIEW_PATH[this.view]}?${this.chosen}`, location.origin));
  }

  private onClick = (e: MouseEvent) => {
    const a = (e.target as Element).closest('a');
    if (!a?.hasAttribute('href') || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    if (a.matches('.fp-show')) {
      if (!viewerNav.changesInPlace()) return;
      e.preventDefault(); // the list already shows it
      return this.querySelector<HTMLElement>('#filters')!.hidePopover();
    }
    if (a.matches('.opt')) {
      const { k, part } = a.dataset;
      if (this.chosen.get(k!) === part) this.chosen.delete(k!);
      else this.chosen.set(k!, part!);
    } else for (const k of FILTER_KEYS) this.chosen.delete(k);
    e.preventDefault();
    this.mark();
    if (!viewerNav.changesInPlace()) {
      this.dataset.gathering = '';
      return void this.draw();
    }
    // The choice shows first and the list follows, so a slow phone answers at once and quick clicks become one change.
    cancelAnimationFrame(this.next);
    this.next = requestAnimationFrame(() => setTimeout(() => viewerNav.adjust(this.url)));
  };

  private mark(): void {
    for (const o of this.querySelectorAll<HTMLElement>('.opt')) {
      if (this.chosen.get(o.dataset.k!) === o.dataset.part) o.setAttribute('aria-current', 'true');
      else o.removeAttribute('aria-current');
    }
  }

  /** Show what the gathered choices would give. */
  private async draw(): Promise<void> {
    const { url } = this;
    this.querySelector('.fp-show')!.setAttribute('href', url);
    const idx = await warmViewer(true);
    if (!idx || url !== this.url) return;
    updateInPlace(this, filterPanelBody(this.view, new URL(url, location.origin), idx.doc, idx.t));
    this.search();
  }

  private search = () => {
    const term = this.querySelector<HTMLInputElement>('.proj-search')?.value.trim().toLowerCase();
    let found = 0;
    for (const o of this.querySelectorAll<HTMLElement>('.proj-list .opt')) {
      o.hidden = Boolean(term) && !o.dataset.find!.includes(term!);
      if (!o.hidden) found++;
    }
    const none = this.querySelector<HTMLElement>('.proj-list .none');
    if (!none) return;
    none.hidden = !term || found > 0;
    if (!none.hidden) none.innerHTML = this.whyNone(term!);
  };

  /** The other filters may be what hides it. */
  private whyNone(term: string): string {
    const idx = getViewerIndex();
    const projects = idx ? filterGroups(this.view, readFilters(new URL(this.url, location.origin)), idx.doc).find((g) => g.key === 'project')?.options ?? [] : [];
    const hidden = projects.filter((o) => !o.count && `${o.label} ${o.owner ?? ''}`.toLowerCase().includes(term));
    if (!hidden.length) return `No project matches ${quoted(term)}.`;
    return `Your other filters hide ${hidden.length === 1 ? quoted(hidden[0]!.label) : `${hidden.length} projects that match`}.`;
  }

  private onToggle = (e: Event) => {
    const list = this.querySelector<HTMLElement>('.proj-list');
    if ((e as ToggleEvent).newState === 'open') {
      const on = list?.querySelector<HTMLElement>('[aria-current]');
      if (on) list!.scrollTop = on.offsetTop - (list!.clientHeight - on.offsetHeight) / 2;
      return;
    }
    const search = this.querySelector<HTMLInputElement>('.proj-search');
    if (search) search.value = '';
    this.search();
    if (this.dataset.gathering === undefined) return;
    delete this.dataset.gathering; // closed without "Show": back to what the page has
    this.follow();
    this.mark();
    void this.draw();
  };
}

if (!customElements.get('filter-panel')) customElements.define('filter-panel', FilterPanel);
