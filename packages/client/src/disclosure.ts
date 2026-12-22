/**
 * Opening or closing a <details>: whatever follows slides to its new place, uncovering the content as it
 * goes. The section itself opens at once, and works the same without this script.
 */
import { EASE, MOTION, slideFrom, track } from './motion.ts';
import { reducedMotion } from './store.ts';

export function initDisclosure(): void {
  document.addEventListener('click', (e) => {
    const summary = (e.target as Element).closest?.('summary');
    const details = summary?.parentElement;
    if (e.defaultPrevented || reducedMotion() || !(details instanceof HTMLDetailsElement)) return;
    e.preventDefault();
    toggle(details);
  });
}

function toggle(details: HTMLDetailsElement): void {
  const wasOpen = details.open;
  const root = details.closest('.log-scroll, dialog') ?? document.body;
  const height = () => details.getBoundingClientRect().height;
  const before = height();

  // Everything after the section, at each level of the page, as far down as could be on screen.
  const reach = innerHeight + (wasOpen ? before : 0);
  const after: Element[] = [];
  const edges: Element[] = [details];
  for (let el: Element = details; el !== root && el.parentElement; el = el.parentElement) {
    if (el !== details && getComputedStyle(el).borderBottomWidth !== '0px') edges.push(el);
    for (let next = el.nextElementSibling; next && next.getBoundingClientRect().top < reach; next = next.nextElementSibling) after.push(next);
  }

  const moved = track(after);
  details.open = !wasOpen;
  const places = moved();
  const change = height() - before;

  // Only the part of the trip that is on screen is animated, so a long table opens at the same pace as a short note.
  const closed = details.getBoundingClientRect().bottom - Math.max(0, change);
  const room = Math.max(80, innerHeight - closed);
  for (const { el, by } of places) {
    if (Math.abs(by) < 0.5) continue;
    if (by < 0) slideFrom(el, by, Math.min(0, by + room));
    else slideFrom(el, Math.min(by, room));
  }
  if (change <= 0) return;
  // The bottom edge of the section, and of any row around it, follows what slides away. The margin keeps focus rings whole.
  const clip = (hidden: number) => ({ clipPath: `inset(-4px -8px ${hidden > 0 ? hidden : -4}px)` });
  for (const el of edges) el.animate([clip(change), clip(change - room)], { duration: MOTION.enter, easing: EASE });
}
