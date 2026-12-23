/**
 * Single Navigation API router, asset warmer, and shell coordinator.
 *
 * Responsibilities:
 *  - After the first render opportunity, warm ViewerDocV1, the bundled screen registry, and all
 *    required fonts in parallel, emitting performance.mark('viewer:ready') once full offline
 *    navigation is ready.
 *  - Own all Navigation API interception, entry state persistence, Back, Forward, Close, Escape,
 *    and same-URL full-page promotion. Never registers a parallel History API router.
 *  - Synchronously commit destinations from memory on every warmed navigation, updating <main>,
 *    metadata, active links, focus, scroll, and Live polling cadence.
 *
 * The address is always the page in <main>. It changes path only when the reader leaves that page: a
 * drawer or preview is kept in its history entry instead, so a refresh stays on the page and puts it
 * back. A period, filter or sort replaces the current entry, so Back never steps through them.
 */
import { canonicalPath } from '@loop/contract/canonical';
import { dayMonthYear, escHtml, hhmm } from '@loop/contract/format';
import { parseViewerRoute, routeExistsInIndex, type ViewerIndex, type ViewerRoute, type ViewerSection } from '@loop/contract/viewer';
import {
  adoptViewerVersion, armVisibilityWarmup, getViewerIndex, isConstrainedNetwork, viewerUrl, warmViewer,
} from './browse-store.ts';
import { arrive, slideMarkers } from './motion.ts';
import { setLivePollingMode, store, type SnapshotVersion } from './store.ts';
import { toast } from './toast.ts';
import { adjusts, direction, isList, isPortfolio, sharesFrame } from './travel.ts';
import { updateInPlace } from './update-in-place.ts';
import { GIVE_UP_MS, nextStep, PageWaiting } from './waiting.ts';
import type { DrawerController, PeekPayload, ScreenRenderContext, ScreenRegistry, ViewerEntryState } from './screens/types.ts';

// Minimal Navigation API types (supported in Chromium; feature-detected at runtime).
interface NavigationHistoryEntryLike {
  readonly key: string;
  readonly id: string;
  readonly index: number;
  readonly url: string | null;
  getState(): unknown;
}

interface NavigateEventLike extends Event {
  readonly navigationType: 'push' | 'replace' | 'reload' | 'traverse';
  readonly destination: {
    readonly url: string;
    readonly key: string | null;
    readonly id: string | null;
    readonly index: number;
    readonly sameDocument: boolean;
    getState(): unknown;
  };
  readonly canIntercept: boolean;
  readonly userInitiated: boolean;
  readonly hashChange: boolean;
  /** The browser already animated this navigation, as with an edge swipe. */
  readonly hasUAVisualTransition?: boolean;
  readonly downloadRequest: string | null;
  readonly formData: FormData | null;
  readonly info: unknown;
  readonly signal: AbortSignal;
  intercept(options?: {
    handler?: () => Promise<void> | void;
    focusReset?: 'after-transition' | 'manual';
    scroll?: 'after-transition' | 'manual';
  }): void;
}

interface NavigationLike extends EventTarget {
  readonly currentEntry: NavigationHistoryEntryLike | null;
  entries(): NavigationHistoryEntryLike[];
  navigate(url: string, options?: { state?: unknown; info?: unknown; history?: 'auto' | 'push' | 'replace' }): {
    committed: Promise<NavigationHistoryEntryLike>;
    finished: Promise<NavigationHistoryEntryLike>;
  };
  traverseTo(key: string, options?: { info?: unknown }): {
    committed: Promise<NavigationHistoryEntryLike>;
    finished: Promise<NavigationHistoryEntryLike>;
  };
  back(options?: { info?: unknown }): {
    committed: Promise<NavigationHistoryEntryLike>;
    finished: Promise<NavigationHistoryEntryLike>;
  };
  updateCurrentEntry(options: { state: unknown }): void;
}

const STATE_KEY = '__loopViewer';
const PLACE_KEY = 'loop:place';

const REQUIRED_FONTS = [
  '400 16px "Lora"',
  '400 16px "IBM Plex Sans"',
  '500 16px "IBM Plex Sans"',
  '600 16px "IBM Plex Sans"',
  '700 16px "IBM Plex Sans"',
  '400 16px "IBM Plex Mono"',
  '500 16px "IBM Plex Mono"',
  '400 16px "IBM Plex Serif"',
  '600 16px "IBM Plex Serif"',
];

function getNavigationApi(): NavigationLike | null {
  const nav = (window as unknown as { navigation?: NavigationLike }).navigation;
  if (!nav || typeof nav.addEventListener !== 'function' || typeof nav.updateCurrentEntry !== 'function') return null;
  return nav;
}

function readViewerState(raw: unknown): ViewerEntryState | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = (raw as Record<string, unknown>)[STATE_KEY] as Partial<ViewerEntryState> | undefined;
  const whole = s?.presentation === 'page' || (s?.presentation === 'drawer' && s.panel) || (s?.presentation === 'peek' && s.peek);
  return s?.v === 2 && whole ? (s as ViewerEntryState) : null;
}

function mergeRawState(existing: unknown, next: ViewerEntryState): Record<string, unknown> {
  const base = existing && typeof existing === 'object' ? { ...(existing as Record<string, unknown>) } : {};
  base[STATE_KEY] = next;
  return base;
}

function parseBootstrapMaps(): {
  ogBase: string;
  dataBase: string;
  summaryHashes: Record<string, string>;
  ogCards: Record<string, string>;
} {
  const d = document.documentElement.dataset;
  const summaryHashes: Record<string, string> = {};
  for (const part of (d.summaryHashes || '').split(',')) {
    const [k, v] = part.split(':');
    if (k && v) summaryHashes[k] = v;
  }
  const ogCards: Record<string, string> = {};
  for (const part of (d.ogCards || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) ogCards[part.slice(0, i)] = part.slice(i + 1);
  }
  return {
    ogBase: (d.ogBase || location.origin).replace(/\/$/, ''),
    dataBase: d.dataBase || '/data/',
    summaryHashes,
    ogCards,
  };
}

const PAGE: ViewerEntryState = { v: 2, presentation: 'page' };

/** A choice made before the app was ready, kept until it can be shown. */
interface HeldNavigation {
  url: string;
  state: ViewerEntryState;
  /** `none` when the address and history already say so, as after a refresh. */
  history: 'push' | 'replace' | 'none';
  title: string;
}

/** A newer navigation cancels the last one, whose promises then reject. That is expected, so it isn't an error. */
function begin({ committed, finished }: ReturnType<NavigationLike['navigate']>): void {
  for (const p of [committed, finished]) p.catch(() => {});
}

class ViewerNavigationController {
  private held: HeldNavigation | null = null;
  private waiting = new PageWaiting();
  private nav: NavigationLike | null = null;
  private spaEnabled = false;
  private screens: ScreenRegistry | null = null;
  private drawer: DrawerController | null = null;
  private ready = false;
  private readyMarked = false;
  private warmupPromise: Promise<boolean> | null = null;
  private warmupStarted = false;
  private mountedMainUrl = '';
  private navSeq = 0;
  private bypassOnce = false;
  private scrollTimer = 0;
  private bootstrap = parseBootstrapMaps();
  private started = false;

  init() {
    if (this.started) return;
    this.started = true;
    this.bootstrap = parseBootstrapMaps();
    this.mountedMainUrl = canonicalPath(new URL(location.href));
    this.nav = getNavigationApi();
    this.spaEnabled = document.documentElement.dataset.spa === '1' && Boolean(this.nav) && Boolean(viewerUrl());

    if (this.spaEnabled && this.nav) {
      // Seed initial page state while preserving any unrelated state already attached to the entry.
      if (!readViewerState(this.nav.currentEntry?.getState())) this.saveEntry(PAGE);
      this.nav.addEventListener('navigate', this.onNavigate);
      window.addEventListener('scroll', this.onWindowScroll, { passive: true });
      window.addEventListener('pagehide', this.leavePlace);
      this.returnToPlace();
      this.reopen();
    }

    // Schedule parallel warmup after first paint (never blocking initial render).
    this.scheduleWarmup();
  }

  registerDrawer(drawer: DrawerController) {
    this.drawer = drawer;
    this.reopen();
  }

  /** After a refresh, or on coming back from another site: put back what was open over the page. */
  private reopen(): void {
    const state = this.getCurrentState();
    if (!this.started || !this.spaEnabled || !this.drawer || this.drawer.isOpen() || state.presentation === 'page') return;
    const route = this.page();
    if (!route || (state.presentation === 'peek' && document.documentElement.dataset.guarded === '1')) return this.saveEntry(PAGE);
    this.resume(route, state, { instant: true });
  }

  /** The page in the address, whether or not a drawer is open over it. */
  private page(): ViewerRoute | null {
    return parseViewerRoute(new URL(location.href));
  }

  /** What a drawer shows, if there is one. */
  private panel(state = this.getCurrentState()): ViewerRoute | null {
    return state.presentation === 'drawer' ? parseViewerRoute(state.panel!, location.origin) : null;
  }

  isSpaActive(): boolean {
    return this.spaEnabled;
  }

  isReady(): boolean {
    return this.ready && Boolean(getViewerIndex()) && Boolean(this.screens);
  }

  /** Ensure the bundled screen registry is loaded so open-tab snapshot updates can re-render atomically. */
  async ensureScreens(): Promise<ScreenRegistry | null> {
    if (this.screens) return this.screens;
    try {
      const m = await import('./screens/index.ts');
      this.screens = m.renderScreen;
      return this.screens;
    } catch {
      return null;
    }
  }

  /** True when the reader is viewing an individual proof or issue (page or drawer) and should not be replaced mid-scroll. */
  isReadingProof(): boolean {
    const route = this.panel() ?? this.page();
    return route?.kind === 'change' || route?.kind === 'issue';
  }

  /** A confirmed withdrawal takes effect even when the screen bundle cannot load. */
  clearWithdrawals(version: SnapshotVersion, nextIndex: ViewerIndex): boolean {
    const route = this.page();
    if ([route, this.panel()].some((shown) => shown && !routeExistsInIndex(shown, nextIndex))) {
      this.applySnapshotUpdate(version, nextIndex, { force: true });
      return true;
    }
    // Server-rendered lists and related findings may be visible before there
    // is an old in-memory index to diff. Remove just the affected rows until
    // the new screen is ready to render all its links and totals together.
    if (route?.section === 'issues' && (!this.screens || !getViewerIndex())) {
      for (const link of document.querySelectorAll<HTMLAnchorElement>('main a[href^="/issues/"]')) {
        const target = parseViewerRoute(new URL(link.href));
        if (target?.kind === 'issue' && !routeExistsInIndex(target, nextIndex)) {
          (link.closest('li') ?? link).remove();
        }
      }
    }
    return false;
  }

  /**
   * Atomically adopt a prefetched ViewerIndex for a newer snapshot, or defer when the user is
   * actively reading a proof mid-scroll so we offer its updated assessment instead.
   */
  applySnapshotUpdate(
    version: SnapshotVersion,
    nextIndex: ViewerIndex,
    opts: { force?: boolean } = {},
  ): 'applied' | 'deferred' {
    const curRoute = this.page();
    const removed = new Set<string>();
    for (const id of getViewerIndex()?.regressionsById.keys() ?? []) {
      if (!nextIndex.regressionsById.has(id)) removed.add(id);
    }
    if (curRoute?.kind === 'issue' && !routeExistsInIndex(curRoute, nextIndex)) removed.add(curRoute.id);
    // A withdrawn page or alias must not remain reachable through the old
    // in-memory index while the reader is considering an unrelated update.
    if (!removed.size && !opts.force && this.isReadingProof()) {
      store.offerSnapshotUpdate({ version, index: nextIndex });
      return 'deferred';
    }

    const guarded = document.documentElement.dataset.guarded === '1';
    if (guarded) {
      // The previous generation's card and figure hashes have no standing.
      this.navSeq += 1;
      this.drawer?.hideHint();
      if (!this.drawer?.isOpen()) this.drawer?.closeSilent();
      this.bootstrap.ogCards = {};
      this.bootstrap.summaryHashes = {};
      delete document.documentElement.dataset.ogCards;
      delete document.documentElement.dataset.summaryHashes;
      document.querySelectorAll('meta[property^="og:image"]').forEach(m => m.remove());
    }
    const prevScroll = window.scrollY;
    const prevFocus = this.captureActiveFocusKey();
    for (const id of removed) delete this.bootstrap.ogCards['issues/' + id];

    adoptViewerVersion(version, nextIndex);
    store.setActiveVersion(version);
    this.ready = Boolean(this.screens);
    this.updateFooterProvenance(nextIndex);

    // News changes the page where it stands. A withdrawal replaces it outright, so nothing withdrawn can linger.
    const quietly = guarded ? undefined : { news: true, settle: this.holdPlace() };

    // Re-render current screen in place (preserving period, filters, scroll, focus, and selected agent).
    // On /live, avoid tearing down an active <agent-log> scrollback; let live elements update reactively.
    if (curRoute && curRoute.kind !== 'live') {
      if (curRoute.kind === 'change' && !routeExistsInIndex(curRoute, nextIndex)) {
        this.drawer?.closeSilent();
        const main = document.querySelector('main');
        if (main) main.innerHTML = '<h1>Proof unavailable</h1><a href="/proofs">All proofs</a>';
        this.mountedMainUrl = curRoute.canonical;
        this.applyHeadMeta('Proof unavailable', 'Proof unavailable', '', curRoute.canonical, 'proofs', 'proofs');
      } else if (curRoute.kind === 'issue' && removed.has(curRoute.id)) {
        // Clear withdrawn finding pages immediately, even before the screen bundle warms.
        this.drawer?.closeSilent();
        const main = document.querySelector('main');
        if (main) main.innerHTML = '<h1>Finding unavailable</h1><a href="/issues">All findings</a>';
        this.mountedMainUrl = curRoute.canonical;
        this.applyHeadMeta('Finding unavailable', 'Finding unavailable', '', curRoute.canonical, 'home', 'issues');
        document.querySelector('meta[property="og:image:alt"]')?.remove();
      } else if (curRoute.kind === 'brief' && !routeExistsInIndex(curRoute, nextIndex)) {
        // A removed or rebound document must not survive via the DOM or a previous URL.
        this.drawer?.closeSilent();
        const main = document.querySelector('main');
        if (main) main.textContent = nextIndex.doc.meta.coverage?.brief === 'partial'
          ? 'Brief pending publication' : 'Brief unavailable';
        document.title = `Brief unavailable · ${nextIndex.doc.meta.tenant.name}`;
      } else if (this.screens) {
        this.commitMainScreen(nextIndex, curRoute, quietly);
        if (guarded) window.scrollTo(0, prevScroll);
        if (prevFocus && document.activeElement === document.body) this.restoreFocus(prevFocus);
      }
    }
    // The drawer is checked in its own right: a proof withdrawn while it is open there says so at once.
    this.drawer?.refreshWithIndex?.(nextIndex);

    return 'applied';
  }

  /** Whatever the reader is looking at stays put while the page above it grows or shrinks. */
  private holdPlace(): () => void {
    if (window.scrollY < 1) return () => {};
    const y = (el: Element) => el.getBoundingClientRect().top;
    const at = [...document.querySelectorAll('main :is([data-row], h2, h3, p)')].find((el) => y(el) >= 0);
    const was = at ? y(at) : 0;
    return () => {
      if (at?.isConnected) window.scrollBy(0, y(at) - was);
    };
  }

  /** Apply a deferred snapshot update (e.g., when the user clicks "Apply update" on a proof page). */
  applyPendingUpdate(): boolean {
    const pending = store.pendingUpdate;
    if (!pending) return false;
    this.applySnapshotUpdate(pending.version, pending.index, { force: true });
    return true;
  }

  private captureActiveFocusKey(): string | undefined {
    const el = document.activeElement as HTMLElement | null;
    if (!el || !el.closest('main')) return undefined;
    if (el.dataset.outcomeKey) return `outcome:${el.dataset.outcomeKey}`;
    if (el.dataset.explore) return `explore:${el.dataset.explore}`;
    if (el.dataset.exploreChange) return `change:${el.dataset.exploreChange}`;
    const h = el.getAttribute('href');
    if (h) return `href:${h}`;
    return undefined;
  }

  private updateFooterProvenance(idx: ViewerIndex) {
    const el = document.querySelector<HTMLElement>('[data-snap-provenance]');
    if (!el) return;
    const meta = idx.doc.meta;
    const sha = meta.source.sha;
    const commitUrl = sha ? `${meta.tenant.repository.replace(/\/$/, '')}/commit/${sha}` : null;
    el.innerHTML = `Snapshot · ${escHtml(dayMonthYear(meta.asOf))}, ${hhmm(meta.asOf)} UTC${commitUrl ? ` · <a href="${escHtml(commitUrl)}"><code>${escHtml(sha!.slice(0, 7))}</code></a>` : ''}`;
  }

  /** Start or join parallel preparation of ViewerDocV1, all route renderers, and fonts. */
  ensureWarm(deliberate = false): Promise<boolean> {
    if (this.isReady()) return Promise.resolve(true);
    if (this.warmupPromise) {
      if (deliberate) void warmViewer(true);
      return this.warmupPromise;
    }
    if (!viewerUrl()) return Promise.resolve(false);
    if (!deliberate && (document.hidden || isConstrainedNetwork())) return Promise.resolve(false);

    this.warmupStarted = true;
    const p = Promise.all([
      warmViewer(deliberate),
      this.screens ? Promise.resolve(this.screens) : import('./screens/index.ts').then((m) => (this.screens = m.renderScreen)),
      this.warmFonts(),
    ])
      .then(([idx, screenFn]) => {
        if (idx && typeof screenFn === 'function') {
          this.ready = true;
          if (!this.readyMarked) {
            this.readyMarked = true;
            try {
              performance.mark('viewer:ready');
            } catch {
              // ignore
            }
          }
          return true;
        }
        this.warmupPromise = null;
        return false;
      })
      .catch(() => {
        this.warmupPromise = null;
        return false;
      });
    this.warmupPromise = p;
    return p;
  }

  private scheduleWarmup() {
    if (!viewerUrl()) return;
    if (document.hidden) {
      armVisibilityWarmup(() => void this.ensureWarm(false));
      return;
    }
    if (isConstrainedNetwork()) return;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (!this.warmupStarted && !document.hidden && !isConstrainedNetwork()) {
          void this.ensureWarm(false);
        }
      });
    });
  }

  private async warmFonts(): Promise<void> {
    const fonts = document.fonts;
    if (!fonts || typeof fonts.load !== 'function') return;
    await Promise.allSettled(REQUIRED_FONTS.map((spec) => fonts.load(spec)));
  }

  getCurrentState(): ViewerEntryState {
    const cur = this.nav?.currentEntry;
    return readViewerState(cur?.getState()) ?? PAGE;
  }

  /** Persist transient fields (search query, pagination, scroll, focus, disclosures) on current entry. */
  patchCurrentEntry(patch: Partial<ViewerEntryState>): void {
    this.saveEntry({ ...this.getCurrentState(), ...patch });
  }

  private saveEntry(state: ViewerEntryState): void {
    const cur = this.nav?.currentEntry;
    if (!cur) return;
    try {
      this.nav!.updateCurrentEntry({ state: mergeRawState(cur.getState(), state) });
    } catch {
      // ignore if browser disallows updating during transition
    }
  }

  private onWindowScroll = () => {
    if (!this.nav?.currentEntry || this.drawer?.isOpen()) return;
    clearTimeout(this.scrollTimer);
    this.scrollTimer = window.setTimeout(this.notePlace, 120);
  };

  private notePlace = () => {
    if (!this.drawer?.isOpen()) this.patchCurrentEntry({ scrollMain: window.scrollY });
  };

  /** Firefox drops a note made in the history entry this late, so the last one goes in this tab's storage. */
  private leavePlace = () => {
    try {
      sessionStorage.setItem(PLACE_KEY, JSON.stringify([this.nav!.currentEntry!.key, window.scrollY]));
    } catch {
      // storage is blocked: the note in the entry will do
    }
  };

  /** After a refresh, go to where the reader was. Safari's own idea of that is often out of date. */
  private returnToPlace(): void {
    history.scrollRestoration = 'manual';
    let y = this.getCurrentState().scrollMain;
    try {
      const [key, last] = JSON.parse(sessionStorage.getItem(PLACE_KEY)!) ?? [];
      if (key === this.nav!.currentEntry!.key) y = last;
    } catch {
      // as above
    }
    if (typeof y === 'number') window.scrollTo(0, y);
  }

  /** Open or drill into the contextual proof drawer via Navigation API. */
  openDrawer(
    url: string,
    opts: {
      drawerKind: 'list' | 'projects' | 'change' | 'step';
      drawerMode?: 'outcome' | 'claims' | 'changes' | 'pulls' | 'project';
      period?: ViewerEntryState['period'];
      stepIndex?: number;
      triggerFocusKey?: string;
      /** Shown while the content is still on its way. */
      title?: string;
    },
  ): boolean {
    if (!this.spaEnabled || !this.nav) return false;
    const cur = this.nav.currentEntry;
    if (!cur) return false;
    const curState = this.getCurrentState();

    // Persist departing entry's scroll, focus and drawer state before navigating.
    const departingPatch: Partial<ViewerEntryState> = {};
    if (opts.triggerFocusKey) departingPatch.focusKey = opts.triggerFocusKey;
    if (curState.presentation === 'page') {
      departingPatch.scrollMain = window.scrollY;
    } else if (curState.presentation === 'drawer' && this.drawer) {
      Object.assign(departingPatch, this.drawer.captureState());
    }
    this.patchCurrentEntry(departingPatch);

    const originKey = curState.presentation === 'page' ? cur.key : curState.originKey;
    const historyMode: 'push' | 'replace' = curState.presentation === 'peek' ? 'replace' : 'push';

    const nextState: ViewerEntryState = {
      v: 2,
      presentation: 'drawer',
      panel: canonicalPath(new URL(url, location.origin)),
      originKey,
      drawerKind: opts.drawerKind,
      drawerMode: opts.drawerMode,
      period: opts.period,
      stepIndex: opts.stepIndex,
      q: '',
      limit: 20,
      scrollPanel: 0,
      scrollMain: window.scrollY,
    };
    // Exactly the same address: a change of its #row alone would count as a jump within the page.
    const next = { url: location.href, state: nextState, history: historyMode };
    if (this.isReady()) this.go(next);
    else this.hold({ ...next, title: opts.title ?? '' });
    return true;
  }

  /** Open a touch preview bottom-sheet; Back dismisses it without leaving the viewer. */
  openPeek(peek: PeekPayload, triggerFocusKey?: string): boolean {
    if (!this.spaEnabled || !this.nav) return false;
    const cur = this.nav.currentEntry;
    if (!cur) return false;
    const curState = this.getCurrentState();
    if (curState.presentation === 'page') {
      this.patchCurrentEntry({
        scrollMain: window.scrollY,
        ...(triggerFocusKey ? { focusKey: triggerFocusKey } : {}),
      });
    }
    const originKey = curState.presentation === 'page' ? cur.key : curState.originKey;
    const nextState: ViewerEntryState = {
      v: 2,
      presentation: 'peek',
      originKey,
      peek,
      scrollMain: window.scrollY,
    };
    begin(this.nav.navigate(location.href, {
      state: mergeRawState(null, nextState),
      history: curState.presentation === 'peek' ? 'replace' : 'push',
      info: { source: 'peek' },
    }));
    return true;
  }

  /** Leave for the full page of what a drawer or preview shows. */
  promoteToPage(url: string): boolean {
    if (!this.spaEnabled || !this.nav) return false;
    const curState = this.getCurrentState();
    if (curState.presentation === 'drawer' && this.drawer) {
      this.patchCurrentEntry(this.drawer.captureState());
    }
    const next = { url: new URL(url, location.origin).href, state: PAGE, history: curState.presentation === 'peek' ? 'replace' : 'push' } as const;
    if (this.isReady()) this.go(next);
    else this.hold({ ...next, title: '' });
    return true;
  }

  /** Drawer Back button: always traverses exactly one real history entry. */
  drawerBack(): void {
    if (!this.nav) {
      this.drawer?.leave();
      return;
    }
    const cur = this.nav.currentEntry;
    const entries = this.nav.entries();
    if (cur && cur.index > 0 && entries[cur.index - 1]) {
      begin(this.nav.back());
    } else {
      this.closeDrawer();
    }
  }

  /** Close or Escape: traverse directly to the verified opening entry for this drawer session. */
  closeDrawer(): void {
    this.held = null; // closing a panel that is still waiting cancels it
    if (!this.nav?.currentEntry) {
      this.drawer?.leave();
      return;
    }
    const cur = this.nav.currentEntry;
    const state = this.getCurrentState();
    if (state.presentation === 'page') {
      this.drawer?.leave();
      return;
    }
    const originKey = state.originKey;
    if (originKey) {
      const entries = this.nav.entries();
      const target = entries.find((e) => e.key === originKey);
      const targetState = target ? readViewerState(target.getState()) : null;
      if (target && target.index < cur.index && (!targetState || targetState.presentation === 'page')) {
        begin(this.nav.traverseTo(originKey, { info: { source: 'close-drawer' } }));
        return;
      }
    }
    // Nothing of ours to go back to, so this entry becomes the page it stands on.
    this.saveEntry(PAGE);
    this.drawer?.leave();
  }

  /** Safari leaves the state off a Back or Forward destination, but the history entry itself has it. */
  private destinationState(destination: NavigateEventLike['destination']): ViewerEntryState | null {
    const entry = destination.key ? this.nav?.entries().find((e) => e.key === destination.key) : undefined;
    return readViewerState(destination.getState()) ?? readViewerState(entry?.getState());
  }

  private onNavigate = (rawEvent: Event) => {
    const e = rawEvent as NavigateEventLike;
    if (this.bypassOnce) {
      this.bypassOnce = false;
      return;
    }
    // Safari also calls it a jump within the page when a #row is dropped from the address, but would load the page.
    const jump = e.hashChange && e.destination.sameDocument;
    if (!e.canIntercept || jump || e.downloadRequest || e.formData) return;
    if (e.navigationType === 'reload') return;

    const info = e.info as { liveShowOnly?: boolean; row?: string; typing?: boolean } | undefined;
    if (info?.liveShowOnly) {
      // <agent-log> already toggled data-io in place; accept URL replacement without re-rendering <main>.
      this.mountedMainUrl = canonicalPath(new URL(e.destination.url));
      e.intercept({ focusReset: 'manual', scroll: 'manual', handler() {} });
      return;
    }

    let idx = getViewerIndex();
    const destUrl = new URL(e.destination.url);
    if (destUrl.origin !== location.origin) return;
    if (!this.isReady() || !idx || !this.screens) return this.beforeReady(e, destUrl);

    const route = parseViewerRoute(destUrl);
    if (!route) return;
    if (info?.row) route.hash = info.row;

    let destState = this.destinationState(e.destination) ?? PAGE;
    if (destState.presentation === 'peek' && document.documentElement.dataset.guarded === '1') destState = PAGE;

    // If a newer snapshot was deferred while reading a proof and the user navigates away, adopt it atomically now.
    const pending = store.pendingUpdate;
    const next = this.panel(destState) ?? route;
    const adopt = pending && next.canonical !== (this.panel() ?? this.page())?.canonical && next.kind !== 'change' && next.kind !== 'issue';
    if (adopt) {
      adoptViewerVersion(pending.version, pending.index);
      store.setActiveVersion(pending.version);
      this.updateFooterProvenance(pending.index);
      idx = pending.index;
    }

    if (!routeExistsInIndex(route, idx)) return;

    // Non-canonical push/replace (e.g. unknown query params): let edge redirect or normalize cleanly.
    if (destState.presentation === 'page' && e.navigationType !== 'traverse' && destUrl.pathname + destUrl.search !== route.canonical) {
      return;
    }
    if (this.isAdjustment(e, route)) {
      e.preventDefault();
      queueMicrotask(() => this.go({ url: destUrl.href, state: PAGE, history: 'replace' }));
      return;
    }
    const stale = adopt && route.canonical === this.mountedMainUrl;

    const navId = ++this.navSeq;
    const isTraverse = e.navigationType === 'traverse';
    const wasDrawerOpen = Boolean(this.drawer?.isOpen());
    const animated = Boolean(e.hasUAVisualTransition);
    const back = isTraverse && e.destination.index < (this.nav?.currentEntry?.index ?? 0);

    // Capture departing entry scroll/drawer state before commit where allowed.
    const curState = this.getCurrentState();
    if (curState.presentation === 'page') {
      this.patchCurrentEntry({ scrollMain: window.scrollY });
    } else if (curState.presentation === 'drawer' && this.drawer) {
      this.patchCurrentEntry(this.drawer.captureState());
    }

    e.intercept({
      focusReset: 'manual',
      scroll: 'manual',
      handler: () => {
        if (navId !== this.navSeq || e.signal.aborted) return;
        try {
          this.commit(idx, route, destState, { navId, isTraverse, wasDrawerOpen, animated, back, typing: info?.typing });
          if (stale) this.commitMainScreen(idx, route, { news: true, settle: this.holdPlace() });
        } catch {
          // Recover once via native document navigation without creating an interception loop.
          this.bypassOnce = true;
          location.assign(destUrl.href);
        }
      },
    });
  };

  /** A link to another view of this same page. */
  private isAdjustment(e: NavigateEventLike, to: ViewerRoute): boolean {
    return e.navigationType === 'push' && e.cancelable && !this.destinationState(e.destination) && this.getCurrentState().presentation === 'page' && adjusts(this.page(), to);
  }

  /** Navigation before the app is ready: previews work already, and everything else is held. */
  private beforeReady(e: NavigateEventLike, url: URL): void {
    const route = parseViewerRoute(url);
    if (!route) return;
    const state = this.destinationState(e.destination) ?? PAGE;
    const isTraverse = e.navigationType === 'traverse';
    if (isTraverse ? e.destination.sameDocument : state.presentation === 'peek') {
      e.intercept({ focusReset: 'manual', scroll: 'manual', handler: () => this.resume(route, state, { animated: e.hasUAVisualTransition }) });
      return;
    }
    if (isTraverse || url.pathname + url.search !== route.canonical) return;
    if (!this.canHold() || !e.cancelable) return this.showPageWaiting(route); // an ordinary page load, acknowledged
    e.preventDefault();
    const replace = e.navigationType === 'replace' || this.isAdjustment(e, route);
    this.hold({ url: url.href, state, history: replace ? 'replace' : 'push', title: '' });
  }

  /** The address and history are already right: show what they say, waiting for the data only if it is needed. */
  private resume(route: ViewerRoute, state: ViewerEntryState, how: { instant?: boolean; animated?: boolean }): void {
    this.held = null;
    const mounted = route.canonical === this.mountedMainUrl;
    if (mounted && state.presentation === 'peek') {
      this.drawer?.renderEntry(null, route, state, { showBack: false, isTraverse: false, navId: ++this.navSeq, travel: 'none', instant: how.instant });
      this.saveEntry(state);
    } else if (mounted && state.presentation === 'page') {
      this.waiting.cancel();
      this.drawer?.leave(how.animated);
      this.restoreFocus(state.focusKey);
    } else {
      this.hold({ url: new URL(route.canonical + route.hash, location.origin).href, state, history: 'none', title: '' }, how.instant);
    }
  }

  /** On a data-saving connection, load just the next page unless the download is already under way. */
  canHold(): boolean {
    return this.spaEnabled && (this.warmupPromise !== null || !isConstrainedNetwork());
  }

  /** Links change the page in place, now or as soon as the data arrives. Otherwise they load pages. */
  changesInPlace(): boolean {
    return this.spaEnabled && (this.isReady() || this.canHold());
  }

  /** For someone typing in a list: marks it as waiting, and never loads a page, which would take the box away mid-word. */
  async waitForData(): Promise<boolean> {
    this.showPageWaiting(this.mountedRoute()!);
    const arrived = (await this.ensureWarm(true)) || (await this.ensureWarm(true)); // once more, in case a request was dropped
    if (!arrived && !this.held) this.waiting.cancel();
    return arrived;
  }

  /** Show another view of this page, such as different filters. While `typing`, the form is left alone. */
  adjust(url: string, info: { typing?: boolean } = {}): void {
    begin(this.nav!.navigate(url, { history: 'replace', info }));
  }

  /** Show where the reader is going now, and take them there when the data arrives. */
  private hold(next: HeldNavigation, instant = false): void {
    this.waiting.cancel();
    this.closeOverlays(parseViewerRoute(next.url, location.origin)!, next.state);
    this.held = next;
    if (next.state.presentation === 'drawer') this.drawer?.showWaiting(next.state, next.title, { instant });
    else {
      this.drawer?.leave();
      this.showPageWaiting(parseViewerRoute(next.url, location.origin)!);
    }
    void this.complete(next);
  }

  private async complete(next: HeldNavigation): Promise<void> {
    const arrived = await Promise.race([
      this.ensureWarm(true),
      new Promise<boolean>((done) => setTimeout(done, GIVE_UP_MS, false)),
    ]);
    if (this.held !== next) return; // closed, or replaced by a newer choice
    const step = nextStep(arrived, navigator.onLine);
    const inDrawer = next.state.presentation === 'drawer';
    const here = next.history === 'none';
    if (step === 'show') {
      this.held = null;
      this.go(next);
    } else if (inDrawer && step === 'explain') {
      this.drawer?.showWaiting(next.state, next.title, { offline: true });
      addEventListener('online', () => this.retryHeld(next), { once: true });
    } else if (inDrawer && here) {
      this.closeDrawer();
      toast("That panel couldn't be reopened. Try opening it again.", 5000);
    } else if (here || step === 'load') {
      this.held = null;
      this.bypassOnce = true;
      if (here) location.reload();
      else location.assign(next.state.panel ?? next.url);
    } else {
      this.held = null;
      this.waiting.cancel();
      toast("You're offline, so that page can't load yet.", 5000);
    }
  }

  retryHeld(held = this.held): void {
    if (held && held === this.held) this.hold(held);
  }

  private go({ url, state, history }: Omit<HeldNavigation, 'title'>): void {
    if (history === 'none') {
      const route = parseViewerRoute(url, location.origin)!;
      this.commit(getViewerIndex()!, route, state, { navId: ++this.navSeq, isTraverse: true, wasDrawerOpen: false, animated: false, back: false });
      return;
    }
    const to = new URL(url);
    const info = { row: to.hash };
    // "Show more" goes to its first new row once. Left in the address, Safari would jump there on every refresh.
    if (history === 'replace' && state.presentation === 'page') to.hash = '';
    begin(this.nav!.navigate(to.href, { state: mergeRawState(null, state), history, info }));
  }

  private showPageWaiting(route: ViewerRoute): void {
    const inPlace = sharesFrame(this.mountedRoute(), route);
    const dashboard = route.kind === 'home' || route.kind === 'factory';
    this.waiting.start(!inPlace ? 'page' : isList(route) || isPortfolio(route) ? 'list' : dashboard ? 'dashboard' : 'page', () => (inPlace ? this.markChoice(route.canonical) : this.markSection(route.section)));
  }

  /** Move the marker to a choice on this screen (a period, tab or sort), returning how to move it back. */
  private markChoice(canonical: string): () => void {
    const main = document.getElementById('main')!;
    const next = [...main.querySelectorAll<HTMLAnchorElement>('[data-marker] > a:not([aria-current])')].find((a) => a.pathname + a.search === canonical);
    const old = next?.parentElement!.querySelector(':scope > [aria-current]');
    if (!next || !old) return () => {};
    const current = old.getAttribute('aria-current')!;
    const move = (from: Element, to: Element) =>
      slideMarkers(main, () => {
        from.removeAttribute('aria-current');
        to.setAttribute('aria-current', current);
      });
    move(old, next);
    return () => move(next, old);
  }

  private commit(
    idx: ViewerIndex,
    route: ViewerRoute,
    state: ViewerEntryState,
    meta: { navId: number; isTraverse: boolean; wasDrawerOpen: boolean; animated: boolean; back: boolean; typing?: boolean },
  ) {
    this.held = null;
    this.waiting.arrive();
    this.drawer?.hideHint();
    this.closeOverlays(route, state);

    if (state.presentation !== 'page') {
      const mounted = route.canonical === this.mountedMainUrl;
      const y = mounted ? window.scrollY : (state.scrollMain ?? 0);
      if (!mounted) this.commitMainScreen(idx, route);
      this.scrollBack(y, route, meta.navId);
      this.drawer?.renderEntry(idx, this.panel(state) ?? route, state, {
        showBack: this.canGoBackInsideDrawer(state),
        isTraverse: meta.isTraverse,
        navId: meta.navId,
        travel: meta.animated ? 'none' : meta.back ? 'back' : 'deeper',
      });
      // Firefox forgets what navigate() was given when the page is refreshed, but keeps this.
      this.patchCurrentEntry({});
      return;
    }

    // Standalone page presentation
    this.drawer?.leave(meta.animated);
    const targetUrlKey = route.canonical;
    const mainAlreadyMounted = targetUrlKey === this.mountedMainUrl && meta.wasDrawerOpen;

    const from = this.mountedRoute();
    const toward = direction(from, route);
    const main = document.getElementById('main')!;
    const list = isList(route) || isPortfolio(route);
    const inPlace = !mainAlreadyMounted && sharesFrame(from, route) && (list || !route.hash);
    const hadFocus = main.contains(document.activeElement);

    if (inPlace) {
      const y = window.scrollY;
      const footerBelow = isPortfolio(route) && main.getBoundingClientRect().bottom > innerHeight - 1;
      this.commitMainScreen(idx, route, { direction: toward, settle: () => list && this.settleList(route, state, meta, y, footerBelow) });
      if (!meta.typing) for (const form of main.querySelectorAll('form')) form.reset(); // back to the choices this address names
    }
    else if (!mainAlreadyMounted) {
      this.commitMainScreen(idx, route);
      if (!meta.animated) for (const el of main.children) arrive(el, toward);
    }
    // Focus and scroll management
    if (inPlace) {
      // "Show more" links to the first new row. Otherwise focus stays put, unless its control has gone.
      const row = list && !meta.isTraverse && route.hash ? document.getElementById(route.hash.slice(1)) : null;
      row?.setAttribute('tabindex', '-1');
      const lost = hadFocus && !main.contains(document.activeElement) ? (main.querySelector<HTMLElement>('.filters-btn') ?? main) : null;
      (row ?? lost)?.focus({ preventScroll: true });
      return;
    }
    if (mainAlreadyMounted) {
      // Returning from drawer to mounted page behind it: restore opening trigger focus if known.
      this.scrollBack(window.scrollY, route, meta.navId);
      this.restoreFocus(state.focusKey);
      return;
    }

    // Going back returns to where the reader was, even if the address also names a row.
    if (route.hash && !(meta.isTraverse && typeof state.scrollMain === 'number')) {
      const targetId = decodeURIComponent(route.hash.slice(1));
      const el = targetId ? document.getElementById(targetId) : null;
      if (el) {
        el.scrollIntoView({ behavior: 'auto', block: 'start' });
        if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
        el.focus({ preventScroll: true });
        return;
      }
    }

    if (meta.isTraverse) {
      if (typeof state.scrollMain === 'number') {
        this.scrollBack(state.scrollMain, route, meta.navId);
      }
      if (!this.restoreFocus(state.focusKey)) {
        document.getElementById('main')?.focus({ preventScroll: true });
      }
      return;
    }

    window.scrollTo(0, 0);
    document.getElementById('main')?.focus({ preventScroll: true });
  }

  private mountedRoute(): ViewerRoute | null {
    return parseViewerRoute(this.mountedMainUrl, location.origin);
  }

  private scrollBack(y: number, route: ViewerRoute, navId: number): void {
    window.scrollTo(0, y);
    // Safari then jumps to a row named in the address, even though scrolling is ours. Undo that before it is drawn.
    if (route.hash) requestAnimationFrame(() => navId === this.navSeq && window.scrollTo(0, y));
  }

  /** A changed list stays where it is while its toolbar is in view. Back returns to where the reader was. */
  private settleList(route: ViewerRoute, state: ViewerEntryState, meta: { isTraverse: boolean; navId: number }, y: number, footerBelow: boolean): void {
    const main = document.getElementById('main')!;
    main.style.minHeight = '';
    if (meta.isTraverse) return this.scrollBack(state.scrollMain ?? 0, route, meta.navId);
    const toolbar = document.querySelector('.ph-head .toolbar')?.getBoundingClientRect();
    const inView = !toolbar || (toolbar.bottom > 64 && toolbar.top < innerHeight);
    if (!route.hash && !inView) return window.scrollTo(0, 0);
    // A much shorter list would pull the page down under the reader's hands, so it keeps the room it needs to stay put.
    // While searching, the footer stays out of sight too, instead of jumping in and out as the list grows and shrinks.
    // Measured from the page itself: its scroll height still counts copies of old rows that are fading out (ledger.ts).
    const end = (footerBelow ? main : document.body).getBoundingClientRect().bottom + window.scrollY;
    const short = y + innerHeight - end;
    if (short > 0) main.style.minHeight = `${main.offsetHeight + short}px`;
    window.scrollTo(0, y);
  }

  private canGoBackInsideDrawer(state: ViewerEntryState): boolean {
    if (state.presentation !== 'drawer' || !this.nav?.currentEntry) return false;
    const cur = this.nav.currentEntry;
    if (cur.index <= 0) return false;
    const prev = this.nav.entries()[cur.index - 1];
    if (!prev) return false;
    const prevState = readViewerState(prev.getState());
    return Boolean(prevState && prevState.presentation === 'drawer');
  }

  private commitMainScreen(idx: ViewerIndex, route: ViewerRoute, inPlace?: Parameters<typeof updateInPlace>[2]) {
    const ctx: ScreenRenderContext = {
      dataBase: this.bootstrap.dataBase,
      summaryHashes: this.bootstrap.summaryHashes,
    };
    const res = this.screens?.(route, idx, ctx);
    if (!res) throw new Error(`No screen rendered for ${route.canonical}`);
    const main = document.getElementById('main');
    if (!main) throw new Error('Missing #main');
    if (inPlace) updateInPlace(main, res.html, inPlace);
    else {
      main.style.minHeight = '';
      main.innerHTML = res.html;
    }
    this.mountedMainUrl = route.canonical;
    this.applyHeadMeta(res.fullTitle, res.title, res.description, route.canonical, res.ogKey, res.section);
    this.applyShellChrome(res.section, Boolean(res.fastPoll), Boolean(res.fabAboveFooter));
  }

  private applyHeadMeta(
    fullTitle: string,
    ogTitle: string,
    description: string,
    canonicalPathStr: string,
    ogKey: string,
    section: ViewerSection,
  ) {
    document.title = fullTitle;
    const canonHref = new URL(canonicalPathStr, location.origin).href;
    const canonEl = document.querySelector<HTMLLinkElement>('link[rel="canonical"]');
    if (canonEl) canonEl.href = canonHref;
    const descEl = document.querySelector<HTMLMetaElement>('meta[name="description"]');
    if (descEl) descEl.content = description;
    const ogTitleEl = document.querySelector<HTMLMetaElement>('meta[property="og:title"]');
    if (ogTitleEl) ogTitleEl.content = section === 'home' ? (getViewerIndex()?.doc.meta.tenant.name ?? ogTitle) : ogTitle;
    const ogDescEl = document.querySelector<HTMLMetaElement>('meta[property="og:description"]');
    if (ogDescEl) ogDescEl.content = description;
    const ogUrlEl = document.querySelector<HTMLMetaElement>('meta[property="og:url"]');
    if (ogUrlEl) ogUrlEl.content = canonHref;
    const cardHash = this.bootstrap.ogCards[ogKey] ?? this.bootstrap.ogCards.home;
    const ogImgEl = document.querySelector<HTMLMetaElement>('meta[property="og:image"]');
    if (ogImgEl && cardHash) ogImgEl.content = `${this.bootstrap.ogBase}/og/${cardHash}.png`;
  }

  /** Point the navigation at a section, returning how to point it back. */
  private markSection(section: ViewerSection): () => void {
    const before = document.body.dataset.section as ViewerSection;
    const moved = document.body.dataset.section !== section;
    document.body.dataset.section = section;
    const sectionHref: Record<ViewerSection, string> = {
      home: '/',
      proofs: '/proofs',
      factory: '/factory',
      trends: '/trends',
      queue: '/queue',
      about: '/about',
      issues: '/issues',
      live: '/live',
      briefs: '/briefs',
    };
    const activeHref = sectionHref[section];
    const wordmark = document.querySelector<HTMLAnchorElement>('header .wordmark');
    if (wordmark) {
      if (section === 'home') wordmark.setAttribute('aria-current', 'page');
      else wordmark.removeAttribute('aria-current');
    }
    const markCurrent = () => {
      document
        .querySelectorAll<HTMLAnchorElement>('header .nav a, #more-menu a, #burger-menu a, #menu .sheet-nav a')
        .forEach((a) => {
          const path = a.getAttribute('href') || '';
          const match = Boolean(activeHref) && path === activeHref;
          if (match) a.setAttribute('aria-current', 'page');
          else a.removeAttribute('aria-current');
        });
    };
    const header = document.querySelector('header');
    if (moved && header) slideMarkers(header, markCurrent);
    else markCurrent();
    return () => this.markSection(before);
  }

  private applyShellChrome(section: ViewerSection, fastPoll: boolean, fabAboveFooter: boolean) {
    this.markSection(section);
    const fab = document.querySelector<HTMLElement>('.fab');
    if (fab) fab.classList.toggle('above-footer', fabAboveFooter);
    setLivePollingMode(fastPoll);
  }

  /** Menus close when the reader goes somewhere. The filter panel stays while it is changing the list beside it. */
  private closeOverlays(to: ViewerRoute, state: ViewerEntryState) {
    const filtering = state.presentation === 'page' && adjusts(this.mountedRoute(), to);
    const menu = document.getElementById('menu') as HTMLDialogElement | null;
    if (menu?.open) menu.close();
    for (const id of ['more-menu', 'burger-menu', ...(filtering ? [] : ['filters'])]) {
      const pop = document.getElementById(id) as (HTMLElement & { hidePopover?: () => void }) | null;
      if (pop && typeof pop.hidePopover === 'function') {
        try {
          pop.hidePopover();
        } catch {
          // ignore if not open
        }
      }
    }
  }

  private restoreFocus(focusKey: string | undefined): boolean {
    if (!focusKey) return false;
    let el: HTMLElement | null = null;
    if (focusKey.startsWith('explore:')) {
      el = document.querySelector<HTMLElement>(`main [data-explore="${CSS.escape(focusKey.slice(8))}"]`);
    } else if (focusKey.startsWith('outcome:')) {
      el = document.querySelector<HTMLElement>(`main [data-outcome-key="${CSS.escape(focusKey.slice(8))}"]`);
    } else if (focusKey.startsWith('change:')) {
      el = document.querySelector<HTMLElement>(`main [data-explore-change="${CSS.escape(focusKey.slice(7))}"]`);
    } else if (focusKey.startsWith('href:')) {
      el = document.querySelector<HTMLElement>(`main a[href="${CSS.escape(focusKey.slice(5))}"]`);
    }
    if (el) {
      el.focus({ preventScroll: true });
      return true;
    }
    return false;
  }
}

const NAV_KEY = Symbol.for('loop.viewerNav');
const g = globalThis as Record<symbol, ViewerNavigationController | undefined>;
export const viewerNav: ViewerNavigationController = (g[NAV_KEY] ??= new ViewerNavigationController());
