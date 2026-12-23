/**
 * Motion for the proof panel: a drawer from the right on desktop, a card from below on phones.
 *
 * Closing ends the modal state at once, so the page answers immediately, and the panel then slides
 * away as decoration. Every movement starts from where the panel is now, so opening and closing can
 * interrupt each other. Cards deliberately can't be dragged: a pull reads as resizing or scrolling,
 * and closing by accident would lose the reader's place.
 */
import { EASE, MOTION } from './motion.ts';
import { reducedMotion } from './store.ts';

/** Every position is a translate(), so any two can be interpolated. */
const HOME = 'translate(0px, 0px)';

export class DrawerMotion {
  private readonly dialog: HTMLDialogElement;
  private readonly scrim = document.createElement('div');
  private moving: Animation | null = null;
  private afterLeaving: (() => void) | null = null;

  constructor(dialog: HTMLDialogElement) {
    this.dialog = dialog;
    this.scrim.className = 'ed-scrim';
    dialog.before(this.scrim);
  }

  isCard(): boolean {
    return this.dialog.classList.contains('peek') || matchMedia('(max-width: 759px)').matches;
  }

  open(instant = false): void {
    let from = this.offstage();
    if (this.afterLeaving) {
      // Reopened while sliding away: turn round from here, and keep the new content.
      from = this.position();
      this.afterLeaving = () => {};
    }
    this.settle();
    this.dialog.showModal();
    this.scrim.style.transition = instant ? 'none' : '';
    this.scrim.classList.add('on');
    if (!instant) this.play(from, HOME, MOTION.enter);
  }

  /** Close now and slide away; `done` runs once the panel is out of sight. */
  close(done: () => void, instant = false): void {
    const { dialog } = this;
    const from = this.position();
    const scroll = dialog.scrollTop;
    this.settle();
    this.scrim.style.transition = '';
    this.scrim.classList.remove('on');
    if (instant || reducedMotion()) {
      dialog.close();
      return done();
    }
    dialog.classList.add('leaving');
    dialog.close();
    dialog.inert = true;
    dialog.scrollTop = scroll;
    this.afterLeaving = done;
    const slide = this.play(from, this.offstage(), MOTION.exit);
    if (slide) slide.onfinish = () => this.settle();
  }

  /** Stop any movement, finishing a close that was still sliding away. */
  settle(): void {
    this.moving?.cancel();
    this.moving = null;
    if (!this.afterLeaving) return;
    const { dialog } = this;
    const done = this.afterLeaving;
    this.afterLeaving = null;
    dialog.classList.remove('leaving');
    dialog.inert = false;
    done();
  }

  /** Where the panel's top edge is on screen, before its content or size changes. */
  top(): number {
    return this.dialog.getBoundingClientRect().top;
  }

  /** A preview grows into the full card: same surface, rising from where it was. */
  growFrom(top: number): void {
    this.settle();
    this.play(this.isCard() ? `translate(0px, ${top - this.top()}px)` : this.offstage(), HOME, MOTION.enter);
  }

  /**
   * Content moves in the direction of travel: deeper comes from the right, back from the left.
   * `old` is the outgoing content, shown at its old scroll position while it fades.
   */
  swap(body: HTMLElement, old: Node[], oldScroll: number, direction: 1 | 0 | -1): void {
    if (!old.length || reducedMotion()) return;
    const { dialog } = this;
    dialog.querySelectorAll('.ed-ghost').forEach((el) => el.remove());
    const header = body.offsetTop;
    const ghost = document.createElement('div');
    ghost.className = 'ed-ghost';
    ghost.inert = true;
    ghost.style.top = `${dialog.scrollTop + header}px`;
    ghost.style.height = `${dialog.clientHeight - header}px`;
    const copy = document.createElement('div');
    copy.className = 'ed-body';
    copy.style.marginTop = `${-oldScroll}px`;
    copy.append(...old);
    ghost.append(copy);
    dialog.append(ghost);
    const shift = direction * 28;
    ghost.animate(
      [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: `translateX(${-shift}px)` }],
      { duration: MOTION.quick, easing: EASE, fill: 'forwards' },
    ).onfinish = () => ghost.remove();
    body.animate([{ opacity: 0, transform: `translateX(${shift}px)` }, { opacity: 1, transform: 'none' }], { duration: MOTION.base, easing: EASE });
  }

  private offstage(): string {
    return this.isCard() ? 'translate(0px, 100%)' : 'translate(100%, 0px)';
  }

  private position(): string {
    const now = getComputedStyle(this.dialog).transform;
    const { e: x, f: y } = new DOMMatrixReadOnly(now === 'none' ? '' : now);
    return `translate(${x}px, ${y}px)`;
  }

  private play(from: string, to: string, duration: number): Animation | null {
    if (reducedMotion()) return null;
    this.moving = this.dialog.animate([{ transform: from }, { transform: to }], { duration, easing: EASE, fill: 'backwards' });
    return this.moving;
  }
}
