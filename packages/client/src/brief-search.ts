/**
 * <brief-search> around the Briefs search and filter form.
 *
 * It is an ordinary form, so it works without JavaScript. In the app the list follows the typing after a
 * short pause, and the box keeps its text, focus and place. Where a change would load a whole page (older
 * browsers, data saver), it waits for Apply or Enter instead.
 */
import { canonicalPath } from '@loop/contract/canonical';
import { hideToast, toast } from './toast.ts';
import { viewerNav } from './viewer-nav.ts';

/** Shorter than the gap between most keystrokes, so a quick burst becomes one change and nobody waits for it. */
export const TYPING_PAUSE_MS = 90;
/** How long to wait for the data before offering Enter, and between attempts once it has failed. */
const SLOW_MS = 5000;

class BriefSearch extends HTMLElement {
  private timer = 0;
  /** The latest typing hasn't been shown yet, and the reader hasn't gone anywhere else since. */
  private wanted = false;
  private waiting = false;
  private failedAt = -Infinity;
  /** Results can't follow the typing for now, so Enter asks the server for them. */
  private byEnter = false;

  connectedCallback() {
    this.addEventListener('input', this.onInput);
    this.addEventListener('submit', this.onSubmit);
    // Going anywhere else first wins over a search that is still waiting.
    (window as { navigation?: EventTarget }).navigation?.addEventListener('navigate', this.cancel);
    // Typed before the script arrived.
    const box = this.box;
    if (box && box.value !== box.defaultValue) this.onInput({ target: box });
  }

  disconnectedCallback() {
    this.cancel();
    this.removeEventListener('input', this.onInput);
    this.removeEventListener('submit', this.onSubmit);
    (window as { navigation?: EventTarget }).navigation?.removeEventListener('navigate', this.cancel);
  }

  private get box(): HTMLInputElement | null {
    return this.querySelector<HTMLInputElement>('input[type="search"]');
  }

  private cancel = () => {
    clearTimeout(this.timer);
    this.wanted = false;
  };

  private onInput = ({ target }: Pick<Event, 'target'>) => {
    const { box } = this;
    if (!box || target !== box || !viewerNav.changesInPlace()) return;
    this.cancel();
    this.wanted = true;
    this.timer = window.setTimeout(this.search, box.value ? TYPING_PAUSE_MS : 0);
  };

  private search = async () => {
    // One wait serves every key typed during it: what counts is the text in the box when the data arrives.
    if (this.waiting || (!viewerNav.isReady() && !(await this.dataArrives()))) return;
    if (this.wanted) this.show(true);
  };

  private async dataArrives(): Promise<boolean> {
    if (performance.now() - this.failedAt < SLOW_MS) return false;
    this.waiting = true;
    const slow = setTimeout(() => this.offerEnter('Still loading.'), SLOW_MS);
    const arrived = await viewerNav.waitForData();
    clearTimeout(slow);
    this.waiting = false;
    if (!arrived) {
      this.failedAt = performance.now();
      this.offerEnter("Results can't update as you type just now.");
    } else if (this.byEnter) {
      this.byEnter = false;
      hideToast();
    }
    return arrived;
  }

  private offerEnter(why: string): void {
    this.byEnter = true;
    if (this.isConnected) toast(`${why} Press Enter to search.`, 5000);
  }

  private onSubmit = (e: SubmitEvent) => {
    if (!viewerNav.isSpaActive() || (this.byEnter && !viewerNav.isReady())) return;
    e.preventDefault();
    this.show(false);
    // The Search key on a phone puts the keyboard away, so the results can be seen.
    if (document.activeElement === this.box && matchMedia('(pointer: coarse)').matches) this.box!.blur();
  };

  /** Without empty fields the address is one the app knows, so the list changes in place. */
  private show(typing: boolean): void {
    const form = this.querySelector('form')!;
    const url = new URL(form.action);
    for (const [name, value] of new FormData(form)) {
      const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
      if (text) url.searchParams.set(name, text);
    }
    viewerNav.adjust(canonicalPath(url), { typing });
  }
}

if (!customElements.get('brief-search')) customElements.define('brief-search', BriefSearch);
