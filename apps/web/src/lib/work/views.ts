// Board views: what a saved view (`views.*`) or the view bar holds, and the client-side filter and grouping
// over the cards the board's column feeds already have. Pure, so it's unit-tested without a board.
import type { ColumnInfo, Priority, TaskCard, ViewGroup, ViewInfo, ViewLayout } from '../data';

export interface ViewState {
  layout: ViewLayout;
  group: ViewGroup;
  /** Only tasks assigned to whoever is looking. */
  mine: boolean;
  assignee?: string;
  /** Any of these; empty = any priority. */
  priorities: Priority[];
  label?: string;
}

export const defaultView = (): ViewState => ({
  layout: 'board',
  group: 'status',
  mine: false,
  priorities: [],
});

export const fromInfo = (v: ViewInfo): ViewState => ({
  layout: v.layout,
  group: v.group,
  mine: v.mine,
  assignee: v.assignee,
  priorities: [...v.priorities],
  label: v.label,
});

export const priorityOrder: Priority[] = ['urgent', 'high', 'medium', 'low', 'none'];

/** "High and up" and friends: the filter menu's choices, as the priorities they keep. */
export const priorityFilters: { label: string; priorities: Priority[] }[] = [
  { label: 'Any priority', priorities: [] },
  { label: 'Urgent', priorities: ['urgent'] },
  { label: 'High and up', priorities: ['urgent', 'high'] },
  { label: 'Medium and up', priorities: ['urgent', 'high', 'medium'] },
];

const normLabel = (l?: string) => l?.trim().replace(/^#/, '').toLowerCase() || undefined;

export function matches(t: TaskCard, v: ViewState, me?: string): boolean {
  if (v.mine && !(me && t.assignees.includes(me))) return false;
  if (v.assignee && !t.assignees.includes(v.assignee)) return false;
  if (v.priorities.length && !v.priorities.includes(t.priority)) return false;
  const label = normLabel(v.label);
  if (label && !t.labels.some((l) => l.toLowerCase() === label)) return false;
  return true;
}

/** Before today, in the reader's own day, and still open. */
export const overdue = (due: number, isClosed: boolean, now = Date.now()) =>
  !isClosed && due < new Date(now).setHours(0, 0, 0, 0);
export const shortDate = (ms: number) =>
  new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

export const filtering = (v: ViewState) =>
  v.mine || !!v.assignee || v.priorities.length > 0 || !!normLabel(v.label);

export function sameView(a: ViewState, b: ViewState): boolean {
  const pri = (p: Priority[]) => [...p].sort().join();
  return (
    a.layout === b.layout &&
    a.group === b.group &&
    a.mine === b.mine &&
    (a.assignee ?? '') === (b.assignee ?? '') &&
    pri(a.priorities) === pri(b.priorities) &&
    (normLabel(a.label) ?? '') === (normLabel(b.label) ?? '')
  );
}

export interface Group {
  key: string;
  name: string;
  cards: TaskCard[];
}

/** List layout sections. Status follows the board's columns; empty groups are left out except for columns,
 *  so a status list still shows where things can go. */
export function groupCards(
  columns: (ColumnInfo & { cards: TaskCard[] })[],
  group: ViewGroup,
  name: (user: string) => string,
): Group[] {
  if (group === 'status') return columns.map((c) => ({ key: c._id, name: c.name, cards: c.cards }));
  const all = columns.flatMap((c) => c.cards);
  if (group === 'priority')
    return priorityOrder
      .map((p) => ({
        key: p,
        name: p === 'none' ? 'No priority' : p[0].toUpperCase() + p.slice(1),
        cards: all.filter((t) => t.priority === p),
      }))
      .filter((g) => g.cards.length);
  // By assignee: a task with several shows under each; unassigned ones last.
  const people = [...new Set(all.flatMap((t) => t.assignees))].sort((a, b) => name(a).localeCompare(name(b)));
  return [
    ...people.map((u) => ({ key: u, name: name(u), cards: all.filter((t) => t.assignees.includes(u)) })),
    { key: '', name: 'Nobody yet', cards: all.filter((t) => !t.assignees.length) },
  ].filter((g) => g.cards.length);
}
