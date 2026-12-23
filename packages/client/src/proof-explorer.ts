/**
 * <proof-explorer> light-DOM custom element:
 *  - Desktop hover (~140 ms) and instant keyboard focus tooltips with synchronized SVG matrix
 *    hit-testing and outcome tile illumination (with stale-timer cancellation).
 *  - Touch/phone two-tap bottom-sheet preview on ambiguous metric tiles & matrix regions (where
 *    a colored region resolves to its specific outcome), while explicit links stay one tap.
 *  - Contextual slide-over drawer renderer delegating ALL history, Back, Forward, Close, Escape,
 *    and full-page promotion to the single Navigation API owner (viewerNav).
 */
import './brew-wait.ts';
import { noClaims, noneFound, noneWithOutcome, removed } from './screens/empty.ts';
import { publicationHistory } from './screens/publication.ts';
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
import { href } from '@loop/contract/canonical';
import { escHtml, int } from '@loop/contract/format';
import type { ViewerIndex, ViewerRoute } from '@loop/contract/viewer';
import { viewerNav } from './viewer-nav.ts';
import type { DrawerController, DrawerEntryOptions, PeekPayload, ViewerEntryState } from './screens/types.ts';
import { DrawerMotion } from './drawer-motion.ts';
import { fadeIn, markReturn, riseIn } from './motion.ts';
import { offlineBody, waitingBody } from './waiting.ts';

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

const shortRev = (rev: string | null) => (rev ? rev.slice(0, 7) : '—');

function verifiedToPeriod(v: string | undefined): Period {
  if (v === '1d') return 'day';
  if (v === '7d') return 'week';
  if (v === '30d') return 'month';
  return 'all';
}

function triggerKeyOf(el: HTMLAnchorElement, mark: OutcomeKey | null): string {
  if (mark) return `outcome:${mark}`;
  if (el.dataset.outcomeKey) return `outcome:${el.dataset.outcomeKey}`;
  if (el.dataset.explore) return `explore:${el.dataset.explore}`;
  if (el.dataset.exploreChange) return `change:${el.dataset.exploreChange}`;
  return `href:${el.getAttribute('href') || ''}`;
}

/** The heading a panel will have, as far as the link that opens it can tell. */
function titleOf(a: HTMLElement, mark: OutcomeKey | null): string {
  const tile = mark ? document.querySelector<HTMLElement>(`.out-tile[data-outcome-key="${mark}"]`) : null;
  const text = (selector: string) => a.querySelector(selector)?.textContent?.trim() ?? '';
  if (a.dataset.exploreStep !== undefined) return `${text('h3')} · ${text('.st-detail')}`;
  return (tile ?? a).dataset.hintTitle || a.dataset.title || text('.rr-title');
}

class ProofExplorer extends HTMLElement implements DrawerController {
  private hint: HTMLElement | null = null;
  private dialog: HTMLDialogElement | null = null;
  private motion: DrawerMotion | null = null;
  /** The panel is open with placeholders, for content still on its way. */
  private waiting = false;
  private topEl: HTMLElement | null = null;
  private crumbsEl: HTMLElement | null = null;
  private bodyEl: HTMLElement | null = null;
  private modality: 'mouse' | 'touch' | 'pen' | 'keyboard' = 'mouse';
  private hoverTimer = 0;
  private hideTimer = 0;
  private scrollTimer = 0;
  private activeHover: HTMLElement | null = null;
  private activeMark: string | null = null;
  private hintHovered = false;
  private activeIndex: ViewerIndex | null = null;
  private activeRoute: ViewerRoute | null = null;
  private activeState: ViewerEntryState | null = null;

  connectedCallback() {
    this.hint = this.querySelector('#proof-hint');
    this.dialog = this.querySelector('#proof-dialog');
    if (!this.hint || !this.dialog) return;

    this.ensureDialogChrome();
    this.motion ??= new DrawerMotion(this.dialog);
    viewerNav.registerDrawer(this);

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

    this.hint.addEventListener('pointerenter', () => {
      this.hintHovered = true;
    });
    this.hint.addEventListener('pointerleave', () => {
      this.hintHovered = false;
      this.hideHint();
    });

    this.dialog.addEventListener('cancel', this.onDialogCancel);
    this.dialog.addEventListener('click', this.onDialogClick);
    this.dialog.addEventListener('input', this.onDialogInput);
    this.dialog.addEventListener('scroll', this.onDialogScroll, { passive: true });
    this.dialog.addEventListener('toggle', this.onDialogToggle, true);
  }

  disconnectedCallback() {
    clearTimeout(this.hideTimer);
    clearTimeout(this.hoverTimer);
    clearTimeout(this.scrollTimer);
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
    this.dialog?.removeEventListener('cancel', this.onDialogCancel);
    this.dialog?.removeEventListener('click', this.onDialogClick);
    this.dialog?.removeEventListener('input', this.onDialogInput);
    this.dialog?.removeEventListener('scroll', this.onDialogScroll);
    this.dialog?.removeEventListener('toggle', this.onDialogToggle, true);
  }

  private ensureDialogChrome() {
    if (!this.dialog || this.bodyEl) return;
    const closeIcon =
      '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
    const shareIcon =
      '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12v7a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7"/><path d="M12 3v12"/><path d="M8 7l4-4 4 4"/></svg>';
    this.dialog.innerHTML = `<div class="ed-top"><div class="ed-crumbs"><span class="label">in-the-loop</span></div><share-button><button type="button" class="icon-btn" aria-label="Share">${shareIcon}</button></share-button><button type="button" class="icon-btn" data-ed-action="close" data-ed-close aria-label="Close panel">${closeIcon}</button></div><div class="ed-body"></div>`;
    this.topEl = this.dialog.querySelector('.ed-top');
    this.crumbsEl = this.dialog.querySelector('.ed-crumbs');
    this.bodyEl = this.dialog.querySelector('.ed-body');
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
    if (e.key === 'Escape') {
      this.hideHint();
      if (this.dialog?.open) {
        const active = document.activeElement as HTMLInputElement | null;
        if (active && active.tagName === 'INPUT' && active.type === 'search' && active.value.length > 0) {
          return;
        }
        e.preventDefault();
        viewerNav.closeDrawer();
      }
    }
  };

  private onDialogCancel = (e: Event) => {
    e.preventDefault();
    viewerNav.closeDrawer();
  };

  private markAt(e: PointerEvent | MouseEvent): OutcomeKey | null {
    const mat = (e.target as Element | null)?.closest<SVGSVGElement>('.claim-matrix');
    if (!mat) return null;
    const rows = Number(mat.dataset.rows || '24');
    const cols = Number(mat.dataset.cols || '84');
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
    clearTimeout(this.hideTimer);
    if (this.activeHover && this.activeHover !== el) {
      this.activeHover.removeAttribute('aria-describedby');
      this.hint.classList.remove('show');
      this.hint.setAttribute('aria-hidden', 'true');
    }
    this.activeHover = el;
    this.activeMark = highlightKey;
    this.highlightOutcome(highlightKey);

    const reveal = () => {
      if (!this.hint || !this.activeHover) return;
      this.hint.innerHTML = `<b>${escHtml(title)}</b>${escHtml(body)}`;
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

  hideHint = () => {
    clearTimeout(this.hideTimer);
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
    const el = (e.target as Element | null)?.closest<HTMLElement>(
      '[data-hint-title], [data-explore], [data-explore-change], [data-explore-step]',
    );
    if (!el) return;
    void viewerNav.ensureWarm(true);
    if (el.dataset.hintTitle && el !== this.activeHover) {
      this.showHint(el, el.dataset.hintTitle, el.dataset.hintBody || '', false, el.dataset.outcomeKey ?? null);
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
    clearTimeout(this.hideTimer);
    const leaving = this.activeHover;
    this.hideTimer = window.setTimeout(() => {
      if (this.activeHover === leaving && !this.hintHovered) this.hideHint();
    }, 30);
  };

  private onFocusIn = (e: FocusEvent) => {
    const el = (e.target as Element | null)?.closest<HTMLElement>(
      '[data-hint-title], [data-explore], [data-explore-change]',
    );
    if (!el) return;
    void viewerNav.ensureWarm(true);
    if (this.modality === 'keyboard' && el.dataset.hintTitle) {
      this.showHint(el, el.dataset.hintTitle, el.dataset.hintBody || '', true, el.dataset.outcomeKey ?? null);
    }
  };

  private onFocusOut = () => {
    this.hideHint();
  };

  private resolveTrigger(
    a: HTMLAnchorElement,
    e: MouseEvent,
  ): {
    url: string;
    drawerKind: 'list' | 'projects' | 'change' | 'step';
    drawerMode?: 'outcome' | 'claims' | 'changes' | 'pulls' | 'project';
    period: Period;
    stepIndex?: number;
    mark: OutcomeKey | null;
    outcomeFilter?: string;
  } | null {
    const period =
      (a.dataset.period as Period) ||
      (document.querySelector<HTMLElement>('[data-home-period]')?.dataset.homePeriod as Period) ||
      'all';
    const verified = periodToVerified(period);
    const baseQ: Record<string, string> = verified ? { verified } : {};

    // Clicking a specific outcome region on the SVG claim matrix opens that outcome directly.
    if (a.classList.contains('plot-link') && e.detail > 0) {
      const mark = this.markAt(e);
      // In a period with none of that outcome, the click means the whole board.
      if (mark && document.querySelector(`.out-tile[data-outcome-key="${mark}"][href]`)) {
        const filter = outcomeKeyToFilter(mark);
        return {
          url: href('/proofs', baseQ, { outcome: filter }),
          drawerKind: 'list',
          drawerMode: 'outcome',
          period,
          mark,
          outcomeFilter: filter,
        };
      }
    }

    if (a.dataset.exploreStep !== undefined && a.dataset.exploreChange) {
      const idx = Number(a.dataset.exploreStep);
      return {
        url: a.getAttribute('href') || `/proofs/changes/${a.dataset.exploreChange}`,
        drawerKind: 'step',
        period,
        stepIndex: Number.isFinite(idx) ? idx : 0,
        mark: null,
      };
    }

    if (a.dataset.exploreChange) {
      return {
        url: a.getAttribute('href') || `/proofs/changes/${a.dataset.exploreChange}`,
        drawerKind: 'change',
        period,
        mark: null,
      };
    }

    const mode = a.dataset.explore;
    if (!mode) return null;
    const rawHref = a.getAttribute('href') || '/proofs';
    if (mode === 'outcome') {
      return { url: rawHref, drawerKind: 'list', drawerMode: 'outcome', period, mark: null, outcomeFilter: a.dataset.outcomeFilter };
    }
    if (mode === 'claims') {
      return { url: rawHref, drawerKind: 'list', drawerMode: 'claims', period, mark: null };
    }
    if (mode === 'changes') {
      return { url: rawHref, drawerKind: 'list', drawerMode: 'changes', period, mark: null };
    }
    if (mode === 'pulls') {
      return { url: rawHref, drawerKind: 'list', drawerMode: 'pulls', period, mark: null };
    }
    if (mode === 'projects') {
      return { url: rawHref, drawerKind: 'projects', period, mark: null };
    }
    return null;
  }

  private onDocumentClick = (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (this.dialog?.open && this.dialog.contains(e.target as Node)) return;

    const a = (e.target as Element | null)?.closest<HTMLAnchorElement>('a');
    if (!a?.hasAttribute('href')) return;

    // Without the app, or on a data-saving connection before it is ready, links load pages as usual.
    if (!viewerNav.changesInPlace()) return;

    const resolved = this.resolveTrigger(a, e);
    // Peek payloads copy titles and prose into browser history. Guarded
    // navigation stores only route state and resolves against the active index.
    const wantPeek =
      document.documentElement.dataset.guarded !== '1' &&
      a.dataset.peek === 'true' &&
      a.dataset.hintTitle &&
      e.detail !== 0 &&
      (this.modality === 'touch' || this.modality === 'pen' || this.isSmall());

    if (wantPeek) {
      e.preventDefault();
      // A tap on a coloured region resolves to its outcome, not the enclosing totals link.
      const region =
        a.classList.contains('plot-link') && resolved?.drawerMode === 'outcome' && resolved.outcomeFilter
          ? a.closest('.board-panel')?.querySelector<HTMLAnchorElement>(`.out-tile[data-outcome-filter="${resolved.outcomeFilter}"]`)
          : null;
      const preview = region ?? a;
      const peekHref = resolved?.url ?? preview.getAttribute('href') ?? '/proofs';
      const peek: PeekPayload = {
        title: preview.dataset.hintTitle || a.dataset.hintTitle!,
        body: preview.dataset.hintBody || '',
        cta: preview.dataset.peekCta || 'View details',
        href: peekHref,
        drawerKind: resolved?.drawerKind,
        drawerMode: resolved?.drawerMode,
        period: resolved?.period,
        stepIndex: resolved?.stepIndex,
      };
      viewerNav.openPeek(peek, triggerKeyOf(a, resolved?.mark ?? null));
      return;
    }

    if (!resolved) return;
    e.preventDefault();
    viewerNav.openDrawer(resolved.url, {
      drawerKind: resolved.drawerKind,
      drawerMode: resolved.drawerMode,
      period: resolved.period,
      stepIndex: resolved.stepIndex,
      triggerFocusKey: triggerKeyOf(a, resolved.mark),
      title: titleOf(a, resolved.mark),
    });
  };

  // ---- DrawerController (driven synchronously by viewerNav on every entry commit) -------------------

  isOpen(): boolean {
    return Boolean(this.dialog?.open);
  }

  refreshWithIndex(idx: ViewerIndex): void {
    if (!this.dialog?.open || !this.activeRoute || !this.activeState) return;
    const captured = this.captureState();
    const merged: ViewerEntryState = { ...this.activeState, ...captured };
    // Nothing of the old version stays behind, even content that is still fading out.
    this.dialog.querySelectorAll('.ed-ghost').forEach((el) => el.remove());
    this.hint?.replaceChildren();
    const showBack = Boolean(this.dialog.querySelector('.ed-back'));
    this.renderEntry(idx, this.activeRoute, merged, { showBack, isTraverse: true, navId: 0, travel: 'none' });
  }

  closeSilent(): void {
    this.motion?.settle();
    if (this.dialog?.open) this.motion?.close(() => {}, true);
    this.forgetEntry();
    this.clearPanel();
  }

  leave(instant = false): void {
    if (!this.dialog?.open) return;
    this.forgetEntry();
    this.motion?.close(() => this.clearPanel(), instant);
  }

  private forgetEntry(): void {
    this.waiting = false;
    this.activeRoute = null;
    this.activeState = null;
    this.activeIndex = null;
    this.hideHint();
    this.hint?.replaceChildren();
  }

  private clearPanel(): void {
    this.bodyEl?.replaceChildren();
    this.crumbsEl?.replaceChildren();
    this.dialog?.querySelectorAll('.ed-ghost').forEach((el) => el.remove());
  }

  captureState(): Partial<ViewerEntryState> {
    if (!this.dialog?.open || !this.activeState) return {};
    const patch: Partial<ViewerEntryState> = { scrollPanel: this.dialog.scrollTop };
    const search = this.dialog.querySelector<HTMLInputElement>('input[type="search"]');
    if (search) patch.q = search.value;
    if (typeof this.activeState.limit === 'number') patch.limit = this.activeState.limit;
    const details = this.dialog.querySelector<HTMLDetailsElement>('.ed-statements');
    if (details) patch.statementsOpen = details.open;
    return patch;
  }

  renderEntry(
    idx: ViewerIndex | null,
    route: ViewerRoute,
    state: ViewerEntryState,
    opts: DrawerEntryOptions,
  ): void {
    if (!this.dialog) return;
    this.ensureDialogChrome();
    if (!this.crumbsEl || !this.bodyEl || !this.topEl) return;

    this.activeIndex = idx;
    this.activeRoute = route;
    this.activeState = { ...state };
    const isPeek = state.presentation === 'peek';

    // Render body synchronously from the pinned ViewerIndex.
    let html = '';
    if (isPeek && state.peek) {
      html = `
        <h2 id="ed-title">${escHtml(state.peek.title)}</h2>
        <p>${escHtml(state.peek.body)}</p>
        <div class="ed-actions">
          <a class="btn solid" href="${escHtml(state.peek.href)}" data-ed-action="expand-peek">${escHtml(state.peek.cta)}</a>
        </div>
      `;
    } else if (idx && state.drawerKind === 'step' && route.kind === 'change') {
      html = this.renderStepBody(idx, route.key, state.stepIndex ?? 0);
    } else if (idx && route.kind === 'change') {
      html = this.renderChangeBody(idx, route.key, route.outcome, Boolean(state.statementsOpen));
    } else if (idx && route.kind === 'projects') {
      html = this.renderProjectsBody(idx, route, state);
    } else if (idx && route.kind === 'proofs') {
      html = this.renderListBody(idx, route, state);
    } else {
      html = `<h2 id="ed-title">Open full page</h2><div class="ed-actions"><a class="btn solid" href="${escHtml(route.canonical)}" data-ed-promote="true">Open page</a></div>`;
    }

    const filling = this.waiting && this.dialog.open;
    this.waiting = false;
    const waitedTitle = this.dialog.querySelector('#ed-title')?.textContent;
    this.present(html, {
      peek: isPeek,
      back: !isPeek && opts.showBack,
      scroll: isPeek ? 0 : (state.scrollPanel ?? 0),
      travel: filling ? 'none' : opts.travel,
      instant: opts.instant,
    });
    if (filling) {
      // The title was right all along, so only what it was waiting for appears.
      for (const el of this.bodyEl.children) if (el.id !== 'ed-title' || el.textContent !== waitedTitle) fadeIn(el);
      if (this.dialog.contains(document.activeElement)) return;
    }

    // Restore focus cleanly: on Back/Forward restore the clicked row/element; otherwise focus close button.
    let restored = false;
    if (opts.isTraverse && state.focusKey) {
      if (state.focusKey.startsWith('row:')) {
        const k = state.focusKey.slice(4);
        const rowEl = this.dialog.querySelector<HTMLElement>(`a.ed-row[data-key="${CSS.escape(k)}"]`);
        if (rowEl) {
          rowEl.focus({ preventScroll: true });
          markReturn(rowEl);
          restored = true;
        }
      } else if (state.focusKey.startsWith('project:')) {
        const p = state.focusKey.slice(8);
        const rowEl = this.dialog.querySelector<HTMLElement>(`a.ed-row[data-project="${CSS.escape(p)}"]`);
        if (rowEl) {
          rowEl.focus({ preventScroll: true });
          markReturn(rowEl);
          restored = true;
        }
      } else if (state.focusKey.startsWith('tile:')) {
        const o = state.focusKey.slice(5);
        const tileEl = this.dialog.querySelector<HTMLElement>(`a.ed-tile[data-outcome="${CSS.escape(o)}"]`);
        if (tileEl) {
          tileEl.focus({ preventScroll: true });
          restored = true;
        }
      }
    }
    if (!restored) {
      this.dialog.querySelector<HTMLElement>('[data-ed-close]')?.focus({ preventScroll: true });
    }
  }

  showWaiting(state: ViewerEntryState, title: string, how: { offline?: boolean; instant?: boolean } = {}): void {
    if (!this.dialog) return;
    this.ensureDialogChrome();
    this.activeIndex = null;
    this.activeRoute = null;
    this.activeState = { ...state };
    const again = this.waiting && this.dialog.open;
    this.waiting = true;
    const body = how.offline ? offlineBody(title || 'Waiting for a connection') : waitingBody(state.drawerKind ?? 'list', title);
    this.present(body, { peek: false, back: false, scroll: 0, travel: again ? 'none' : 'deeper', instant: how.instant });
    this.dialog.querySelector<HTMLElement>('[data-ed-close]')?.focus({ preventScroll: true });
  }

  /** Put content in the panel, opening it, growing it, or moving the old content out as needed. */
  private present(html: string, view: { peek: boolean; back: boolean; scroll: number; travel: DrawerEntryOptions['travel']; instant?: boolean }): void {
    const dialog = this.dialog!;
    const body = this.bodyEl!;
    const motion = this.motion!;
    this.hideHint();
    const wasOpen = dialog.open;
    const resized = dialog.classList.contains('peek') !== view.peek;
    const oldTop = wasOpen ? motion.top() : 0;
    const oldScroll = dialog.scrollTop;
    const oldBody = wasOpen && view.travel !== 'none' ? [...body.childNodes] : [];
    // A close still sliding away finishes first unless this reopens the same kind of panel.
    if (!wasOpen && resized) motion.settle();
    dialog.classList.toggle('peek', view.peek);

    // Stable header: only the Back button and title change, never the close button.
    const back = view.back ? '<button type="button" class="ed-back" data-ed-action="back">‹ Back</button>' : '';
    this.crumbsEl!.innerHTML = `${back}<span class="label">${view.peek ? 'Preview' : 'in-the-loop'}</span>`;

    // The old content keeps its nodes, to fade out.
    if (oldBody.length) body.replaceChildren();
    body.innerHTML = html;
    if (!wasOpen) motion.open(view.instant);
    const share = dialog.querySelector<HTMLElement>('share-button')!;
    share.dataset.url = this.activeState!.panel ?? '';
    share.dataset.title = body.querySelector('#ed-title')?.textContent?.trim() ?? '';
    dialog.scrollTop = view.scroll;
    if (wasOpen && resized) motion.growFrom(oldTop);
    motion.swap(body, oldBody, oldScroll, resized ? 0 : view.travel === 'back' ? -1 : 1);
  }

  // ---- Inside-dialog interactions ------------------------------------------------------------------

  private onDialogScroll = () => {
    if (!this.dialog?.open || !this.activeState || this.activeState.presentation !== 'drawer') return;
    clearTimeout(this.scrollTimer);
    this.scrollTimer = window.setTimeout(() => {
      if (this.dialog?.open && this.activeState?.presentation === 'drawer') {
        this.activeState.scrollPanel = this.dialog.scrollTop;
        viewerNav.patchCurrentEntry({ scrollPanel: this.dialog.scrollTop });
      }
    }, 100);
  };

  private onDialogToggle = (e: Event) => {
    const el = e.target as HTMLDetailsElement | null;
    if (!el || !el.classList.contains('ed-statements') || !this.activeState) return;
    this.activeState.statementsOpen = el.open;
    viewerNav.patchCurrentEntry({ statementsOpen: el.open });
  };

  private onDialogInput = (e: Event) => {
    const input = e.target as HTMLInputElement;
    if (input.type !== 'search' || !this.activeIndex || !this.activeRoute || !this.activeState) return;
    this.activeState.q = input.value;
    this.activeState.limit = 20;
    viewerNav.patchCurrentEntry({ q: input.value, limit: 20 });
    const results = this.dialog?.querySelector('.ed-results');
    if (!results) return;
    if (this.activeRoute.kind === 'projects') {
      results.innerHTML = this.renderProjectsResults(this.activeIndex, this.activeRoute, this.activeState);
    } else if (this.activeRoute.kind === 'proofs') {
      results.innerHTML = this.renderListResults(this.activeIndex, this.activeRoute, this.activeState);
    }
  };

  private onDialogClick = (e: MouseEvent) => {
    if (!this.dialog || !this.activeState) return;
    // Backdrop click
    if (e.target === this.dialog) {
      const r = this.dialog.getBoundingClientRect();
      // The second half of a double click that opened the panel is not a request to close it.
      if (e.detail > 1) return;
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) {
        viewerNav.closeDrawer();
        return;
      }
    }

    const btn = (e.target as Element | null)?.closest<HTMLElement>('[data-ed-action], a[data-ed-nav], a[data-ed-promote]');
    if (!btn) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;

    const action = btn.dataset.edAction;
    if (action === 'close') {
      e.preventDefault();
      viewerNav.closeDrawer();
      return;
    }
    if (action === 'back') {
      e.preventDefault();
      viewerNav.drawerBack();
      return;
    }
    if (action === 'retry') {
      viewerNav.retryHeld();
      return;
    }
    if (action === 'expand-peek' && this.activeState.presentation === 'peek' && this.activeState.peek) {
      e.preventDefault();
      const pk = this.activeState.peek;
      if (pk.drawerKind) {
        viewerNav.openDrawer(pk.href, {
          drawerKind: pk.drawerKind,
          drawerMode: pk.drawerMode,
          period: pk.period,
          stepIndex: pk.stepIndex,
          title: pk.title,
        });
      } else {
        viewerNav.promoteToPage(pk.href);
      }
      return;
    }
    if (action === 'more' && this.activeIndex && this.activeRoute) {
      e.preventDefault();
      const y = this.dialog.scrollTop;
      const prevLimit = this.activeState.limit ?? 20;
      const nextLimit = prevLimit + 20;
      this.activeState.limit = nextLimit;
      viewerNav.patchCurrentEntry({ limit: nextLimit });
      const results = this.dialog.querySelector('.ed-results');
      if (results) {
        if (this.activeRoute.kind === 'projects') {
          results.innerHTML = this.renderProjectsResults(this.activeIndex, this.activeRoute, this.activeState);
        } else if (this.activeRoute.kind === 'proofs') {
          results.innerHTML = this.renderListResults(this.activeIndex, this.activeRoute, this.activeState);
        }
        this.dialog.scrollTop = y;
        const added = [...results.querySelectorAll<HTMLElement>('.ed-row')].slice(prevLimit);
        added[0]?.focus({ preventScroll: true });
        riseIn(added);
      }
      return;
    }

    if (btn.dataset.edPromote === 'true') {
      const targetHref = btn.getAttribute('href');
      if (targetHref) {
        e.preventDefault();
        viewerNav.promoteToPage(targetHref);
      }
      return;
    }

    const nav = btn.dataset.edNav;
    if (!nav) return;
    e.preventDefault();
    const targetHref = btn.getAttribute('href') || '/proofs';
    const period = this.activeState.period ?? verifiedToPeriod(this.activeRoute?.kind === 'proofs' || this.activeRoute?.kind === 'projects' ? this.activeRoute.filters.verified : undefined);

    if (nav === 'change') {
      const key = btn.dataset.key!;
      viewerNav.openDrawer(targetHref, {
        drawerKind: 'change',
        period,
        triggerFocusKey: `row:${key}`,
      });
    } else if (nav === 'outcome') {
      const filter = btn.dataset.outcome || 'formal';
      viewerNav.openDrawer(targetHref, {
        drawerKind: 'list',
        drawerMode: 'outcome',
        period,
        triggerFocusKey: `tile:${filter}`,
      });
    } else if (nav === 'project') {
      const project = btn.dataset.project!;
      viewerNav.openDrawer(targetHref, {
        drawerKind: 'list',
        drawerMode: 'project',
        period,
        triggerFocusKey: `project:${project}`,
      });
    } else if (nav === 'step') {
      const stepIndex = Number(btn.dataset.step || '0');
      viewerNav.openDrawer(targetHref, {
        drawerKind: 'step',
        period,
        stepIndex: Number.isFinite(stepIndex) ? stepIndex : 0,
      });
    }
  };

  // ---- Pure drawer body renderers ------------------------------------------------------------------

  private matchingChanges(idx: ViewerIndex, route: Extract<ViewerRoute, { kind: 'proofs' }>, state: ViewerEntryState): BrowseChange[] {
    return filterChanges(
      idx.doc.changes,
      {
        source: route.filters.source,
        project: route.filters.project,
        outcome: route.filters.outcome,
        claims: route.filters.claims,
        verified: route.filters.verified,
        q: state.q || '',
      },
      idx.doc.meta.periods,
    );
  }

  private renderListResults(idx: ViewerIndex, route: Extract<ViewerRoute, { kind: 'proofs' }>, state: ViewerEntryState): string {
    const rows = this.matchingChanges(idx, route, state);
    const limit = state.limit ?? 20;
    const ok = outcomeFilterToKey(route.filters.outcome);
    const matched = ok ? matchedClaimsCount(rows, route.filters.outcome) : null;
    const countText = ok
      ? `${int(matched!)} ${ok === 'open' ? 'open' : OUTCOME_META[ok].label.toLowerCase()} claims across ${int(rows.length)} ${rows.length === 1 ? 'change' : 'changes'}`
      : `${int(rows.length)} ${rows.length === 1 ? 'change' : 'changes'}`;

    const items = rows
      .slice(0, limit)
      .map((r) => {
        const n = ok ? (r.outcomes[ok] ?? 0) : totalClaims(r.outcomes);
        const tag = ok ? `${int(n)} matched` : `${int(n)} ${n === 1 ? 'claim' : 'claims'}`;
        const chHref = `/proofs/changes/${r.key}`;
        return `<a class="ed-row" href="${escHtml(chHref)}" data-ed-nav="change" data-key="${escHtml(r.key)}">
          <span class="ed-row-top"><b>${escHtml(r.name)} <span class="ed-row-ref">${escHtml(r.ref)}</span></b><span class="ed-row-tag">${escHtml(tag)}</span></span>
          <span class="ed-row-blurb">${escHtml(r.title)}</span>
        </a>`;
      })
      .join('');

    const more =
      rows.length > limit
        ? `<div class="ed-actions"><button type="button" class="btn solid" data-ed-action="more">Show ${Math.min(20, rows.length - limit)} more</button></div>`
        : '';
    const empty = rows.length ? '' : noneFound('change', state.q ?? '');
    return `<div class="ed-count" role="status">${escHtml(countText)}</div>${items}${more}${empty}`;
  }

  private renderListBody(idx: ViewerIndex, route: Extract<ViewerRoute, { kind: 'proofs' }>, state: ViewerEntryState): string {
    const period = state.period ?? verifiedToPeriod(route.filters.verified);
    const verified = route.filters.verified ?? periodToVerified(period) ?? undefined;
    const ok = outcomeFilterToKey(route.filters.outcome);
    const rollup = idx.doc.proofs[period] ?? idx.doc.proofs.all;
    const mode =
      state.drawerMode ??
      (ok
        ? 'outcome'
        : route.filters.project
          ? 'project'
          : route.filters.source === 'pull-requests'
            ? 'pulls'
            : route.filters.claims === 'any'
              ? 'claims'
              : 'changes');

    let heading = `${int(rollup.changes)} changes reviewed`;
    let copy = 'Open-source changes and synthetic examples checked by the factory.';
    if (mode === 'outcome' && ok) {
      const n = rollup.outcomes[ok] ?? 0;
      heading = `${int(n)} ${ok === 'open' ? 'claims left open' : `${OUTCOME_META[ok].label.toLowerCase()} claims`}`;
      copy = idx.t(`verdicts.${ok}`, OUTCOME_META[ok].desc);
    } else if (mode === 'claims') {
      const tot = totalClaims(rollup.outcomes);
      heading = `${int(tot)} claims examined`;
      copy = `Across ${int(rollup.withClaims)} claim-bearing changes. ${int(rollup.withoutClaims)} further records have no claims yet.`;
    } else if (mode === 'pulls') {
      const prs = rollup.pullRequests ?? rollup.mergedPrs;
      const prProj = rollup.projects.pullRequests ?? rollup.projects.openSource;
      heading = `${int(prs)} pull requests`;
      copy = `Open-source pull requests spanning ${int(prProj)} Java projects.`;
    } else if (mode === 'project' && route.filters.project) {
      heading = idx.projectNames.get(route.filters.project) ?? route.filters.project;
      copy = `Changes checked in ${heading}.`;
    }

    const outcomeTiles =
      mode === 'changes' || mode === 'claims'
        ? `<div class="ed-grid">${(['established', 'observed', 'refuted', 'open'] as const)
            .map((k) => {
              const m = OUTCOME_META[k];
              const tileHref = href('/proofs', verified ? { verified } : {}, { outcome: m.filter });
              return `<a class="ed-tile" href="${escHtml(tileHref)}" style="--key:${m.color}" data-ed-nav="outcome" data-outcome="${m.filter}">
                <span class="ed-oname"><span class="swatch"></span>${m.label}</span>
                <b>${int(rollup.outcomes[k] ?? 0)}</b>
              </a>`;
            })
            .join('')}</div>`
        : '';

    return `
      <h2 id="ed-title">${escHtml(heading)}</h2>
      <p>${escHtml(copy)}</p>
      ${outcomeTiles}
      <label class="ed-search">
        <span class="label">Search changes</span>
        <input type="search" placeholder="Project, PR number or title" value="${escHtml(state.q || '')}" />
      </label>
      <div class="ed-results">${this.renderListResults(idx, route, state)}</div>
      <div class="ed-actions">
        <a class="btn" href="${escHtml(route.canonical)}" data-ed-promote="true">Open full Proofs page</a>
        <a class="ed-back" href="/issues" data-ed-promote="true">Confirmed findings ›</a>
      </div>
    `;
  }

  private renderProjectsResults(idx: ViewerIndex, route: Extract<ViewerRoute, { kind: 'projects' }>, state: ViewerEntryState): string {
    const verified = route.filters.verified;
    const source = route.filters.source;
    const subset = filterChanges(idx.doc.changes, { source, verified }, idx.doc.meta.periods);
    const projects = aggregateProjectsFromChanges(subset, idx.projectHrefByKey);
    const q = (state.q || '').trim().toLowerCase();
    const filtered = q ? projects.filter((p) => `${p.name} ${p.owner ?? ''}`.toLowerCase().includes(q)) : projects;
    const limit = state.limit ?? 20;
    const noun = source === 'pull-requests' ? ['PR', 'PRs'] : ['change', 'changes'];

    const items = filtered
      .slice(0, limit)
      .map((p) => {
        const cur: Record<string, string> = {};
        if (source) cur.source = source;
        if (verified) cur.verified = verified;
        const projHref = href('/proofs', cur, { project: p.key });
        return `<a class="ed-row" href="${escHtml(projHref)}" data-ed-nav="project" data-project="${escHtml(p.key)}" data-source="${escHtml(source || '')}">
          <span class="ed-row-top"><b>${escHtml(p.name)}</b><span class="ed-row-tag">${int(p.changes)} ${p.changes === 1 ? noun[0] : noun[1]}</span></span>
          <span class="ed-row-blurb">${escHtml(p.owner ?? 'synthetic')} · ${int(p.claims)} claims (${int(p.outcomes.established ?? 0)} established)</span>
        </a>`;
      })
      .join('');

    const more =
      filtered.length > limit
        ? `<div class="ed-actions"><button type="button" class="btn solid" data-ed-action="more">Show ${Math.min(20, filtered.length - limit)} more</button></div>`
        : '';
    return `<div class="ed-count" role="status">${int(filtered.length)} ${filtered.length === 1 ? 'project' : 'projects'}</div>${items}${more}${filtered.length ? '' : noneFound('project', state.q ?? '')}`;
  }

  private renderProjectsBody(idx: ViewerIndex, route: Extract<ViewerRoute, { kind: 'projects' }>, state: ViewerEntryState): string {
    const period = state.period ?? verifiedToPeriod(route.filters.verified);
    const rollup = idx.doc.proofs[period] ?? idx.doc.proofs.all;
    const prCount = rollup.pullRequests ?? rollup.mergedPrs;
    const prProj = rollup.projects.pullRequests ?? rollup.projects.openSource;
    return `
      <h2 id="ed-title">${int(prProj)} Java projects</h2>
      <p>Projects represented in these ${int(prCount)} open-source pull requests.</p>
      <label class="ed-search">
        <span class="label">Find a project</span>
        <input type="search" placeholder="Project name" value="${escHtml(state.q || '')}" />
      </label>
      <div class="ed-results">${this.renderProjectsResults(idx, route, state)}</div>
      <div class="ed-actions">
        <a class="btn" href="${escHtml(route.canonical)}" data-ed-promote="true">Open full Projects table</a>
      </div>
    `;
  }

  private renderChangeBody(idx: ViewerIndex, key: string, outcomeParam: string | undefined, statementsOpen: boolean): string {
    const ch = idx.byKey.get(key);
    if (!ch) {
      return `<h2 id="ed-title">${removed('proof')}</h2><div class="ed-actions"><a class="btn" href="/proofs" data-ed-promote="true">Browse all proofs</a></div>`;
    }
    const isFeatured = idx.doc.home.featured?.changeKey === ch.key;
    const featured = isFeatured ? idx.doc.home.featured : null;
    const ok = outcomeFilterToKey(outcomeParam);
    const total = totalClaims(ch.outcomes);
    const claims = ok ? ch.claims.filter((c) => c.outcome === ok) : ch.claims;
    const canonical = `/proofs/changes/${ch.key}`;

    const claimsHtml = claims
      .map((cl) => {
        const m = OUTCOME_META[cl.outcome];
        const rev =
          cl.revisions && (cl.revisions.parent || cl.revisions.fix)
            ? ` <span class="ed-row-tag">rev ${shortRev(cl.revisions.parent)}..${shortRev(cl.revisions.fix)}</span>`
            : '';
        const fallback = cl.fromTitle ? ' <span class="ed-row-tag">· example title</span>' : '';
        return `<article class="ed-claim">
          <div class="ed-claim-head">
            <span class="swatch" style="--key:${m.color}"></span>
            <span>${m.label}</span>
            <span class="ed-row-tag">${escHtml(cl.id)}</span>${rev}${fallback}
          </div>
          <p>${escHtml(cl.statement)}</p>
        </article>`;
      })
      .join('');

    if (ok) {
      const m = OUTCOME_META[ok];
      const subsetHref = `${canonical}?outcome=${m.filter}`;
      return `
        <div class="label">${escHtml(ch.name)} ${escHtml(ch.ref)}${ch.date ? ` · ${escHtml(ch.date)}` : ''}</div>
        <h2 id="ed-title">${int(claims.length)} ${ok === 'open' ? (claims.length === 1 ? 'claim left open' : 'claims left open') : `${m.label.toLowerCase()} ${claims.length === 1 ? 'claim' : 'claims'}`}</h2>
        <p>${escHtml(idx.t(`verdicts.${ok}`, m.desc))}</p>
        ${claimsHtml || `<p>${total ? noneWithOutcome(ok) : noClaims(ch.href)}</p>`}
        <div class="ed-actions">
          ${ch.href ? `<a class="btn solid" href="${escHtml(ch.href)}" target="_blank" rel="noopener">View evidence on GitHub</a>` : ''}
          <a class="btn" href="${escHtml(canonical)}" data-ed-nav="change" data-key="${escHtml(ch.key)}">All ${int(total)} claims</a>
          <a class="btn" href="${escHtml(subsetHref)}" data-ed-promote="true">Open full Proof story</a>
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
        const tileHref = `${canonical}?outcome=${m.filter}`;
        return n > 0
          ? `<a class="ed-tile" href="${escHtml(tileHref)}" style="--key:${m.color}" data-ed-nav="change" data-key="${escHtml(ch.key)}" data-outcome="${m.filter}">
              <span class="ed-oname"><span class="swatch"></span>${m.label}</span>
              <b>${int(n)}</b>
            </a>`
          : `<div class="ed-tile" style="--key:${m.color};background:var(--wash);color:var(--muted)">
              <span class="ed-oname"><span class="swatch"></span>${m.label}</span>
              <b>0</b>
            </div>`;
      })
      .join('')}</div>`;

    const scopeHtml = featured
      ? `<div class="ed-notice"><b>${escHtml(featured.scopeTitle)}</b><p>${escHtml(featured.scopeBody)}</p></div>`
      : '';
    const stepsHtml =
      featured && featured.steps.length
        ? `<h3>Follow this assessment</h3>${featured.steps
            .map(
              (s, i) => `<a class="ed-row" href="${escHtml(canonical)}" data-ed-nav="step" data-step="${i}" data-change-key="${escHtml(ch.key)}">
                <span class="ed-row-top"><b>${escHtml(s.title)}</b><span class="ed-row-tag">${escHtml(s.phase)}</span></span>
                <span class="ed-row-blurb">${escHtml(s.detail)}</span>
              </a>`,
            )
            .join('')}`
        : '';

    return `
      <div class="label">${escHtml(ch.name)} ${escHtml(ch.ref)}${ch.date ? ` · ${escHtml(ch.date)}` : ''}</div>
      <h2 id="ed-title">${escHtml(featured ? featured.question : ch.title)}</h2>
      ${publicationHistory(ch.publication)}
      ${featured ? `<p>${escHtml(featured.summary)}</p>` : ch.summary ? `<p>${escHtml(ch.summary)}</p>` : ''}
      ${scopeHtml}
      ${total ? `<h3>${int(total)} ${total === 1 ? 'claim' : 'claims'} across the change</h3>${tilesHtml}` : `<h3>Claims</h3><p>${noClaims(ch.href)}</p>`}
      ${stepsHtml}
      <div class="ed-actions">
        ${ch.href ? `<a class="btn solid" href="${escHtml(ch.href)}" target="_blank" rel="noopener">View evidence on GitHub</a>` : ''}
        <a class="btn" href="${escHtml(canonical)}" data-ed-promote="true">Open full Proof story</a>
      </div>
      ${
        claims.length > 8
          ? `<details class="ed-statements"${statementsOpen ? ' open' : ''}><summary>${int(claims.length)} claim statements</summary>${claimsHtml}</details>`
          : claimsHtml
            ? `<h3>Claim statements</h3>${claimsHtml}`
            : ''
      }
    `;
  }

  private renderStepBody(idx: ViewerIndex, changeKey: string, stepIndex: number): string {
    const f = idx.doc.home.featured;
    const step = f?.steps[stepIndex];
    if (!step || f?.changeKey !== changeKey) return this.renderChangeBody(idx, changeKey, undefined, false);
    const next = stepIndex + 1 < f.steps.length ? stepIndex + 1 : null;
    const canonical = `/proofs/changes/${f.changeKey}`;
    return `
      <div class="label">${escHtml(step.phase)} · ${escHtml(f.name)} ${escHtml(f.ref)}</div>
      <h2 id="ed-title">${escHtml(step.title)} · ${escHtml(step.detail)}</h2>
      <p>${escHtml(step.body)}</p>
      <div class="ed-notice"><b>${escHtml(f.scopeTitle)}</b><p>${escHtml(f.scopeBody)}</p></div>
      <div class="ed-actions">
        <a class="btn solid" href="${escHtml(canonical)}" data-ed-nav="change" data-key="${escHtml(f.changeKey)}">Read the proof</a>
        ${next !== null ? `<a class="btn" href="${escHtml(canonical)}" data-ed-nav="step" data-step="${next}" data-change-key="${escHtml(f.changeKey)}">Next step ›</a>` : ''}
        <a class="btn" href="${escHtml(canonical)}" data-ed-promote="true">Open full Proof story</a>
      </div>
    `;
  }
}

if (!customElements.get('proof-explorer')) customElements.define('proof-explorer', ProofExplorer);
