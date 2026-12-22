/**
 * Change a mounted screen to another view of itself (a different period) without replacing it.
 * Elements that exist in both versions keep their identity, so focus, hover and scroll survive and
 * figures, squares and markers can move from where they are.
 */
import { BOARD_ORDER } from './claim-grid.ts';
import { countTo, fadeIn, lightTo, MOTION, slideMarkers } from './motion.ts';

export function updateInPlace(main: HTMLElement, html: string): void {
  const next = document.createElement('template');
  next.innerHTML = html;
  const figures = new Map([...main.querySelectorAll<HTMLElement>('[data-n]')].map((el) => [el, Number(el.dataset.n)]));
  const squares = new Map([...main.querySelectorAll<SVGElement>('[data-lit]')].map((el) => [el, Number(el.dataset.lit)]));
  const changed = new Set<Element>();

  slideMarkers(main, () => patchChildren(main, next.content, changed));

  // Outcomes ripple across the board in order; each figure counts in step with its squares.
  const delay = (key: string | undefined) => Math.max(0, (BOARD_ORDER as readonly string[]).indexOf(key ?? '')) * MOTION.stagger;
  for (const [el, from] of squares) if (el.isConnected) lightTo(el, from, delay(el.dataset.mark));
  for (const [el, from] of figures) {
    if (el.isConnected) countTo(el, from, delay(el.closest<HTMLElement>('[data-outcome-key]')?.dataset.outcomeKey));
  }
  for (const el of changed) if (!figures.has(el as HTMLElement)) fadeIn(el);
}

/** Elements and visible text only: server and client markup differ in the whitespace between tags. */
const content = (parent: ParentNode) =>
  [...parent.childNodes].filter((n) => n.nodeType === 1 || (n.nodeType === 3 && n.nodeValue!.trim()));
const words = (n: Node) => n.nodeValue!.replace(/\s+/g, ' ').trim();

function patchChildren(from: ParentNode, to: ParentNode, changed: Set<Element>): void {
  const old = content(from);
  const wanted = content(to);
  wanted.forEach((node, i) => {
    const mine = old[i];
    if (!mine) from.append(document.importNode(node, true));
    else if (mine.nodeName !== node.nodeName) mine.replaceWith(document.importNode(node, true));
    else if (node.nodeType === 3) {
      if (words(mine) === words(node)) return;
      mine.nodeValue = node.nodeValue;
      changed.add(mine.parentElement!);
    } else {
      patchAttributes(mine as Element, node as Element);
      patchChildren(mine as Element, node as Element, changed);
    }
  });
  for (const extra of old.slice(wanted.length)) (extra as ChildNode).remove();
}

function patchAttributes(from: Element, to: Element): void {
  for (const { name } of [...from.attributes]) {
    // A disclosure the reader opened stays open.
    if (!to.hasAttribute(name) && name !== 'open') from.removeAttribute(name);
  }
  for (const { name, value } of to.attributes) if (from.getAttribute(name) !== value) from.setAttribute(name, value);
}
