/**
 * <proof-explorer> light-DOM custom element:
 *  - Schedules one low-priority warm fetch of the pinned snapshot's public BrowseDoc.
 *  - Provides immediate desktop hover (~140 ms) and keyboard focus previews + SVG matrix highlighting.
 *  - Provides touch/phone two-tap bottom-sheet previews on ambiguous metric tiles while explicit links
 *    open directly.
 *  - Opens proof lists, project lists, and individual change records in a slide-over desktop drawer
 *    (or full phone sheet) directly from memory with real URL/title history sync, search, 20-row
 *    pagination, focus management, and full native link fallbacks.
 */
import {
  aggregateProjectsFromChanges,
  filterChanges,
  matchedClaimsCount,
  outcomeFilterToKey,
  outcomeKeyToFilter,
  periodToVerified,
  totalClaims,
  type BrowseChange,
  type OutcomeKey,
  type Period,
} from '@loop/contract/browse';
import { getBrowseIndex, isBrowseUnavailable, scheduleAutoWarm, warmBrowse, type BrowseIndex } from './browse-store.ts';

type DrawerView =
  | { kind: 'peek'; title: string; body: string; cta: string; href: string; targetView?: DrawerView }
  | { kind: 'list'; mode: 'outcome' | 'claims' | 'changes' | 'pulls' | 'project'; outcome?: string; project?: string; source?: string; period: Period; q: string; limit: number; scrollTop: number; url: string; title: string }
  | { kind: 'projects'; source?: string; period: Period; q: string; limit: number; scrollTop: number; url: string; title: string }
  | { kind: 'change'; key: string; outcome?: string; scrollTop: number; url: string; title: string }
  | { kind: 'step'; index: number; changeKey: string; scrollTop: number; url: string; title: string };

const OUTCOME_META: Record<OutcomeKey, { label: string; filter: string; color: string; desc: string }> = {
  established: {
    label: 'Established',
    filter: 'formal',
    color: 'var(--est)',
    desc: 'The claim holds for every input within its stated bounds.',
  },
  observed: {
    label: 'Observed',
    filter: 'observed',
    color: 'var(--obs)',
    desc: 'What the original JVM did on recorded inputs. Other inputs may behave differently.',
  },
  refuted: {
    label: 'Refuted',
    filter: 'refuted',
    color: 'var(--ref)',
    desc: 'A concrete input contradicted the claim. A refutation can reflect intentional behaviour.',
  },
  open: {
    label: 'Left open',
    filter: 'open',
    color: 'var(--open)',
    desc: 'The checker could not decide the claim; it never counts as a pass.',
  },
};

const esc = (t: unknown) =>
  String(t ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

const fmt = (n: number) => Math.round(n).toLocaleString('en-US');

const shortRev = (rev: string | null) => (rev ? rev.slice(0, 7) : '—');

class ProofExplorer extends HTMLElement {
  private hint: HTMLElement | null = null;
  private dialog: HTMLDialogElement | null = null;
  private modality: 'mouse' | 'touch' | 'pen' | 'keyboard' = 'mouse';
  private hoverTimer = 0;
  private activeHover: HTMLElement | null = null;
  private activeMark: string | null = null;
  private previousFocus: HTMLElement | null = null;
  private originUrl = '';
  private originTitle = '';
  private stack: DrawerView[] = [];
  private currentView: DrawerView | null = null;
  private hintHovered = false;

  connectedCallback() {
    this.hint = this.querySelector('#proof-hint');
    this.dialog = this.querySelector('#proof-dialog');
    if (!this.hint || !this.dialog) return;

    scheduleAutoWarm();

    document.addEventListener('pointerdown', this.onPointerDown, true);
    document.addEventListener('keydown', this.onKeyDown);
    document.addEventListener('pointerover', this.onPointerOver);
    document.addEventListener('pointermove', this.onPointerMove);
    document.addEventListener('pointerout', this.onPointerOut);
    document.addEventListener('focusin', this.onFocusIn);
    document.addEventListener('focusout', this.onFocusOut);
    document.addEventListener('click', this.onDocumentClick);
    window.addEventListener('scroll', this.hideHint, { passive: true });
    window.addEventListener('resize', this.hideHint);
    window.addEventListener('popstate', this.onPopState);

    this.hint.addEventListener('pointerenter', () => {
      this.hintHovered = true;
    });
    this.hint.addEventListener('pointerleave', () => {
      this.hintHovered = false;
      this.hideHint();
    });

    this.dialog.addEventListener('cancel', (e) => {
      e.preventDefault();
      this.closeDrawer(true);
    });
    this.dialog.addEventListener('click', this.onDialogClick);
    this.dialog.addEventListener('input', this.onDialogInput);
  }

  disconnectedCallback() {
    document.removeEventListener('pointerdown', this.onPointerDown, true);
    document.removeEventListener('keydown', this.onKeyDown);
    document.removeEventListener('pointerover', this.onPointerOver);
    document.removeEventListener('pointermove', this.onPointerMove);
    document.removeEventListener('pointerout', this.onPointerOut);
    document.removeEventListener('focusin', this.onFocusIn);
    document.removeEventListener('focusout', this.onFocusOut);
    document.removeEventListener('click', this.onDocumentClick);
    window.removeEventListener('scroll', this.hideHint);
    window.removeEventListener('resize', this.hideHint);
    window.removeEventListener('popstate', this.onPopState);
  }

  private isSmall(): boolean {
    return window.matchMedia('(max-width: 759px)').matches;
  }

  private onPointerDown = (e: PointerEvent) => {
    const t = e.pointerType;
    this.modality = t === 'touch' ? 'touch' : t === 'pen' ? 'pen' : 'mouse';
  };

  private onKeyDown = (e: KeyboardEvent) => {
    this.modality = 'keyboard';
    if (e.key === 'Escape') this.hideHint();
  };

  private markAt(e: PointerEvent | MouseEvent): OutcomeKey | null {
    const mat = (e.target as Element | null)?.closest<SVGSVGElement>('.claim-matrix');
    if (!mat) return null;
    const rows = Number(mat.dataset.rows || '18');
    const cols = Number(mat.dataset.cols || '112');
    const countsRaw = mat.dataset.counts || '';
    if (!rows || !cols || !countsRaw) return null;
    const rect = mat.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const col = Math.max(0, Math.min(cols - 1, Math.floor(((e.clientX - rect.left) / rect.width) * cols)));
    const row = Math.max(0, Math.min(rows - 1, Math.floor(((e.clientY - rect.top) / rect.height) * rows)));
    let idx = col * rows + row;
    for (const part of countsRaw.split(',')) {
      const [k, nStr] = part.split(':');
      const n = Number(nStr);
      if (idx < n) return k as OutcomeKey;
      idx -= n;
    }
    return null;
  }

  private highlightOutcome(key: string | null) {
    document.querySelectorAll<HTMLElement>('.out-tile.illuminated').forEach((el) => el.classList.remove('illuminated'));
    document.querySelectorAll<SVGElement>('.claim-matrix [data-mark]').forEach((g) => {
      g.style.opacity = !key || g.dataset.mark === key ? '1' : '0.2';
    });
    if (key) {
      document.querySelector<HTMLElement>(`.out-tile[data-outcome-key="${key}"]`)?.classList.add('illuminated');
    }
  }

  private showHint(el: HTMLElement, title: string, body: string, instant: boolean, highlightKey: string | null) {
    if (!this.hint || this.dialog?.open || this.isSmall() || this.modality === 'touch') return;
    clearTimeout(this.hoverTimer);
    this.activeHover = el;
    this.activeMark = highlightKey;
    this.highlightOutcome(highlightKey);

    const reveal = () => {
      if (!this.hint || !this.activeHover) return;
      this.hint.innerHTML = `<b>${esc(title)}</b>${esc(body)}`;
      this.hint.setAttribute('aria-hidden', 'false');
      el.setAttribute('aria-describedby', 'proof-hint');
      const r = el.getBoundingClientRect();
      const w = this.hint.offsetWidth || 280;
      const h = this.hint.offsetHeight || 72;
      const x = Math.round(Math.max(12, Math.min(window.innerWidth - w - 12, r.left + (r.width - w) / 2)));
      let y = Math.round(r.bottom + 10);
      if (el.classList.contains('plot-link') && highlightKey) {
        y = Math.round(r.top - h - 10);
      }
      if (y + h > window.innerHeight - 10) y = Math.max(12, Math.round(r.top - h - 10));
      this.hint.style.left = `${x}px`;
      this.hint.style.top = `${y}px`;
      this.hint.classList.add('show');
    };

    if (instant) reveal();
    else this.hoverTimer = window.setTimeout(reveal, 140);
  }

  private hideHint = () => {
    clearTimeout(this.hoverTimer);
    if (this.activeHover) this.activeHover.removeAttribute('aria-describedby');
    this.activeHover = null;
    this.activeMark = null;
    this.highlightOutcome(null);
    if (this.hint) {
      this.hint.classList.remove('show');
      this.hint.setAttribute('aria-hidden', 'true');
    }
  };

  private onPointerOver = (e: PointerEvent) => {
    if (e.pointerType !== 'mouse') return;
    this.modality = 'mouse';
    const el = (e.target as Element | null)?.closest<HTMLElement>('[data-hint-title], [data-explore], [data-explore-change], [data-explore-step]');
    if (!el) return;
    // Deliberate intent: begin warming the browse document if not yet started.
    void warmBrowse(true);
    if (el.dataset.hintTitle && el !== this.activeHover) {
      const key = el.dataset.outcomeKey ?? null;
      this.showHint(el, el.dataset.hintTitle, el.dataset.hintBody || '', false, key);
    }
  };

  private onPointerMove = (e: PointerEvent) => {
    if (e.pointerType !== 'mouse' || this.isSmall() || this.dialog?.open) return;
    const plot = (e.target as Element | null)?.closest<HTMLElement>('.plot-link');
    if (!plot) return;
    const mark = this.markAt(e);
    const nextMark = mark ?? 'claims';
    if (nextMark === this.activeMark && this.activeHover === plot) return;
    if (mark) {
      const tile = document.querySelector<HTMLElement>(`.out-tile[data-outcome-key="${mark}"]`);
      const title = tile?.dataset.hintTitle || OUTCOME_META[mark].label;
      const body = tile?.dataset.hintBody || OUTCOME_META[mark].desc;
      this.showHint(plot, title, body, false, mark);
    } else if (plot.dataset.hintTitle) {
      this.showHint(plot, plot.dataset.hintTitle, plot.dataset.hintBody || '', false, null);
      this.activeMark = 'claims';
    }
  };

  private onPointerOut = (e: PointerEvent) => {
    if (!this.activeHover) return;
    const next = e.relatedTarget as Node | null;
    if (next && (this.activeHover.contains(next) || this.hint?.contains(next))) return;
    window.setTimeout(() => {
      if (!this.hintHovered) this.hideHint();
    }, 30);
  };

  private onFocusIn = (e: FocusEvent) => {
    const el = (e.target as Element | null)?.closest<HTMLElement>('[data-hint-title], [data-explore], [data-explore-change]');
    if (!el) return;
    void warmBrowse(true);
    if (this.modality === 'keyboard' && el.dataset.hintTitle) {
      this.showHint(el, el.dataset.hintTitle, el.dataset.hintBody || '', true, el.dataset.outcomeKey ?? null);
    }
  };

  private onFocusOut = () => {
    this.hideHint();
  };

  private buildViewFromTrigger(el: HTMLAnchorElement, clickEvent: MouseEvent): DrawerView | null {
    const period = ((el.dataset.period as Period) || (document.querySelector<HTMLElement>('[data-home-period]')?.dataset.homePeriod as Period) || 'all');
    const verified = periodToVerified(period);
    const qPrefix = (params: Record<string, string | undefined>) => {
      const sp = new URLSearchParams();
      for (const [k, v] of Object.entries(params)) if (v) sp.set(k, v);
      const s = sp.toString();
      return s ? `?${s}` : '';
    };

    // Clicking a specific outcome region on the SVG claim matrix opens that outcome directly.
    if (el.classList.contains('plot-link') && clickEvent.detail > 0) {
      const mark = this.markAt(clickEvent);
      if (mark) {
        const filter = outcomeKeyToFilter(mark);
        const url = `/proofs${qPrefix({ outcome: filter, verified: verified ?? undefined })}`;
        return {
          kind: 'list',
          mode: 'outcome',
          outcome: filter,
          period,
          q: '',
          limit: 20,
          scrollTop: 0,
          url,
          title: `${OUTCOME_META[mark].label} claims · in-the-loop`,
        };
      }
    }

    if (el.dataset.exploreStep !== undefined && el.dataset.exploreChange) {
      const idx = Number(el.dataset.exploreStep);
      return {
        kind: 'step',
        index: Number.isFinite(idx) ? idx : 0,
        changeKey: el.dataset.exploreChange,
        scrollTop: 0,
        url: el.getAttribute('href') || `/proofs/changes/${el.dataset.exploreChange}`,
        title: `Assessment step · in-the-loop`,
      };
    }

    if (el.dataset.exploreChange) {
      const key = el.dataset.exploreChange;
      const outcome = el.dataset.exploreOutcome || undefined;
      return {
        kind: 'change',
        key,
        outcome,
        scrollTop: 0,
        url: el.getAttribute('href') || `/proofs/changes/${key}`,
        title: `Proof record · in-the-loop`,
      };
    }

    const mode = el.dataset.explore;
    if (!mode) return null;

    if (mode === 'outcome') {
      const filter = el.dataset.outcomeFilter || 'formal';
      const ok = outcomeFilterToKey(filter) || 'established';
      return {
        kind: 'list',
        mode: 'outcome',
        outcome: filter,
        period,
        q: '',
        limit: 20,
        scrollTop: 0,
        url: el.getAttribute('href') || `/proofs?outcome=${filter}`,
        title: `${OUTCOME_META[ok].label} claims · in-the-loop`,
      };
    }
    if (mode === 'claims') {
      return {
        kind: 'list',
        mode: 'claims',
        period,
        q: '',
        limit: 20,
        scrollTop: 0,
        url: el.getAttribute('href') || '/proofs?claims=any',
        title: 'Claims examined · in-the-loop',
      };
    }
    if (mode === 'changes') {
      return {
        kind: 'list',
        mode: 'changes',
        period,
        q: '',
        limit: 20,
        scrollTop: 0,
        url: el.getAttribute('href') || '/proofs',
        title: 'Changes reviewed · in-the-loop',
      };
    }
    if (mode === 'pulls') {
      return {
        kind: 'list',
        mode: 'pulls',
        source: 'pull-requests',
        period,
        q: '',
        limit: 20,
        scrollTop: 0,
        url: el.getAttribute('href') || '/proofs?source=pull-requests',
        title: 'Pull requests · in-the-loop',
      };
    }
    if (mode === 'projects') {
      return {
        kind: 'projects',
        source: 'pull-requests',
        period,
        q: '',
        limit: 20,
        scrollTop: 0,
        url: el.getAttribute('href') || '/proofs/projects?source=pull-requests',
        title: 'Java projects · in-the-loop',
      };
    }
    return null;
  }

  private onDocumentClick = (e: MouseEvent) => {
    // Preserve middle-click, modifier keys, new tabs, and inside-dialog clicks.
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (this.dialog?.open && this.dialog.contains(e.target as Node)) return;

    const a = (e.target as Element | null)?.closest<HTMLAnchorElement>('a');
    if (!a) return;

    const wantPeek =
      a.dataset.peek === 'true' &&
      a.dataset.hintTitle &&
      e.detail !== 0 &&
      (this.modality === 'touch' || this.modality === 'pen' || this.isSmall());

    const targetView = this.buildViewFromTrigger(a, e);

    // Touch/phone two-tap preview on ambiguous metric tiles.
    if (wantPeek) {
      e.preventDefault();
      void warmBrowse(true);
      this.openView(
        {
          kind: 'peek',
          title: a.dataset.hintTitle!,
          body: a.dataset.hintBody || '',
          cta: a.dataset.peekCta || 'View details',
          href: a.getAttribute('href') || '/proofs',
          targetView: !isBrowseUnavailable() && targetView ? targetView : undefined,
        },
        false,
        a,
      );
      return;
    }

    if (!targetView) return;
    // If browse previously failed/offline, fall back cleanly to native server link navigation!
    if (isBrowseUnavailable() && !getBrowseIndex()) return;

    e.preventDefault();
    this.openView(targetView, true, a);
  };

  private openView(view: DrawerView, pushHistory: boolean, trigger?: HTMLElement) {
    if (!this.dialog) return;
    this.hideHint();
    const wasOpen = this.dialog.open;
    if (!wasOpen) {
      this.previousFocus = (trigger ?? (document.activeElement as HTMLElement | null)) || null;
      this.originUrl = location.pathname + location.search + location.hash;
      this.originTitle = document.title;
      this.stack = [];
    } else if (this.currentView && this.currentView.kind !== 'peek' && pushHistory) {
      this.currentView.scrollTop = this.dialog.scrollTop;
      this.stack.push(this.currentView);
    }

    this.currentView = view;
    this.dialog.classList.toggle('peek', view.kind === 'peek');

    if (pushHistory && view.kind !== 'peek') {
      history.pushState({ loopDrawer: view, depth: this.stack.length + 1 }, '', view.url);
      document.title = view.title;
    }

    this.renderCurrent();
    if (!wasOpen) this.dialog.showModal();
    this.dialog.scrollTop = view.kind === 'peek' ? 0 : view.scrollTop;
    this.dialog.querySelector<HTMLElement>('[data-ed-close]')?.focus({ preventScroll: true });

    if (view.kind !== 'peek' && !getBrowseIndex()) {
      void warmBrowse(true).then((idx) => {
        if (!this.dialog?.open || !this.currentView || this.currentView.kind === 'peek') return;
        if (!idx) {
          // Graceful fallback: browse unavailable -> offer native link directly.
          this.renderCurrent();
          return;
        }
        this.renderCurrent();
      });
    }
  }

  private closeDrawer(syncHistory: boolean) {
    if (!this.dialog?.open) return;
    this.dialog.close();
    this.currentView = null;
    this.stack = [];
    if (syncHistory && this.originUrl && location.pathname + location.search + location.hash !== this.originUrl) {
      history.replaceState(null, '', this.originUrl);
      document.title = this.originTitle;
    }
    this.previousFocus?.focus({ preventScroll: true });
    this.previousFocus = null;
  }

  private onPopState = (e: PopStateEvent) => {
    const state = e.state as { loopDrawer?: DrawerView } | null;
    if (state?.loopDrawer && this.dialog) {
      this.currentView = state.loopDrawer;
      this.dialog.classList.toggle('peek', false);
      this.renderCurrent();
      if (!this.dialog.open) this.dialog.showModal();
      this.dialog.scrollTop = state.loopDrawer.kind === 'peek' ? 0 : state.loopDrawer.scrollTop;
      document.title = state.loopDrawer.kind === 'peek' ? this.originTitle : state.loopDrawer.title;
      return;
    }
    if (this.dialog?.open) {
      this.closeDrawer(false);
      document.title = this.originTitle || document.title;
    }
  };

  private onDialogInput = (e: Event) => {
    const input = e.target as HTMLInputElement;
    if (input.type !== 'search' || !this.currentView) return;
    if (this.currentView.kind === 'list' || this.currentView.kind === 'projects') {
      this.currentView.q = input.value;
      this.currentView.limit = 20;
      const results = this.dialog?.querySelector('.ed-results');
      const idx = getBrowseIndex();
      if (results && idx) {
        results.innerHTML =
          this.currentView.kind === 'projects'
            ? this.renderProjectsResults(idx, this.currentView)
            : this.renderListResults(idx, this.currentView);
      }
    }
  };

  private onDialogClick = (e: MouseEvent) => {
    if (!this.dialog || !this.currentView) return;
    // Backdrop click
    if (e.target === this.dialog) {
      const r = this.dialog.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) {
        this.closeDrawer(true);
        return;
      }
    }

    const btn = (e.target as Element | null)?.closest<HTMLElement>('[data-ed-action], a[data-ed-nav]');
    if (!btn) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;

    const action = btn.dataset.edAction;
    if (action === 'close') {
      e.preventDefault();
      this.closeDrawer(true);
      return;
    }
    if (action === 'back') {
      e.preventDefault();
      const prev = this.stack.pop();
      if (prev) {
        this.currentView = prev;
        this.dialog.classList.toggle('peek', prev.kind === 'peek');
        if (prev.kind !== 'peek') {
          history.replaceState({ loopDrawer: prev }, '', prev.url);
          document.title = prev.title;
        }
        this.renderCurrent();
        this.dialog.scrollTop = prev.kind === 'peek' ? 0 : prev.scrollTop;
      } else {
        this.closeDrawer(true);
      }
      return;
    }
    if (action === 'expand-peek' && this.currentView.kind === 'peek') {
      if (this.currentView.targetView && !isBrowseUnavailable()) {
        e.preventDefault();
        this.openView(this.currentView.targetView, true);
      }
      return;
    }
    if (action === 'more' && (this.currentView.kind === 'list' || this.currentView.kind === 'projects')) {
      e.preventDefault();
      const y = this.dialog.scrollTop;
      const prevLimit = this.currentView.limit;
      this.currentView.limit += 20;
      const idx = getBrowseIndex();
      const results = this.dialog.querySelector('.ed-results');
      if (idx && results) {
        results.innerHTML =
          this.currentView.kind === 'projects'
            ? this.renderProjectsResults(idx, this.currentView)
            : this.renderListResults(idx, this.currentView);
        this.dialog.scrollTop = y;
        results.querySelectorAll<HTMLElement>('.ed-row')[prevLimit]?.focus({ preventScroll: true });
      }
      return;
    }

    const nav = btn.dataset.edNav;
    if (!nav) return;
    e.preventDefault();
    const period = this.currentView.kind === 'list' || this.currentView.kind === 'projects' ? this.currentView.period : 'all';

    if (nav === 'change') {
      const key = btn.dataset.key!;
      const outcome = btn.dataset.outcome || undefined;
      const href = btn.getAttribute('href') || `/proofs/changes/${key}`;
      const ch = getBrowseIndex()?.byKey.get(key);
      this.openView(
        {
          kind: 'change',
          key,
          outcome,
          scrollTop: 0,
          url: href,
          title: ch ? `${ch.name} ${ch.ref} · in-the-loop` : 'Proof record · in-the-loop',
        },
        true,
      );
    } else if (nav === 'outcome') {
      const filter = btn.dataset.outcome || 'formal';
      const ok = outcomeFilterToKey(filter) || 'established';
      this.openView(
        {
          kind: 'list',
          mode: 'outcome',
          outcome: filter,
          period,
          q: '',
          limit: 20,
          scrollTop: 0,
          url: btn.getAttribute('href') || `/proofs?outcome=${filter}`,
          title: `${OUTCOME_META[ok].label} claims · in-the-loop`,
        },
        true,
      );
    } else if (nav === 'project') {
      const project = btn.dataset.project!;
      const source = btn.dataset.source || undefined;
      this.openView(
        {
          kind: 'list',
          mode: 'project',
          project,
          source,
          period,
          q: '',
          limit: 20,
          scrollTop: 0,
          url: btn.getAttribute('href') || `/proofs?project=${project}`,
          title: `${project} · in-the-loop`,
        },
        true,
      );
    } else if (nav === 'step') {
      const index = Number(btn.dataset.step || '0');
      const changeKey = btn.dataset.changeKey || '';
      this.openView(
        {
          kind: 'step',
          index,
          changeKey,
          scrollTop: 0,
          url: `/proofs/changes/${changeKey}`,
          title: 'Assessment step · in-the-loop',
        },
        true,
      );
    }
  };

  private renderCurrent() {
    if (!this.dialog || !this.currentView) return;
    const v = this.currentView;
    const headerTitle = v.kind === 'peek' ? 'Preview' : 'in-the-loop';
    const backBtn = this.stack.length
      ? `<button type="button" class="ed-back" data-ed-action="back">‹ Back</button><span class="muted" aria-hidden="true">/</span>`
      : '';
    const closeBtn = `<button type="button" class="icon-btn" data-ed-action="close" data-ed-close aria-label="Close panel"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>`;

    let body = '';
    if (v.kind === 'peek') {
      body = `
        <h2 id="ed-title">${esc(v.title)}</h2>
        <p>${esc(v.body)}</p>
        <div class="ed-actions">
          <a class="btn solid" href="${esc(v.href)}" data-ed-action="expand-peek">${esc(v.cta)}</a>
        </div>
      `;
    } else {
      const idx = getBrowseIndex();
      if (!idx) {
        body = isBrowseUnavailable()
          ? `<h2 id="ed-title">Open full page</h2><p>The background proof index could not be loaded. Open the canonical server page directly.</p><div class="ed-actions"><a class="btn solid" href="${esc(v.url)}">Open page</a></div>`
          : `<h2 id="ed-title">Loading proof record…</h2><p>Finishing the snapshot transfer.</p><div class="ed-actions"><a class="btn" href="${esc(v.url)}">Open full page directly</a></div>`;
      } else if (v.kind === 'list') {
        body = this.renderListBody(idx, v);
      } else if (v.kind === 'projects') {
        body = this.renderProjectsBody(idx, v);
      } else if (v.kind === 'change') {
        body = this.renderChangeBody(idx, v);
      } else if (v.kind === 'step') {
        body = this.renderStepBody(idx, v);
      }
    }

    this.dialog.innerHTML = `<div class="ed-top"><div class="ed-crumbs">${backBtn}<span class="label">${headerTitle}</span></div>${closeBtn}</div><div class="ed-body">${body}</div>`;
  }

  private matchingChanges(idx: BrowseIndex, v: Extract<DrawerView, { kind: 'list' }>): BrowseChange[] {
    const verified = periodToVerified(v.period) ?? undefined;
    return filterChanges(
      idx.doc.changes,
      {
        source: v.mode === 'pulls' ? 'pull-requests' : v.source,
        project: v.mode === 'project' ? v.project : undefined,
        outcome: v.mode === 'outcome' ? v.outcome : undefined,
        claims: v.mode === 'claims' ? 'any' : undefined,
        verified,
        q: v.q,
      },
      idx.doc.periods,
    );
  }

  private renderListResults(idx: BrowseIndex, v: Extract<DrawerView, { kind: 'list' }>): string {
    const rows = this.matchingChanges(idx, v);
    const ok = outcomeFilterToKey(v.outcome);
    const matched = ok ? matchedClaimsCount(rows, v.outcome) : null;
    const countText = ok
      ? `${fmt(matched!)} ${ok === 'open' ? 'open' : OUTCOME_META[ok].label.toLowerCase()} claims across ${fmt(rows.length)} ${rows.length === 1 ? 'change' : 'changes'}`
      : `${fmt(rows.length)} ${rows.length === 1 ? 'change' : 'changes'}`;

    const items = rows
      .slice(0, v.limit)
      .map((r) => {
        const n = ok ? (r.outcomes[ok] ?? 0) : totalClaims(r.outcomes);
        const tag = ok ? `${fmt(n)} matched` : `${fmt(n)} ${n === 1 ? 'claim' : 'claims'}`;
        const href = `/proofs/changes/${r.key}`;
        return `<a class="ed-row" href="${esc(href)}" data-ed-nav="change" data-key="${esc(r.key)}">
          <span class="ed-row-top"><b>${esc(r.name)} <span class="ed-row-ref">${esc(r.ref)}</span></b><span class="ed-row-tag">${esc(tag)}</span></span>
          <span class="ed-row-blurb">${esc(r.title)}</span>
        </a>`;
      })
      .join('');

    const more =
      rows.length > v.limit
        ? `<div class="ed-actions"><button type="button" class="btn solid" data-ed-action="more">Show ${Math.min(20, rows.length - v.limit)} more</button></div>`
        : '';
    const empty = rows.length ? '' : '<p>No matching changes. Try another project name or pull request number.</p>';
    return `<div class="ed-count" role="status">${esc(countText)}</div>${items}${more}${empty}`;
  }

  private renderListBody(idx: BrowseIndex, v: Extract<DrawerView, { kind: 'list' }>): string {
    const ok = outcomeFilterToKey(v.outcome);
    const rollup = idx.doc.proofs[v.period] ?? idx.doc.proofs.all;
    let heading = 'Changes reviewed';
    let copy = 'Open-source changes and synthetic examples checked by the factory.';
    if (v.mode === 'outcome' && ok) {
      const n = rollup.outcomes[ok] ?? 0;
      heading = `${fmt(n)} ${ok === 'open' ? 'claims left open' : `${OUTCOME_META[ok].label.toLowerCase()} claims`}`;
      copy = OUTCOME_META[ok].desc;
    } else if (v.mode === 'claims') {
      const tot = totalClaims(rollup.outcomes);
      heading = `${fmt(tot)} claims examined`;
      copy = `Across ${fmt(rollup.withClaims)} claim-bearing changes. ${fmt(rollup.withoutClaims)} further records have no claims yet.`;
    } else if (v.mode === 'pulls') {
      heading = `${fmt(rollup.pullRequests)} pull requests`;
      copy = `Open-source pull requests spanning ${fmt(rollup.projects.pullRequests)} Java projects.`;
    } else if (v.mode === 'project' && v.project) {
      const sample = idx.doc.changes.find((c) => c.project === v.project);
      heading = sample?.name ?? v.project;
      copy = `Changes checked in ${heading}.`;
    } else {
      heading = `${fmt(rollup.changes)} changes reviewed`;
    }

    const outcomeTiles =
      v.mode === 'changes' || v.mode === 'claims'
        ? `<div class="ed-grid">${(['established', 'observed', 'refuted', 'open'] as const)
            .map((k) => {
              const m = OUTCOME_META[k];
              return `<a class="ed-tile" href="/proofs?outcome=${m.filter}" style="--key:${m.color}" data-ed-nav="outcome" data-outcome="${m.filter}">
                <span class="ed-oname"><span class="swatch"></span>${m.label}</span>
                <b>${fmt(rollup.outcomes[k] ?? 0)}</b>
              </a>`;
            })
            .join('')}</div>`
        : '';

    return `
      <h2 id="ed-title">${esc(heading)}</h2>
      <p>${esc(copy)}</p>
      ${outcomeTiles}
      <label class="ed-search">
        <span class="label">Search changes</span>
        <input type="search" placeholder="Project, PR number or title" value="${esc(v.q)}" />
      </label>
      <div class="ed-results">${this.renderListResults(idx, v)}</div>
      <div class="ed-actions">
        <a class="btn" href="${esc(v.url)}">Open full Proofs page</a>
        <a class="ed-back" href="/issues">Confirmed findings ›</a>
      </div>
    `;
  }

  private renderProjectsResults(idx: BrowseIndex, v: Extract<DrawerView, { kind: 'projects' }>): string {
    const verified = periodToVerified(v.period) ?? undefined;
    const subset = filterChanges(idx.doc.changes, { source: v.source, verified }, idx.doc.periods);
    const projects = aggregateProjectsFromChanges(subset);
    const q = v.q.trim().toLowerCase();
    const filtered = q ? projects.filter((p) => `${p.name} ${p.owner ?? ''}`.toLowerCase().includes(q)) : projects;
    const noun = v.source === 'pull-requests' ? ['PR', 'PRs'] : ['change', 'changes'];

    const items = filtered
      .slice(0, v.limit)
      .map((p) => {
        const sp = new URLSearchParams();
        if (v.source) sp.set('source', v.source);
        sp.set('project', p.key);
        if (verified) sp.set('verified', verified);
        const href = `/proofs?${sp.toString()}`;
        return `<a class="ed-row" href="${esc(href)}" data-ed-nav="project" data-project="${esc(p.key)}" data-source="${esc(v.source || '')}">
          <span class="ed-row-top"><b>${esc(p.name)}</b><span class="ed-row-tag">${fmt(p.changes)} ${p.changes === 1 ? noun[0] : noun[1]}</span></span>
          <span class="ed-row-blurb">${esc(p.owner ?? 'synthetic')} · ${fmt(p.claims)} claims (${fmt(p.outcomes.established ?? 0)} established)</span>
        </a>`;
      })
      .join('');

    const more =
      filtered.length > v.limit
        ? `<div class="ed-actions"><button type="button" class="btn solid" data-ed-action="more">Show ${Math.min(20, filtered.length - v.limit)} more</button></div>`
        : '';
    return `<div class="ed-count" role="status">${fmt(filtered.length)} ${filtered.length === 1 ? 'project' : 'projects'}</div>${items}${more}`;
  }

  private renderProjectsBody(idx: BrowseIndex, v: Extract<DrawerView, { kind: 'projects' }>): string {
    const rollup = idx.doc.proofs[v.period] ?? idx.doc.proofs.all;
    return `
      <h2 id="ed-title">${fmt(rollup.projects.pullRequests)} Java projects</h2>
      <p>Projects represented in these ${fmt(rollup.pullRequests)} open-source pull requests.</p>
      <label class="ed-search">
        <span class="label">Find a project</span>
        <input type="search" placeholder="Project name" value="${esc(v.q)}" />
      </label>
      <div class="ed-results">${this.renderProjectsResults(idx, v)}</div>
      <div class="ed-actions">
        <a class="btn" href="${esc(v.url)}">Open full Projects table</a>
      </div>
    `;
  }

  private renderChangeBody(idx: BrowseIndex, v: Extract<DrawerView, { kind: 'change' }>): string {
    const ch = idx.byKey.get(v.key);
    if (!ch) {
      return `<h2 id="ed-title">Record not found</h2><p>This record is not in the current snapshot.</p><div class="ed-actions"><a class="btn" href="/proofs">Browse all proofs</a></div>`;
    }
    const isFeatured = idx.doc.featured?.changeKey === ch.key;
    const featured = isFeatured ? idx.doc.featured : null;
    const ok = outcomeFilterToKey(v.outcome);
    const total = totalClaims(ch.outcomes);
    const claims = ok ? ch.claims.filter((c) => c.outcome === ok) : ch.claims;
    const canonical = `/proofs/changes/${ch.key}`;

    const claimsHtml = claims
      .map((cl) => {
        const m = OUTCOME_META[cl.outcome];
        const rev = cl.revisions && (cl.revisions.parent || cl.revisions.fix)
          ? ` <span class="ed-row-tag">rev ${shortRev(cl.revisions.parent)}..${shortRev(cl.revisions.fix)}</span>`
          : '';
        const fallback = cl.fromTitle ? ` <span class="ed-row-tag">· example title</span>` : '';
        return `<article class="ed-claim">
          <div class="ed-claim-head">
            <span class="swatch" style="--key:${m.color}"></span>
            <span>${m.label}</span>
            <span class="ed-row-tag">${esc(cl.id)}</span>${rev}${fallback}
          </div>
          <p>${esc(cl.statement)}</p>
        </article>`;
      })
      .join('');

    if (ok) {
      const m = OUTCOME_META[ok];
      return `
        <div class="label">${esc(ch.name)} ${esc(ch.ref)}${ch.date ? ` · ${esc(ch.date)}` : ''}</div>
        <h2 id="ed-title">${fmt(claims.length)} ${ok === 'open' ? (claims.length === 1 ? 'claim left open' : 'claims left open') : `${m.label.toLowerCase()} ${claims.length === 1 ? 'claim' : 'claims'}`}</h2>
        <p>${esc(m.desc)}</p>
        ${claimsHtml || '<p>No matching claims on this change.</p>'}
        <div class="ed-actions">
          <a class="btn solid" href="${esc(ch.href)}" target="_blank" rel="noopener">View evidence on GitHub</a>
          <a class="btn" href="${esc(canonical)}" data-ed-nav="change" data-key="${esc(ch.key)}">All ${fmt(total)} claims</a>
        </div>
        <div class="ed-actions">
          <a class="ed-back" href="/proofs?outcome=${m.filter}" data-ed-nav="outcome" data-outcome="${m.filter}">Explore ${m.label.toLowerCase()} across board ›</a>
        </div>
      `;
    }

    const tilesHtml = `<div class="ed-grid">${(['established', 'observed', 'refuted', 'open'] as const)
      .map((k) => {
        const m = OUTCOME_META[k];
        const n = ch.outcomes[k] ?? 0;
        const href = `${canonical}?outcome=${m.filter}`;
        return n > 0
          ? `<a class="ed-tile" href="${esc(href)}" style="--key:${m.color}" data-ed-nav="change" data-key="${esc(ch.key)}" data-outcome="${m.filter}">
              <span class="ed-oname"><span class="swatch"></span>${m.label}</span>
              <b>${fmt(n)}</b>
            </a>`
          : `<div class="ed-tile" style="--key:${m.color};background:var(--wash);color:var(--muted)">
              <span class="ed-oname"><span class="swatch"></span>${m.label}</span>
              <b>0</b>
            </div>`;
      })
      .join('')}</div>`;

    const scopeHtml = featured
      ? `<div class="ed-notice"><b>${esc(featured.scopeTitle)}</b><p>${esc(featured.scopeBody)}</p></div>`
      : '';
    const stepsHtml =
      featured && featured.steps.length
        ? `<h3>Follow this assessment</h3>${featured.steps
            .map(
              (s, i) => `<a class="ed-row" href="${esc(canonical)}" data-ed-nav="step" data-step="${i}" data-change-key="${esc(ch.key)}">
                <span class="ed-row-top"><b>${esc(s.title)}</b><span class="ed-row-tag">${esc(s.phase)}</span></span>
                <span class="ed-row-blurb">${esc(s.detail)}</span>
              </a>`,
            )
            .join('')}`
        : '';

    return `
      <div class="label">${esc(ch.name)} ${esc(ch.ref)}${ch.date ? ` · ${esc(ch.date)}` : ''}</div>
      <h2 id="ed-title">${esc(featured ? featured.question : ch.title)}</h2>
      ${featured ? `<p>${esc(featured.summary)}</p>` : ch.summary ? `<p>${esc(ch.summary)}</p>` : ''}
      ${scopeHtml}
      <h3>${fmt(total)} ${total === 1 ? 'claim' : 'claims'} across the change</h3>
      ${tilesHtml}
      ${stepsHtml}
      <div class="ed-actions">
        <a class="btn solid" href="${esc(ch.href)}" target="_blank" rel="noopener">View evidence on GitHub</a>
        <a class="btn" href="${esc(canonical)}">Open full Proof story</a>
      </div>
      ${claimsHtml ? `<h3>Claim statements</h3>${claimsHtml}` : '<p>There are no claims for this record in the snapshot.</p>'}
    `;
  }

  private renderStepBody(idx: BrowseIndex, v: Extract<DrawerView, { kind: 'step' }>): string {
    const f = idx.doc.featured;
    const step = f?.steps[v.index];
    if (!f || !step) return this.renderChangeBody(idx, { kind: 'change', key: v.changeKey, scrollTop: 0, url: `/proofs/changes/${v.changeKey}`, title: 'Proof record' });
    const next = v.index + 1 < f.steps.length ? v.index + 1 : null;
    const canonical = `/proofs/changes/${f.changeKey}`;
    return `
      <div class="label">${esc(step.phase)} · ${esc(f.name)} ${esc(f.ref)}</div>
      <h2 id="ed-title">${esc(step.title)} · ${esc(step.detail)}</h2>
      <p>${esc(step.body)}</p>
      <div class="ed-notice"><b>${esc(f.scopeTitle)}</b><p>${esc(f.scopeBody)}</p></div>
      <div class="ed-actions">
        <a class="btn solid" href="${esc(canonical)}" data-ed-nav="change" data-key="${esc(f.changeKey)}">Read the proof</a>
        ${next !== null ? `<a class="btn" href="${esc(canonical)}" data-ed-nav="step" data-step="${next}" data-change-key="${esc(f.changeKey)}">Next step ›</a>` : ''}
      </div>
    `;
  }
}

if (!customElements.get('proof-explorer')) customElements.define('proof-explorer', ProofExplorer);
