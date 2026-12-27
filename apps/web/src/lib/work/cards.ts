// What keeps a board with many tasks quick: unchanged cards keep their identity across updates, and only cards
// near the screen are measured to slide.
import type { ColumnCards, TaskCard } from '../data';

/** Cards a column loads at first and with each step, and the most the server gives (docs/API.md). */
export const COLUMN_STEP = 200;
export const COLUMN_MAX = 1000;

/** The next `limit` for a column that isn't fully loaded, or the same one when there's nothing to gain: it's at
 *  the most, the last step hasn't arrived, or the server is older and ignores `limit`. */
export function nextLimit(limit: number, c?: { cards: unknown[]; count: number }): number {
  if (!c || c.count <= c.cards.length || c.cards.length < limit) return limit;
  return Math.min(limit + COLUMN_STEP, COLUMN_MAX);
}

/** Nothing more will come: every card is here, or as many as the server gives. */
export const complete = (c?: { cards: unknown[]; count: number }) =>
  !!c && (c.cards.length >= c.count || c.cards.length >= COLUMN_MAX);

/** `next`, with each card that didn't change replaced by the object already on screen: Svelte then skips it, so
 *  one edit in a long column updates one card. */
export function reuseCards(prev: ColumnCards | undefined, next: ColumnCards): ColumnCards {
  if (!prev?.cards.length) return next;
  const old = new Map(prev.cards.map((c) => [c._id, c]));
  const same = (a: TaskCard, b: TaskCard) => JSON.stringify(a) === JSON.stringify(b);
  return {
    ...next,
    cards: next.cards.map((c) => {
      const was = old.get(c._id);
      return was && same(was, c) ? was : c;
    }),
  };
}

/** How far past a column's edges a card still counts as near: what slides in from there slides, too. */
const NEAR = 160;
/** The cards of a column on or near the screen. They're in order, so a long column costs a few reads, not all. */
function near(body: HTMLElement): HTMLElement[] {
  const all = body.children;
  const box = body.getBoundingClientRect();
  let lo = 0,
    hi = all.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (all[mid].getBoundingClientRect().bottom < box.top - NEAR) lo = mid + 1;
    else hi = mid;
  }
  const out: HTMLElement[] = [];
  for (let i = lo; i < all.length; i++) {
    if (all[i].getBoundingClientRect().top > box.bottom + NEAR) break;
    if ((all[i] as HTMLElement).dataset.id) out.push(all[i] as HTMLElement);
  }
  return out;
}

/** Slides cards to their new places (FLIP). Not Svelte's `animate:`, which measures every card on every change and
 *  lays the page out again for each one a filter removes: seconds in a long column. Call `before` ahead of the
 *  DOM change and `after` behind it. */
export function slider(duration: number) {
  const from = new Map<HTMLElement, DOMRect>();
  const running = new WeakMap<HTMLElement, Animation>();
  return {
    before(bodies: HTMLElement[]) {
      from.clear();
      if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      for (const body of bodies)
        if (body?.isConnected) for (const el of near(body)) from.set(el, el.getBoundingClientRect());
    },
    after() {
      const still = [...from].filter(([el]) => el.isConnected);
      from.clear();
      // All writes, then all reads, then all writes, so the page is laid out once.
      for (const [el] of still) running.get(el)?.cancel();
      const moved = still.map(([el, was]) => {
        const now = el.getBoundingClientRect();
        return { el, x: was.left - now.left, y: was.top - now.top };
      });
      for (const { el, x, y } of moved)
        if (x || y)
          running.set(
            el,
            el.animate([{ transform: `translate(${x}px, ${y}px)` }, { transform: 'none' }], {
              duration,
              easing: 'cubic-bezier(0.33, 1, 0.68, 1)',
            }),
          );
    },
  };
}
