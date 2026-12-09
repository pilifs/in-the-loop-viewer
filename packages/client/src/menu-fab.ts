/**
 * <menu-fab><button class="fab" commandfor="menu" command="show-modal">≡</button></menu-fab>
 *
 * Hides the floating menu button while scrolling down and brings it back on scroll up. Also the
 * backdrop-click fallback for dialogs where closedby="any" is not supported yet (Safari < 27.3), and
 * a commandfor fallback for engines without Invoker Commands.
 */
class MenuFab extends HTMLElement {
  private last = 0;
  private raf = 0;

  connectedCallback() {
    this.last = scrollY;
    addEventListener('scroll', this.onScroll, { passive: true });
    const dialog = document.getElementById(this.querySelector('button')?.getAttribute('commandfor') ?? 'menu') as HTMLDialogElement | null;
    if (dialog && !('closedBy' in HTMLDialogElement.prototype)) {
      dialog.addEventListener('click', (e) => {
        if (e.target === dialog) dialog.close();
      });
    }
    if (!('commandForElement' in HTMLButtonElement.prototype)) {
      document.addEventListener('click', (e) => {
        const b = (e.target as Element).closest<HTMLButtonElement>('button[commandfor]');
        if (!b) return;
        const target = document.getElementById(b.getAttribute('commandfor')!) as HTMLDialogElement | null;
        const cmd = b.getAttribute('command');
        if (target && cmd === 'show-modal') target.showModal();
        if (target && cmd === 'close') target.close();
      });
    }
  }

  disconnectedCallback() {
    removeEventListener('scroll', this.onScroll);
  }

  private onScroll = () => {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      const y = scrollY;
      const btn = this.querySelector('.fab');
      if (btn && Math.abs(y - this.last) > 8) {
        btn.toggleAttribute('data-hidden', y > this.last && y > 80);
        this.last = y;
      }
    });
  };
}

if (!customElements.get('menu-fab')) customElements.define('menu-fab', MenuFab);
