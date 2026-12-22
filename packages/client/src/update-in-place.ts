/**
 * Change a mounted screen to another view of itself (another period, filter, sort or tab) without
 * replacing it. Elements that exist in both versions keep their identity, so focus, hover and scroll
 * survive, and figures, squares, rows and markers can move from where they are.
 */
import { BOARD_ORDER } from './claim-grid.ts';
import { arrive, countTo, fadeIn, lightTo, MOTION, riseIn, slideFrom, slideMarkers } from './motion.ts';
import type { Direction } from './travel.ts';

interface Changes {
  /** Elements whose own words changed. */
  text: Set<Element>;
  /** Elements that weren't there before. */
  added: Set<Element>;
}

/** `settle` puts the scroll position right once the new content is in, before anything moves. */
export function updateInPlace(main: HTMLElement, html: string, direction: Direction = 0, settle: () => void = () => {}): void {
  const next = document.createElement('template');
  next.innerHTML = html;
  const figures = new Map([...main.querySelectorAll<HTMLElement>('[data-n]')].map((el) => [el, Number(el.dataset.n)]));
  const squares = new Map([...main.querySelectorAll<SVGElement>('[data-lit]')].map((el) => [el, Number(el.dataset.lit)]));
  const rows = new Map([...main.querySelectorAll('[data-row]')].map((el) => [el, el.getBoundingClientRect().top]));
  const changes: Changes = { text: new Set(), added: new Set() };

  slideMarkers(main, () => {
    patchChildren(main, next.content, changes);
    settle();
  });

  // Outcomes ripple across the board in order; each figure counts in step with its squares.
  const delay = (key: string | undefined) => Math.max(0, (BOARD_ORDER as readonly string[]).indexOf(key ?? '')) * MOTION.stagger;
  for (const [el, from] of squares) if (el.isConnected) lightTo(el, from, delay(el.dataset.mark));
  for (const [el, from] of figures) {
    if (el.isConnected) countTo(el, from, delay(el.closest<HTMLElement>('[data-outcome-key]')?.dataset.outcomeKey));
  }
  for (const el of changes.text) if (el.isConnected && !figures.has(el as HTMLElement)) fadeIn(el);
  for (const el of changes.added) if (!el.hasAttribute('data-row')) arrive(el, direction);
  moveRows(rows, [...changes.added].filter((el) => el.hasAttribute('data-row')));
}

/** Rows that stay close up the gaps, and new ones ease in. A new order fades in as a whole, since crossing rows can't be read. */
function moveRows(before: Map<Element, number>, added: Element[]): void {
  const inView = (el: Element) => {
    const box = el.getBoundingClientRect();
    return box.bottom > 0 && box.top < innerHeight;
  };
  const kept = [...before.keys()].filter((el) => el.isConnected);
  const sameOrder = kept.every((el, i) => !i || kept[i - 1]!.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
  if (!sameOrder) return new Set(kept.map((el) => el.parentElement!)).forEach(fadeIn);
  const visible = kept.filter(inView).map((el) => ({ el, by: before.get(el)! - el.getBoundingClientRect().top }));
  for (const { el, by } of visible) if (Math.abs(by) > 0.5) slideFrom(el, by);
  riseIn(added.filter(inView));
}

const isContent = (n: Node) => n.nodeType === 1 || (n.nodeType === 3 && Boolean(n.nodeValue!.trim()));
/** Elements and visible text only: server and client markup differ in the whitespace between tags. */
const content = (parent: ParentNode) => [...parent.childNodes].filter(isContent);
const words = (n: Node) => n.textContent!.replace(/\s+/g, ' ').trim();

/** What makes two elements "the same one": a row's own key, a named part, or the first class. */
function kind(n: Node): string {
  if (n.nodeType !== 1) return n.nodeName;
  const el = n as Element;
  const name = el.getAttribute('data-row') ?? el.getAttribute('data-part') ?? el.classList[0] ?? '';
  return `${el.nodeName} ${name.startsWith('pg-') ? 'page' : name}`;
}

function patchChildren(from: ParentNode & Node, to: ParentNode, changes: Changes): void {
  const old = new Map<string, ChildNode[]>();
  for (const n of content(from)) old.set(kind(n), [...(old.get(kind(n)) ?? []), n]);
  const wanted = content(to).map((node) => ({ node, mine: old.get(kind(node))?.shift() }));
  for (const gone of old.values()) for (const n of gone) n.remove();
  let at: ChildNode | null = from.firstChild;
  for (const { node, mine } of wanted) {
    while (at && !isContent(at)) at = at.nextSibling;
    if (!mine) {
      const el = from.insertBefore(document.importNode(node, true), at);
      if (el.nodeType === 1) changes.added.add(el as Element);
      continue;
    }
    if (mine === at) at = at.nextSibling;
    else from.insertBefore(mine, at);
    patchNode(mine, node, changes);
  }
}

function patchNode(mine: ChildNode, node: ChildNode, changes: Changes): void {
  if (node.nodeType === 3) {
    if (words(mine) === words(node)) return;
    mine.nodeValue = node.nodeValue;
    changes.text.add(mine.parentElement!);
    return;
  }
  const from = mine as Element;
  const to = node as Element;
  patchAttributes(from, to);
  if (words(from) !== words(to) && (isProse(from) || isProse(to))) {
    from.replaceChildren(...[...to.childNodes].map((n) => document.importNode(n, true)));
    changes.text.add(from);
  } else patchChildren(from, to, changes);
}

/** A sentence with some of its words in tags reads as one thing, so it changes as one thing. */
const isProse = (el: Element) => el.childElementCount > 0 && content(el).some((n) => n.nodeType === 3) && !el.querySelector('[data-n]');

function patchAttributes(from: Element, to: Element): void {
  for (const { name } of [...from.attributes]) {
    // A disclosure the reader opened stays open.
    if (!to.hasAttribute(name) && name !== 'open') from.removeAttribute(name);
  }
  for (const { name, value } of to.attributes) if (from.getAttribute(name) !== value) from.setAttribute(name, value);
}
