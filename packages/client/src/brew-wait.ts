/**
 * <brew-wait since="ISO" then="Still loading.">Loading the log…</brew-wait>
 *
 * Puts a coffee word and the real time waited in front of a plain sentence. With `since`, at once. Without,
 * only after a wait has become noticeable, when `then` also takes the place of the first sentence.
 * Assistive technology gets the plain sentence alone.
 */
import { fadeIn } from './motion.ts';
import { brewing } from './screens/empty.ts';

/** A shorter wait than this isn't worth remarking on. */
const NOTICEABLE_MS = 2500;

class BrewWait extends HTMLElement {
  private timer = 0;
  private from = 0;
  private word = '';

  connectedCallback() {
    this.from = Date.parse(this.getAttribute('since') ?? '');
    if (Number.isFinite(this.from)) return this.tick();
    // How long an agent has been quiet isn't known, so nothing is claimed about it.
    if (this.hasAttribute('since')) return;
    this.from = Date.now();
    this.timer = window.setTimeout(this.tick, NOTICEABLE_MS);
  }

  disconnectedCallback() {
    clearTimeout(this.timer);
  }

  private tick = () => {
    const text = brewing(Date.now() - this.from);
    const word = text.split('…')[0]!;
    let brew = this.querySelector<HTMLElement>('.brew');
    if (!brew) {
      const then = this.getAttribute('then');
      if (then) this.textContent = then;
      brew = document.createElement('b');
      brew.className = 'brew';
      brew.ariaHidden = 'true';
      this.prepend(brew, ' ');
      if (then) fadeIn(this);
    }
    if (brew.textContent !== text) brew.textContent = text;
    if (this.word && word !== this.word) fadeIn(brew);
    this.word = word;
    this.timer = window.setTimeout(this.tick, 1000);
  };
}

if (!customElements.get('brew-wait')) customElements.define('brew-wait', BrewWait);
