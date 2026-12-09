/**
 * <copy-button><button data-copy-from="id">Copy prompt</button></copy-button>
 * Copies the text of the element named by data-copy-from (or data-copy-text), confirms in the button
 * for 2 s, and announces it once in the page's polite status region.
 */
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
    const before = label.textContent;
    try {
      await navigator.clipboard.writeText(text);
      label.textContent = 'Copied';
      const status = document.getElementById('live-status');
      if (status) status.textContent = 'Copied to the clipboard.';
    } catch {
      label.textContent = 'Select and copy';
    }
    setTimeout(() => (label.textContent = before), 2000);
  };
}

if (!customElements.get('copy-button')) customElements.define('copy-button', CopyButton);
