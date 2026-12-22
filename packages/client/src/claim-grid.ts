/**
 * Geometry of the claim board. The grid always holds every claim ever examined, grouped by outcome
 * and filled column by column, so its size never depends on the chosen period. A period only decides
 * how many squares at the start of each outcome are lit.
 */
export const PITCH = 10;
export const SQUARE = 7;

/** Outcomes in board order: left to right, and the order in which a change ripples across. */
export const BOARD_ORDER = ['established', 'observed', 'refuted', 'open'] as const;

export function boardRows(total: number): number {
  return total > 800 ? 28 : total > 240 ? 14 : total > 60 ? 8 : Math.max(1, Math.min(6, total));
}

/** One path (at most three rectangles) covering squares `start` to `start + count`, column by column. */
export function claimPath(start: number, count: number, rows: number): string {
  if (count <= 0) return '';
  const last = start + count - 1;
  const c0 = Math.floor(start / rows);
  const r0 = start % rows;
  const c1 = Math.floor(last / rows);
  const r1 = last % rows;
  const box = (c: number, r: number, cols: number, n: number) =>
    `M${c * PITCH} ${r * PITCH}h${cols * PITCH}v${n * PITCH}h${-cols * PITCH}z`;
  if (c0 === c1) return box(c0, r0, 1, r1 - r0 + 1);
  const head = r0 > 0 ? box(c0, r0, 1, rows - r0) : '';
  const tail = r1 < rows - 1 ? box(c1, 0, 1, r1 + 1) : '';
  const from = head ? c0 + 1 : c0;
  const to = tail ? c1 : c1 + 1;
  return head + (to > from ? box(from, 0, to - from, rows) : '') + tail;
}
