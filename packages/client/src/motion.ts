/**
 * The motion vocabulary. Rules every use follows:
 *  - The DOM reaches its final state first and motion plays on top, so nothing waits for an animation.
 *  - A new change starts from what is on screen now, so motion can always be interrupted.
 *  - Elements move with transform and opacity. Nothing animates its size or pushes its neighbours.
 *  - With reduced motion, the final state simply appears.
 * MOTION matches the --t-* tokens in site.css.
 */
import { compact, int } from '@loop/contract/format';
import { claimPath } from './claim-grid.ts';
import { reducedMotion } from './store.ts';
import type { Direction } from './travel.ts';

/** Durations in ms. */
export const MOTION = { press: 220, quick: 140, base: 220, enter: 280, exit: 200, count: 520, stagger: 45 } as const;
export const EASE = 'cubic-bezier(0.2, 0.7, 0.2, 1)';

const easeOut = (p: number) => 1 - (1 - p) ** 3;
const running = new WeakMap<Element, { value: number; to: number; raf: number }>();

/** Step an integer from what is on screen now to its new value, drawing once per frame. */
export function tween(key: Element, from: number, to: number, draw: (value: number) => void, delay = 0, duration: number = MOTION.count): void {
  const current = running.get(key);
  if (current?.to === to) return draw(current.value); // already on its way there
  if (current) {
    cancelAnimationFrame(current.raf);
    running.delete(key);
    from = current.value;
  }
  if (from === to || document.hidden || reducedMotion()) return draw(to);
  const state = { value: from, to, raf: 0 };
  running.set(key, state);
  draw(from);
  let start = 0;
  const frame = (now: number) => {
    start ||= now;
    const p = Math.min(1, Math.max(0, (now - start - delay) / duration));
    const next = Math.round(from + (to - from) * easeOut(p));
    if (next !== state.value) draw((state.value = next));
    if (p < 1) state.raf = requestAnimationFrame(frame);
    else running.delete(key);
  };
  state.raf = requestAnimationFrame(frame);
}

/** Count a figure marked `data-n` (its exact value) towards its new value, in `data-ms` if it has its own pace. */
export function countTo(el: HTMLElement, from: number, delay = 0): void {
  const format = el.dataset.fmt === 'compact' ? compact : int;
  tween(el, from, Number(el.dataset.n), (v) => (el.textContent = format(v)), delay, Number(el.dataset.ms) || undefined);
}

/** Move a bar from how full it was to how full it is now. */
export function fillTo(el: HTMLMeterElement, from: number): void {
  const { value, max } = el;
  const parts = 1000;
  const to = Math.round((value / max) * parts);
  tween(el, Math.round(from * parts), to, (v) => (el.value = v === to ? value : (v / parts) * max), 0, 320);
}

/** Light one outcome's squares on the claim board, in step with its figure. */
export function lightTo(group: SVGElement, from: number, delay = 0): void {
  const lit = group.querySelector('.cm-lit');
  const rows = Number(group.closest('svg')?.dataset.rows);
  if (!lit || !rows) return;
  const start = Number(group.dataset.start);
  tween(group, from, Number(group.dataset.lit), (v) => lit.setAttribute('d', claimPath(start, v, rows)), delay);
}

export function fadeIn(el: Element): void {
  if (!reducedMotion()) el.animate([{ opacity: 0.2 }, { opacity: 1 }], { duration: MOTION.base, easing: EASE });
}

/** Items added to a list ease up into place, the first few one after another. */
export function riseIn(items: Iterable<Element>): void {
  if (reducedMotion()) return;
  [...items].forEach((el, i) =>
    el.animate([{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }], {
      duration: MOTION.base, delay: Math.min(i, 6) * 25, easing: EASE, fill: 'backwards',
    }),
  );
}

/** New content comes in from the way the reader is going, over a header that stays put. */
export function arrive(el: Element, direction: Direction): void {
  if (reducedMotion()) return;
  el.animate([{ opacity: 0, transform: `translateX(${direction * 16}px)` }, { opacity: 1, transform: 'none' }], { duration: MOTION.enter, easing: EASE });
}

/** An element that changed place moves there from where it was, or stops short at `to` when the rest is off screen. */
export function slideFrom(el: Element, by: number, to = 0): void {
  if (reducedMotion()) return;
  el.animate([{ transform: `translateY(${by}px)` }, { transform: to ? `translateY(${to}px)` : 'none' }], { id: 'slide', duration: MOTION.enter, easing: EASE });
}

/** Where elements are on screen now, mid-slide or not. After a change, call the result to learn how far back each one was. */
export function track(els: Iterable<Element>): () => Array<{ el: Element; by: number }> {
  const before = [...els].map((el) => ({ el, top: el.getBoundingClientRect().top }));
  return () => {
    const here = before.filter(({ el }) => el.isConnected);
    for (const { el } of here) for (const a of el.getAnimations()) if (a.id === 'slide') a.cancel();
    return here.map(({ el, top }) => ({ el, by: top - el.getBoundingClientRect().top }));
  };
}

/** Fade an element out, then remove it. It stops responding at once. */
export function leave(el: HTMLElement): void {
  el.inert = true;
  const out = reducedMotion() ? null : el.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(8px)' }], { duration: MOTION.exit, easing: EASE, fill: 'forwards' });
  if (out) out.onfinish = () => el.remove();
  else el.remove();
}

/** Point out a row: the one a reader came back to, or one that has just arrived. */
export function markReturn(el: Element): void {
  if (!reducedMotion()) el.animate([{ backgroundColor: 'var(--hover)' }, { backgroundColor: 'transparent' }], { duration: 900, easing: 'ease-in' });
}

/**
 * Slide the current-item marker (a link's ::after inside a [data-marker] group) from the old item to
 * the new one while `change` updates which item is current.
 */
export function slideMarkers(root: ParentNode, change: () => void): void {
  const visible = (el: Element | null) => (el && (el as HTMLElement).offsetWidth ? el : null);
  const groups = [...root.querySelectorAll<HTMLElement>('[data-marker]')].map((group) => {
    const el = visible(group.querySelector(':scope > [aria-current]'));
    if (!el) return { group, el, left: 0, width: 0 };
    const box = el.getBoundingClientRect();
    const now = getComputedStyle(el, '::after').transform;
    const m = new DOMMatrixReadOnly(now === 'none' ? '' : now);
    return { group, el, left: box.left + m.e, width: box.width * m.a };
  });
  change();
  if (reducedMotion()) return;
  for (const { group, el, left, width } of groups) {
    const next = visible(group.querySelector(':scope > [aria-current]'));
    if (!el || !next || next === el) continue;
    const box = next.getBoundingClientRect();
    next.animate(
      [{ transform: `translateX(${left - box.left}px) scaleX(${width / box.width})` }, { transform: 'none' }],
      { duration: MOTION.enter, easing: EASE, pseudoElement: '::after' },
    );
  }
}
