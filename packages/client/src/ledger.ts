/**
 * A list marked `data-ledger` is like a ruled page: every row has the same height, so when its contents
 * change the lines stay where they are and only the entries on them move. Entries that still belong close
 * up the gaps. The others fade out where they stood as new ones fade in, from the top down.
 *
 * Each row is a line (<li>) with one entry inside it. <mark>s in an entry are drawn like a highlighter.
 */
import { EASE, MOTION, track } from './motion.ts';
import { reducedMotion } from './store.ts';

/** Between one row and the next, in ms, for the first few. */
const STEP = 22;
/** Any further than this, in rows, and an entry is easier to follow if it fades out of one place and into the other. */
const FAR = 3;

const entryOf = (row: Element) => row.firstElementChild as HTMLElement;
/** Rows on screen, and inside the list itself if it scrolls. */
function onShow(list: Element): Element[] {
  const box = list.getBoundingClientRect();
  const [from, to] = [Math.max(0, box.top), Math.min(innerHeight, box.bottom)];
  return [...list.children].filter((row) => {
    const { top, bottom } = row.getBoundingClientRect();
    return bottom > from && top < to;
  });
}
const marksIn = (row: Element) => [...row.querySelectorAll('mark')].map((m) => m.textContent!);

/** Note how a list looks now. After the change, call the result to play the difference. */
export function ledger(list: HTMLElement): () => void {
  if (reducedMotion() || document.hidden) return () => {};
  const rows = [...list.children];
  const { top, height } = list.getBoundingClientRect();
  const seen = new Map(
    onShow(list).map((row) => {
      const { opacity, transform } = getComputedStyle(entryOf(row)); // it may be on its way somewhere
      return [row, { copy: row.cloneNode(true) as HTMLElement, y: row.getBoundingClientRect().top - top, opacity, transform }];
    }),
  );
  // Typing on before the last change has settled. Then each entry takes over from one that never fully arrived,
  // starting sooner and part visible, or fast typing would show an empty list.
  const arrived = [...seen.values()].map(({ opacity }) => Number(opacity));
  const hurried = arrived.some((a) => a < 1);
  const wait = (i: number) => (hurried ? 0 : Math.min(i, 6) * STEP);
  const marks = new Map(rows.map((row) => [row, marksIn(row)]));
  const moved = track(rows.map(entryOf));

  return () => {
    if (!list.isConnected) return;
    const rowHeight = list.firstElementChild?.getBoundingClientRect().height ?? 0;
    const from = new Map<Element, number>(moved().map(({ el, by }) => [el.parentElement!, by]));
    const shown = onShow(list);
    const stays = (row: Element) => from.has(row) && Math.abs(from.get(row)!) <= FAR * rowHeight;

    shown.forEach((row, i) => {
      const entry = entryOf(row);
      const by = from.get(row) ?? 0;
      if (!stays(row)) comeIn(entry, wait(i), hurried ? (arrived[i] ?? 0) : 1);
      else if (Math.abs(by) > 0.5) closeUp(entry, by);
      highlight(row, stays(row) ? marks.get(row)! : [], hurried ? -60 : wait(i));
    });
    fadeAway(list, [...seen].filter(([row]) => !row.isConnected || !stays(row)).map(([, was]) => was), wait, height);
  };
}

/** Entries are opaque, so one that moves passes over what is fading instead of tangling with it. */
function closeUp(entry: HTMLElement, by: number): void {
  entry.animate([{ transform: `translateY(${by}px)` }, { transform: 'none' }], { id: 'slide', duration: MOTION.enter, easing: EASE });
}

/** Starts as the old entry in its place is nearly gone, so the two are never read together. `old` is how visible that one was. */
function comeIn(entry: HTMLElement, delay: number, old: number): void {
  const timing = { duration: MOTION.base, delay: delay + 70 * old, easing: EASE, fill: 'backwards' } as const;
  // Two animations, so that a row which has to move again can do so without starting its fade over.
  entry.animate([{ opacity: 0.5 * (1 - old) }, { opacity: 1 }], timing);
  entry.animate([{ transform: 'translateY(6px)' }, { transform: 'none' }], { ...timing, id: 'slide' });
}

/** Copies of the rows that went, laid under the list where they were. Lines go too, where the list is now shorter. */
function fadeAway(list: HTMLElement, gone: Array<{ copy: HTMLElement; y: number; opacity: string; transform: string }>, wait: (i: number) => number, height: number): void {
  if (!gone.length) return;
  const box = list.getBoundingClientRect();
  // Whatever follows the list has already moved up, so nothing fades beneath it.
  const next = list.nextElementSibling ?? list.parentElement!.nextElementSibling;
  const room = next ? Math.min(height, next.getBoundingClientRect().top - box.top) : height;
  const layer = document.createElement('div');
  layer.className = `${list.parentElement!.className} ledger-out`;
  layer.inert = true;
  layer.ariaHidden = 'true';
  layer.style.cssText = `left:${box.left + scrollX}px;top:${box.top + scrollY}px;width:${box.width}px;height:${room}px`;
  const sheet = layer.appendChild(list.cloneNode(false));
  const fades = gone.map(({ copy, y, opacity, transform }, i) => {
    copy.style.top = `${y}px`;
    Object.assign(entryOf(copy).style, { opacity, transform });
    sheet.appendChild(copy);
    return copy.animate([{ opacity: 1 }, { opacity: 0 }], { duration: MOTION.quick, delay: wait(i), easing: EASE, fill: 'both' }).finished;
  });
  document.getElementById('main')!.after(layer);
  void Promise.allSettled(fades).then(() => layer.remove());
}

/** Each mark is drawn from where it already reached, so it grows with the word being typed. */
function highlight(row: Element, before: string[], delay: number): void {
  row.querySelectorAll('mark').forEach((mark, i) => {
    const now = mark.textContent!;
    const was = before[i] ?? '';
    if (was.length >= now.length) return;
    const drawn = now.startsWith(was) ? was.length / now.length : 0;
    mark.animate([{ backgroundSize: `${drawn * 100}% 100%` }, { backgroundSize: '100% 100%' }], {
      duration: MOTION.base, delay: before.length ? 0 : delay + 140, easing: EASE, fill: 'backwards',
    });
  });
}
