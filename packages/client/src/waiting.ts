/**
 * What a reader sees when they choose something before the app has finished loading. The choice is
 * acknowledged at once, in the place it will appear, and filled in when the data arrives. The address
 * changes only then, so there is nothing to undo if it never does.
 */
import { escHtml } from '@loop/contract/format';
import { reducedMotion } from './store.ts';

/** After this long, load the page the ordinary way instead. */
export const GIVE_UP_MS = 6000;

/** Once an early choice has waited: show it, explain why it can't load, or load the page itself. */
export function nextStep(arrived: boolean, online: boolean): 'show' | 'explain' | 'load' {
  return arrived ? 'show' : online ? 'load' : 'explain';
}

const line = (width: number) => `<span class="sk" style="width:${width}%"></span>`;

/** The panel before its content: the title if it is known, and placeholders the size of what is coming. */
export function waitingBody(kind: 'list' | 'projects' | 'change' | 'step', title: string): string {
  const heading = `<h2 id="ed-title">${escHtml(title) || `<span class="sr-only">Loading</span>${line(62)}`}</h2>`;
  const status = '<p class="sk-slow" role="status"><span class="sr-only">Loading. </span><span class="sk-late">Still loading. This is taking longer than usual.</span></p>';
  if (kind === 'list' || kind === 'projects') {
    const row = `<div class="sk-row">${line(46)}${line(88)}</div>`;
    return `${heading}<div class="sk-text">${line(82)}</div><div class="sk sk-field"></div>${status}${row.repeat(6)}`;
  }
  return `<div class="sk-label">${line(44)}</div>${heading}<div class="sk-text">${line(96)}${line(90)}${line(62)}</div>${status}<div class="ed-grid">${`<div class="ed-tile">${line(60)}${line(24)}</div>`.repeat(4)}</div>`;
}

export function offlineBody(title: string): string {
  return `<h2 id="ed-title">${escHtml(title)}</h2>
    <p role="status">You're offline, and this hasn't been downloaded yet. It will appear here when you reconnect.</p>
    <div class="ed-actions"><button type="button" class="btn solid" data-ed-action="retry">Try again</button></div>`;
}

/** The page's own waiting state: current content steps back and a thin bar shows that work is under way. */
export class PageWaiting {
  private undo: (() => void) | null = null;
  private bar: HTMLElement | null = null;
  private since = 0;

  constructor() {
    // A page restored by the browser's Back button must not come back still waiting.
    addEventListener('pageshow', (e) => {
      if (e.persisted) this.cancel();
    });
  }

  /** `mark` points the navigation at the destination and returns how to point it back. */
  start(kind: 'page' | 'dashboard' | 'list', mark: () => () => void): void {
    this.cancel();
    if (!this.bar) {
      this.bar = document.createElement('div');
      this.bar.className = 'wait-bar';
      document.body.appendChild(this.bar);
    }
    this.since = performance.now();
    document.documentElement.dataset.waiting = kind;
    document.getElementById('main')?.setAttribute('aria-busy', 'true');
    this.undo = mark();
  }

  /** The destination is on screen: its marker stays, and the bar runs to the end. */
  arrive(): void {
    if (!this.undo) return;
    this.undo = null;
    const from = getComputedStyle(this.bar!).transform;
    this.clear();
    if (performance.now() - this.since < 200 || reducedMotion()) return;
    this.bar!.animate(
      [{ opacity: 1, transform: from }, { opacity: 1, transform: 'scaleX(1)', offset: 0.6 }, { opacity: 0, transform: 'scaleX(1)' }],
      { duration: 280, easing: 'ease-out' },
    );
  }

  /** The reader changed their mind, or it can't be shown: everything goes back as it was. */
  cancel(): void {
    const undo = this.undo;
    this.undo = null;
    if (!undo) return;
    this.clear();
    undo();
  }

  private clear(): void {
    delete document.documentElement.dataset.waiting;
    document.getElementById('main')?.removeAttribute('aria-busy');
  }
}
