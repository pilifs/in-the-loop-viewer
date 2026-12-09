/**
 * <highlight-carousel interval="6000"> around a scroll-snap track of slides.
 * Dots jump to a slide; the pause button stops auto-advance (WCAG 2.2.2). Auto-advance never runs
 * under prefers-reduced-motion, while the pointer or focus is inside, or while the page is hidden.
 */
import { reducedMotion } from './store.ts';

class HighlightCarousel extends HTMLElement {
  private timer = 0;
  private index = 0;
  private hovering = false;
  private io: IntersectionObserver | null = null;

  connectedCallback() {
    const track = this.querySelector<HTMLElement>('.hl-track');
    const slides = [...this.querySelectorAll<HTMLElement>('.hl-slide')];
    if (!track || slides.length < 2) return;
    if (reducedMotion()) this.setAttribute('paused', '');
    this.io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) if (e.isIntersecting && e.intersectionRatio > 0.6) this.mark(slides.indexOf(e.target as HTMLElement));
      },
      { root: track, threshold: [0.6] },
    );
    slides.forEach((s) => this.io!.observe(s));
    this.addEventListener('click', (e) => {
      const b = (e.target as Element).closest('button');
      if (!b) return;
      if (b.classList.contains('hl-pause')) {
        this.toggleAttribute('paused');
        b.setAttribute('aria-label', this.hasAttribute('paused') ? 'Play highlights' : 'Pause highlights');
        this.arm();
        return;
      }
      const i = Number(b.dataset.i);
      if (Number.isFinite(i)) {
        this.setAttribute('paused', '');
        this.querySelector('.hl-pause')?.setAttribute('aria-label', 'Play highlights');
        this.go(i);
      }
    });
    this.addEventListener('pointerenter', () => ((this.hovering = true), this.arm()));
    this.addEventListener('pointerleave', () => ((this.hovering = false), this.arm()));
    this.addEventListener('focusin', () => ((this.hovering = true), this.arm()));
    this.addEventListener('focusout', () => ((this.hovering = false), this.arm()));
    document.addEventListener('visibilitychange', this.arm);
    this.arm();
  }

  disconnectedCallback() {
    clearTimeout(this.timer);
    this.io?.disconnect();
    document.removeEventListener('visibilitychange', this.arm);
  }

  private mark(i: number) {
    if (i < 0) return;
    this.index = i;
    this.querySelectorAll<HTMLButtonElement>('.hl-ctl button[data-i]').forEach((b) => b.setAttribute('aria-current', String(Number(b.dataset.i) === i)));
  }

  private go(i: number) {
    const track = this.querySelector<HTMLElement>('.hl-track')!;
    const n = this.querySelectorAll('.hl-slide').length;
    const k = ((i % n) + n) % n;
    track.scrollTo({ left: k * track.clientWidth, behavior: reducedMotion() ? 'auto' : 'smooth' });
    this.mark(k);
  }

  private arm = () => {
    clearTimeout(this.timer);
    if (this.hasAttribute('paused') || this.hovering || document.hidden || reducedMotion()) return;
    this.timer = window.setTimeout(() => {
      this.go(this.index + 1);
      this.arm();
    }, Number(this.getAttribute('interval')) || 6000);
  };
}

if (!customElements.get('highlight-carousel')) customElements.define('highlight-carousel', HighlightCarousel);
