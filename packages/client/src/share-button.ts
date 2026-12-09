/**
 * <share-button><button>Share</button></share-button>
 *
 * On touch devices, the system share sheet (navigator.share) with the page title and URL, filters
 * included. Elsewhere, copy the link and show a 3 s role=status toast.
 */
let toastTimer = 0;

function toast(text: string) {
  let t = document.getElementById('toast');
  if (!t) {
    t = document.createElement('div');
    t.id = 'toast';
    t.className = 'toast';
    t.setAttribute('role', 'status');
    document.body.append(t);
  }
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t!.hidden = true), 3000);
}

class ShareButton extends HTMLElement {
  connectedCallback() {
    this.addEventListener('click', this.onClick);
  }
  disconnectedCallback() {
    this.removeEventListener('click', this.onClick);
  }
  private onClick = async (e: Event) => {
    if (!(e.target as Element).closest('button')) return;
    const url = location.href;
    const title = document.title;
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
