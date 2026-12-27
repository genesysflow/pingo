import { describe, expect, it } from 'vitest';
import type { ColumnInfo, TaskCard } from '../src/lib/data/types';
import { defaultView, filtering, groupCards, matches, overdue, sameView } from '../src/lib/work/views';

const card = (id: string, o: Partial<TaskCard> = {}): TaskCard => ({
  _id: id,
  key: `FW-${id}`,
  number: Number(id),
  board: 'b',
  status: 'todo',
  rank: id,
  title: `Task ${id}`,
  priority: 'none',
  labels: [],
  assignees: [],
  comments: 0,
  ...o,
});
const col = (id: string, cards: TaskCard[]): ColumnInfo & { cards: TaskCard[] } => ({
  _id: id,
  name: id === 'todo' ? 'To do' : 'Done',
  category: id === 'todo' ? 'todo' : 'done',
  rank: id,
  cards,
});

describe('board views', () => {
  it('calls a task overdue from the day after its due date, until it closes', () => {
    const now = new Date(2026, 11, 28, 9).getTime();
    const noon = (day: number) => new Date(2026, 11, day, 12).getTime();
    expect(overdue(noon(27), false, now)).toBe(true);
    expect(overdue(noon(28), false, new Date(2026, 11, 28, 23).getTime())).toBe(false);
    expect(overdue(noon(29), false, now)).toBe(false);
    expect(overdue(noon(27), true, now)).toBe(false);
  });
  it('filters by me, assignee, priority and label (case and # ignored)', () => {
    const t = card('1', { assignees: ['ann'], priority: 'high', labels: ['Bug'] });
    expect(matches(t, defaultView())).toBe(true);
    expect(matches(t, { ...defaultView(), mine: true }, 'ann')).toBe(true);
    expect(matches(t, { ...defaultView(), mine: true }, 'bob')).toBe(false);
    expect(matches(t, { ...defaultView(), mine: true })).toBe(false);
    expect(matches(t, { ...defaultView(), assignee: 'bob' })).toBe(false);
    expect(matches(t, { ...defaultView(), priorities: ['urgent', 'high'] })).toBe(true);
    expect(matches(t, { ...defaultView(), priorities: ['urgent'] })).toBe(false);
    expect(matches(t, { ...defaultView(), label: ' #bug ' })).toBe(true);
    expect(matches(t, { ...defaultView(), label: 'design' })).toBe(false);
  });

  it('knows when a view filters and when two views are the same', () => {
    expect(filtering(defaultView())).toBe(false);
    expect(filtering({ ...defaultView(), label: '  # ' })).toBe(false);
    expect(filtering({ ...defaultView(), label: 'bug' })).toBe(true);
    expect(
      sameView(
        { ...defaultView(), priorities: ['high', 'urgent'] },
        { ...defaultView(), priorities: ['urgent', 'high'] },
      ),
    ).toBe(true);
    expect(sameView({ ...defaultView(), label: '#Bug' }, { ...defaultView(), label: 'bug' })).toBe(true);
    expect(sameView(defaultView(), { ...defaultView(), layout: 'list' })).toBe(false);
  });

  it('groups a list by status, priority or assignee', () => {
    const columns = [
      col('todo', [card('1', { assignees: ['bob', 'ann'], priority: 'urgent' }), card('2')]),
      col('done', [card('3', { assignees: ['ann'] })]),
    ];
    const name = (u: string) => ({ ann: 'Ann', bob: 'Bob' })[u] ?? u;
    expect(groupCards(columns, 'status', name).map((g) => [g.name, g.cards.length])).toEqual([
      ['To do', 2],
      ['Done', 1],
    ]);
    expect(groupCards(columns, 'priority', name).map((g) => [g.name, g.cards.length])).toEqual([
      ['Urgent', 1],
      ['No priority', 2],
    ]);
    expect(groupCards(columns, 'assignee', name).map((g) => [g.name, g.cards.map((c) => c._id)])).toEqual([
      ['Ann', ['1', '3']],
      ['Bob', ['1']],
      ['Nobody yet', ['2']],
    ]);
  });
});
