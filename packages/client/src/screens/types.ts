/**
 * Shared client-side screen contract and Navigation API entry state types.
 */
import type { Period } from '@loop/contract/browse';
import type { ViewerIndex, ViewerRoute, ViewerSection } from '@loop/contract/viewer';

export interface PeekPayload {
  title: string;
  body: string;
  cta: string;
  href: string;
  drawerKind?: 'list' | 'projects' | 'change' | 'step';
  drawerMode?: 'outcome' | 'claims' | 'changes' | 'pulls' | 'project';
  period?: Period;
  changeKey?: string;
  stepIndex?: number;
}

export interface ViewerEntryState {
  /** In version 1 the address was the drawer's own. Those entries now open as the page they name. */
  v: 2;
  presentation: 'page' | 'drawer' | 'peek';
  /** What the drawer shows, as the address of its full page. The entry's own address stays the page behind it. */
  panel?: string;
  /** Verified opening entry key in navigation.entries() for this drawer session. */
  originKey?: string;
  /** Drawer sub-view metadata */
  drawerKind?: 'list' | 'projects' | 'change' | 'step';
  drawerMode?: 'outcome' | 'claims' | 'changes' | 'pulls' | 'project';
  period?: Period;
  stepIndex?: number;
  peek?: PeekPayload;
  /** Persisted transient UI state (updated via navigation.updateCurrentEntry) */
  q?: string;
  limit?: number;
  scrollMain?: number;
  scrollPanel?: number;
  focusKey?: string;
  statementsOpen?: boolean;
}

export interface ScreenRenderContext {
  dataBase: string;
  summaryHashes: Record<string, string>;
}

export interface ScreenResult {
  html: string;
  section: ViewerSection;
  title: string;
  fullTitle: string;
  description: string;
  canonical: string;
  ogKey: string;
  fastPoll?: boolean;
  fabAboveFooter?: boolean;
}

export type ScreenRegistry = (route: ViewerRoute, idx: ViewerIndex, ctx: ScreenRenderContext) => ScreenResult | null;

export interface DrawerEntryOptions {
  showBack: boolean;
  isTraverse: boolean;
  navId: number;
  /** Direction of travel for content already on screen; `none` updates it in place. */
  travel: 'deeper' | 'back' | 'none';
  /** Open without movement, as after a refresh. */
  instant?: boolean;
}

export interface DrawerController {
  /** `idx` may be null for a preview, which carries its own text. */
  renderEntry(
    idx: ViewerIndex | null,
    route: ViewerRoute,
    state: ViewerEntryState,
    opts: DrawerEntryOptions,
  ): void;
  /** Open or grow the panel at once, with the real title if it is known, before its content is ready. */
  showWaiting(state: ViewerEntryState, title: string, how?: { offline?: boolean; instant?: boolean }): void;
  /** Remove the panel and its content at once, as when its proof is withdrawn. */
  closeSilent(): void;
  /** Close for the reader: the page is usable immediately while the panel slides away. */
  leave(instant?: boolean): void;
  isOpen(): boolean;
  refreshWithIndex?(idx: ViewerIndex): void;
  captureState(): Partial<ViewerEntryState>;
  hideHint(): void;
}
