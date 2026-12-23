import { fadeIn } from './motion.ts';

let timer = 0;

/** Tell assistive technology, through the page's one polite region. */
export function announce(text: string): void {
  const status = document.getElementById('live-status');
  if (status) status.textContent = text;
}

/** A short message at the bottom of the screen, above an open drawer or menu, gone after a few seconds. */
export function toast(text: string, ms = 3000): void {
  let t = document.getElementById('toast');
  if (!t) {
    t = document.createElement('div');
    t.id = 'toast';
    t.className = 'toast';
    t.popover = 'manual';
    document.body.append(t);
  }
  const again = t.matches(':popover-open');
  if (again) t.hidePopover(); // shown again on top of anything opened since
  t.textContent = text;
  t.showPopover();
  if (again) fadeIn(t);
  announce(text);
  clearTimeout(timer);
  timer = window.setTimeout(() => t.hidePopover(), ms);
}

/** Take the message away early, when it is no longer true. */
export function hideToast(): void {
  document.getElementById('toast')?.hidePopover();
}
