import { describe, expect, it } from 'vitest';
import type { ColumnCards, TaskCard } from '../src/lib/data';
import { COLUMN_MAX, complete, nextLimit, reuseCards } from '../src/lib/work/cards';

const card = (id: string, more: Partial<TaskCard> = {}) =>
  ({ _id: id, key: id, title: id, status: 's', rank: id, labels: [], assignees: [], ...more }) as TaskCard;
const column = (cards: TaskCard[], count = cards.length) =>
  ({ status: 's', cards, count }) as unknown as ColumnCards;
const filled = (n: number, count: number) => column(Array(n).fill(card('a')), count);

describe('long columns', () => {
  it('asks for more only when that can bring more', () => {
    expect(nextLimit(200, filled(200, 330))).toBe(400);
    expect(nextLimit(200)).toBe(200);
    // Everything is here.
    expect(nextLimit(200, filled(200, 200))).toBe(200);
    // The last step hasn't arrived, or an older server ignores `limit`.
    expect(nextLimit(400, filled(200, 900))).toBe(400);
    expect(nextLimit(COLUMN_MAX, filled(COLUMN_MAX, 5000))).toBe(COLUMN_MAX);
    expect([undefined, filled(200, 330), filled(200, 200), filled(COLUMN_MAX, 5000)].map(complete)).toEqual([
      false,
      false,
      true,
      true,
    ]);
  });

  it('keeps the cards that did not change, so only the others render again', () => {
    const before = column([card('a'), card('b', { labels: ['x'] }), card('c')]);
    const after = reuseCards(
      before,
      column([card('b', { labels: ['x'] }), card('a', { title: 'New' }), card('d')]),
    );
    expect(after.cards.map((c) => c._id)).toEqual(['b', 'a', 'd']);
    expect(after.cards[0]).toBe(before.cards[1]);
    expect(after.cards[1].title).toBe('New');
    // A field that went away counts as a change.
    expect(reuseCards(column([card('a', { due: 5 })]), column([card('a')])).cards[0].due).toBeUndefined();
  });
});
