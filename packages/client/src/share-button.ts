/**
 * <share-button><button>Share</button></share-button>
 *
 * On touch devices, the system share sheet (navigator.share) with the page title and URL, filters
 * included. Elsewhere, copy the link and say so in a toast. The drawer's button names its content's own
 * page in data-url and data-title, because the address is the page behind.
 */
import { toast } from './toast.ts';

class ShareButton extends HTMLElement {
  connectedCallback() {
    this.addEventListener('click', this.onClick);
  }
  disconnectedCallback() {
    this.removeEventListener('click', this.onClick);
  }
  private onClick = async (e: Event) => {
    if (!(e.target as Element).closest('button')) return;
    const url = this.dataset.url ? new URL(this.dataset.url, location.origin).href : location.href;
    const title = this.dataset.title || document.title;
    const touch = matchMedia('(pointer: coarse)').matches;
    if (touch && navigator.share) {
      try {
        await navigator.share({ title, url });
      } catch {
        /* dismissed */
      }
      return;
    }
    try {
      await navigator.clipboard.writeText(url);
      toast(`Link copied: ${url.replace(/^https?:\/\//, '')}`);
    } catch {
      toast('Copy the link from the address bar');
    }
  };
}

if (!customElements.get('share-button')) customElements.define('share-button', ShareButton);
