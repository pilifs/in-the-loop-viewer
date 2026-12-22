/**
 * Every control answers a press on the next frame, whether or not the app has finished loading.
 * [data-press] tints the control (see site.css). A quick tap still shows, and the tint fades on release.
 */
import { MOTION } from './motion.ts';

const CONTROL = 'a[href], button, summary, [role="button"]';
/** A finger that starts to scroll should not flash whatever it landed on. */
const TOUCH_INTENT_MS = 50;

let pressed: HTMLElement | null = null;
let waiting = 0;

const controlAt = (e: Event) => (e.target as Element | null)?.closest?.<HTMLElement>(CONTROL) ?? null;

function press(el: HTMLElement) {
  clearTimeout(waiting);
  if (pressed === el) return;
  release();
  pressed = el;
  el.getAnimations().find((a) => a.id === 'press')?.cancel();
  el.dataset.press = '';
}

function release() {
  clearTimeout(waiting);
  const el = pressed;
  pressed = null;
  if (!el) return;
  const fade = el.animate([{ '--press': 1 }, { '--press': 0 }], { id: 'press', duration: MOTION.press, easing: 'ease-out' });
  fade.onfinish = () => {
    if (pressed !== el) delete el.dataset.press;
  };
}

export function initPress(): void {
  // Our own tint replaces the browser's tap flash.
  document.documentElement.style.setProperty('--tap', 'transparent');
  document.addEventListener('pointerdown', (e) => {
    const el = e.button === 0 ? controlAt(e) : null;
    if (!el) return;
    if (e.pointerType === 'touch') waiting = window.setTimeout(press, TOUCH_INTENT_MS, el);
    else press(el);
  }, { capture: true, passive: true });
  // Clicks also cover keyboards, assistive technology and taps quicker than the scroll check.
  document.addEventListener('click', (e) => {
    const el = controlAt(e);
    if (el) press(el);
    release();
  }, { capture: true });
  for (const type of ['pointerup', 'pointercancel'] as const) {
    document.addEventListener(type, (e) => {
      if (e.type === 'pointercancel' || e.pointerType !== 'touch') release();
      else setTimeout(release, TOUCH_INTENT_MS);
    }, { capture: true, passive: true });
  }
}
