/**
 * <copy-button><button data-copy-from="id">Copy prompt</button></copy-button>
 * Copies the text of the element named by data-copy-from (or data-copy-text), confirms in the button
 * for 2 s, and announces it once in the page's polite status region. The button keeps its width.
 */
import { fadeIn } from './motion.ts';
import { announce } from './toast.ts';

const waiting = new WeakMap<Element, { words: string; timer: number }>();

class CopyButton extends HTMLElement {
  connectedCallback() {
    this.addEventListener('click', this.onClick);
  }
  disconnectedCallback() {
    this.removeEventListener('click', this.onClick);
  }
  private onClick = async (e: Event) => {
    const b = (e.target as Element).closest<HTMLButtonElement>('button');
    if (!b) return;
    const from = b.dataset.copyFrom ? document.getElementById(b.dataset.copyFrom) : null;
    const text = b.dataset.copyText ?? from?.textContent?.trim() ?? '';
    const label = b.querySelector('[data-label]') ?? b;
    // A second press while it says "Copied" must not take that for the button's own label.
    const words = waiting.get(b)?.words ?? label.textContent!;
    clearTimeout(waiting.get(b)?.timer);
    b.style.minWidth = `${b.getBoundingClientRect().width}px`;
    const say = (s: string) => {
      label.textContent = s;
      fadeIn(label);
    };
    let copied = true;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      copied = false;
      if (from) getSelection()?.selectAllChildren(from);
    }
    say(copied ? 'Copied' : "Can't copy");
    announce(copied ? 'Copied to the clipboard.' : from ? "This browser won't copy for you. The text is selected, so you can copy it yourself." : "This browser won't copy for you.");
    const timer = window.setTimeout(() => {
      waiting.delete(b);
      say(words);
    }, 2000);
    waiting.set(b, { words, timer });
  };
}

if (!customElements.get('copy-button')) customElements.define('copy-button', CopyButton);
