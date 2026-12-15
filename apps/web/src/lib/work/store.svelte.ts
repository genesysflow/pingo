// W0 prototype: boards, tasks and pages for demo mode, kept in memory next to the mock backend.
// Shapes follow docs/WORK_PLAN.md §4.1 and §5.1 loosely; none of this is a contract.
import { createSubscriber } from 'svelte/reactivity';
import { backend } from '../data/hooks.svelte';
import { people } from '../data/seed';
import type { MessageView, Room } from '../data/types';
import { between } from '../../spike/rank';

/** A column's category drives "done" semantics wherever a task shows up (chips, My work, notices). */
export type Category = 'todo' | 'doing' | 'done';
export interface Column {
  id: string;
  name: string;
  category: Category;
}
export interface Board {
  id: string;
  space: string;
  name: string;
  icon: string;
  /** Home room: the board shows in that room's Board tab. */
  room?: string;
  columns: Column[];
  /** Where new tasks land; defaults to the first "todo" column. */
  intake?: string;
  createdAt: number;
}
export interface Task {
  id: string;
  space: string;
  board: string;
  /** Keys stay per space (FW-14), so chips and links survive moving a task between boards. */
  number: number;
  title: string;
  /** A column id of the task's board. */
  status: string;
  rank: string;
  assignee?: string;
  priority: 0 | 1 | 2 | 3;
  /** The message the task was created from. */
  source?: string;
  /** Hidden discussion room (WORK_PLAN §3.2), created on first open of the comments. */
  discussion?: string;
  createdAt: number;
}
export interface Page {
  id: string;
  space: string;
  parent?: string;
  rank: string;
  title: string;
  icon?: string;
  cover?: string;
  room?: string;
  author: string;
  createdAt: number;
  /** HTML the editor starts from when the page's Yjs doc is still empty. */
  initial?: string;
}
export type Chip = { kind: 'task'; id: string } | { kind: 'page'; id: string };
/** What a page's content points at, refreshed by the editor (the `refs` table's `by_source` side). */
export interface PageRefs {
  tasks: string[];
  pages: string[];
  boards: string[];
}

export const priorities = ['None', 'Low', 'Medium', 'High'] as const;
export const covers = [
  'linear-gradient(120deg, #f6d365, #fda085)',
  'linear-gradient(120deg, #a1c4fd, #c2e9fb)',
  'linear-gradient(120deg, #d4fc79, #96e6a1)',
  'linear-gradient(120deg, #fbc2eb, #a6c1ee)',
  'linear-gradient(120deg, #2c3e50, #4ca1af)',
];
export const pageIcons = [
  '📄',
  '📘',
  '🎨',
  '🚀',
  '🗺️',
  '📝',
  '💡',
  '✅',
  '🌱',
  '🔥',
  '📌',
  '🧭',
  '🎯',
  '🧪',
  '📣',
  '☕',
];
const byRank = <T extends { rank: string }>(a: T, b: T) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0);
const DAY = 86_400_000;
/** Makes reads of the mock backend's plain state reactive, like the mock `useQuery` does. */
const observe = createSubscriber((update) => backend.subscribe(update));
const cols = (board: string, spec: [string, string, Category][]): Column[] =>
  spec.map(([id, name, category]) => ({ id: `${board}-${id}`, name, category }));
export const defaultColumns = (): [string, string, Category][] => [
  ['todo', 'To do', 'todo'],
  ['doing', 'Doing', 'doing'],
  ['done', 'Done', 'done'],
];

function seedBoards(now: number): Board[] {
  return [
    {
      id: 'b-design',
      space: 'fieldwork',
      name: 'Design',
      icon: '🎨',
      room: 'design',
      intake: 'b-design-todo',
      createdAt: now - 30 * DAY,
      columns: cols('b-design', [
        ['backlog', 'Backlog', 'todo'],
        ['todo', 'To do', 'todo'],
        ['doing', 'Doing', 'doing'],
        ['review', 'Review', 'doing'],
        ['done', 'Done', 'done'],
      ]),
    },
    {
      id: 'b-release',
      space: 'fieldwork',
      name: 'Releases',
      icon: '🚀',
      room: 'build',
      createdAt: now - 25 * DAY,
      columns: cols('b-release', [
        ['todo', 'To do', 'todo'],
        ['progress', 'In progress', 'doing'],
        ['testing', 'Testing', 'doing'],
        ['shipped', 'Shipped', 'done'],
      ]),
    },
    {
      id: 'b-roadmap',
      space: 'fieldwork',
      name: 'Roadmap',
      icon: '🗺️',
      createdAt: now - 40 * DAY,
      columns: cols('b-roadmap', [
        ['later', 'Later', 'todo'],
        ['next', 'Next', 'todo'],
        ['now', 'Now', 'doing'],
        ['shipped', 'Shipped', 'done'],
      ]),
    },
  ];
}

function seedTasks(now: number): Task[] {
  const rows: [string, string, string, string | undefined, Task['priority']][] = [
    ['Softer palette for empty states', 'b-design', 'doing', 'sofia', 2],
    ['Make joining a call feel like pulling up a chair', 'b-design', 'todo', 'maya', 3],
    ['Connection indicator copy: Great, OK, Poor', 'b-release', 'testing', 'leo', 1],
    ['Release notes for 0.1.8', 'b-release', 'todo', 'jules', 1],
    ['Onboarding checklist for new spaces', 'b-roadmap', 'next', 'noah', 0],
    ['Lounge: soften the spatial falloff', 'b-design', 'doing', 'leo', 2],
    ['Dark mode contrast pass', 'b-design', 'done', 'ava', 1],
    ['Fix the flaky upload test on CI', 'b-release', 'progress', 'jules', 3],
    ['Pick a typeface for headings', 'b-design', 'review', 'sofia', 0],
    ['Friday demo: the new direction', 'b-design', 'todo', 'you', 2],
    ['Collect references for illustrations', 'b-design', 'backlog', 'maya', 0],
    ['Ship desktop auto-update', 'b-release', 'shipped', 'leo', 2],
    ['Empty state for a brand new room', 'b-design', 'backlog', undefined, 0],
    ['Tasks and docs in Pingo', 'b-roadmap', 'now', 'you', 3],
    ['One-click self-hosting', 'b-roadmap', 'next', 'jules', 1],
    ['Mobile app', 'b-roadmap', 'later', undefined, 0],
  ];
  const last: Record<string, string | undefined> = {};
  return rows.map(([title, board, column, assignee, priority], i) => {
    const status = `${board}-${column}`;
    const rank = between(last[status], undefined)!;
    last[status] = rank;
    return {
      id: `t${i + 1}`,
      space: 'fieldwork',
      board,
      number: i + 1,
      title,
      status,
      rank,
      assignee,
      priority,
      createdAt: now - (20 - i) * DAY,
    };
  });
}

const ref = (kind: 'task' | 'page' | 'board', id: string, label: string) =>
  `<span data-${kind}-ref data-id="${id}" data-label="${label}"></span>`;

function seedPages(now: number): Page[] {
  let rank: string | undefined;
  const next = () => (rank = between(rank, undefined)!);
  return [
    {
      id: 'p-handbook',
      space: 'fieldwork',
      rank: next(),
      title: 'Team handbook',
      icon: '📘',
      cover: covers[2],
      author: 'maya',
      createdAt: now - 12 * DAY,
      initial:
        '<p>Everything about how Fieldwork works, in one place. Start here.</p>' +
        `<p>${ref('page', 'p-principles', 'Design principles')}</p><p>${ref('page', 'p-release', 'Release checklist')}</p>` +
        '<details><summary>How we use Pingo</summary><div data-type="detailsContent"><p>Chat for talking, boards for doing, docs for remembering. Calls are one click from all three.</p></div></details>',
    },
    {
      id: 'p-principles',
      space: 'fieldwork',
      parent: 'p-handbook',
      rank: 'V',
      title: 'Design principles',
      icon: '🎨',
      room: 'design',
      author: 'maya',
      createdAt: now - 9 * DAY,
      initial:
        '<div data-callout data-emoji="💡"><p>Three ideas we check every screen against.</p></div>' +
        '<h2>Less noise, more room to think</h2><p>Every screen earns its place. If it needs a tooltip, it needs a rethink.</p>' +
        `<h2>Warmth in the small moments</h2><p>Joining a call should feel like pulling up a chair. Tracking it here: ${ref('task', 't2', 'FW-2')}</p>` +
        '<ul><li><p>Soft colours, generous spacing</p></li><li><p>Motion that explains, never decorates</p></li></ul>',
    },
    {
      id: 'p-release',
      space: 'fieldwork',
      parent: 'p-handbook',
      rank: 'W',
      title: 'Release checklist',
      icon: '🚀',
      room: 'build',
      author: 'jules',
      createdAt: now - 3 * DAY,
      initial:
        '<p>Before every release:</p><ul data-type="taskList">' +
        '<li data-type="taskItem" data-checked="true"><p>Green CI on main</p></li>' +
        `<li data-type="taskItem" data-checked="false"><p>Release notes ${ref('task', 't4', 'FW-4')}</p></li>` +
        '<li data-type="taskItem" data-checked="false"><p>Desktop build signed</p></li></ul>' +
        `<h2>This release</h2>${ref('board', 'b-release', 'Releases')}`,
    },
    {
      id: 'p-roadmap',
      space: 'fieldwork',
      rank: next(),
      title: 'Roadmap 2027',
      icon: '🗺️',
      cover: covers[1],
      author: 'you',
      createdAt: now - 6 * DAY,
      initial:
        '<p>What we are building next, and why. Drag cards right on this page.</p>' +
        ref('board', 'b-roadmap', 'Roadmap') +
        '<h2>Why this order</h2><p>Work and docs first: every team asks for them, and they make chat stickier.</p>',
    },
  ];
}

export class Work {
  boards = $state<Board[]>(seedBoards(Date.now()));
  tasks = $state<Task[]>(seedTasks(Date.now()));
  pages = $state<Page[]>(seedPages(Date.now()));
  /** Message id → chip shown under it (the message↔task/page link; refs in the real design). */
  chips = $state<Record<string, Chip>>({});
  refs = $state<Record<string, PageRefs>>({
    'p-handbook': { tasks: [], pages: ['p-principles', 'p-release'], boards: [] },
    'p-principles': { tasks: ['t2'], pages: [], boards: [] },
    'p-release': { tasks: ['t4'], pages: [], boards: ['b-release'] },
    'p-roadmap': { tasks: [], pages: [], boards: ['b-roadmap'] },
  });
  /** Subpages made from the sidebar while the parent's editor wasn't open: linked when it next opens. */
  /** Plain, not $state: only read when an editor opens (and `(state[k] ??= []).push` would miss the proxy). */
  pendingLinks: Record<string, string[]> = {};
  /** The board "Create task" uses outside rooms with a board of their own. */
  lastBoard = $state<string | null>(null);
  people = people;

  key(t: Task) {
    return `${t.space === 'fieldwork' ? 'FW' : t.space.slice(0, 2).toUpperCase()}-${t.number}`;
  }
  task(id: string) {
    return this.tasks.find((t) => t.id === id);
  }
  page(id: string) {
    return this.pages.find((p) => p.id === id);
  }
  board(id: string) {
    return this.boards.find((b) => b.id === id);
  }
  person(user?: string) {
    return user ? people.find((p) => p.user === user) : undefined;
  }
  /** The column a task sits in (name and category). */
  status(t: Task): Column {
    return (
      this.board(t.board)?.columns.find((c) => c.id === t.status) ?? { id: '', name: '?', category: 'todo' }
    );
  }
  roomName(id?: string) {
    observe();
    return id ? backend.state.rooms.find((r) => r._id === id)?.name : undefined;
  }

  // Boards

  boardsIn(space: string) {
    return this.boards.filter((b) => b.space === space).sort((a, b) => a.createdAt - b.createdAt);
  }
  boardsForRoom(room: string) {
    return this.boards.filter((b) => b.room === room).sort((a, b) => a.createdAt - b.createdAt);
  }
  column(board: string, status: string) {
    return this.tasks.filter((t) => t.board === board && t.status === status).sort(byRank);
  }
  createBoard(o: { space: string; name?: string; room?: string; icon?: string }) {
    const id = `b-${crypto.randomUUID().slice(0, 8)}`;
    const board: Board = {
      id,
      space: o.space,
      name: o.name ?? '',
      icon: o.icon ?? '📋',
      room: o.room,
      columns: cols(id, defaultColumns()),
      createdAt: Date.now(),
    };
    this.boards.push(board);
    return board;
  }
  updateBoard(id: string, patch: Partial<Pick<Board, 'name' | 'icon' | 'room'>>) {
    const b = this.board(id);
    if (b) Object.assign(b, patch);
  }
  addColumn(board: string, name: string) {
    const b = this.board(board);
    if (!b || !name.trim()) return;
    b.columns.push({
      id: `${board}-${crypto.randomUUID().slice(0, 6)}`,
      name: name.trim(),
      category: 'doing',
    });
  }
  renameColumn(board: string, column: string, name: string) {
    const c = this.board(board)?.columns.find((x) => x.id === column);
    if (c && name.trim()) c.name = name.trim().slice(0, 40);
  }
  /** Empty columns only: a card never silently disappears with its column. */
  removeColumn(board: string, column: string) {
    const b = this.board(board);
    if (!b || this.column(board, column).length || b.columns.length <= 1) return false;
    b.columns = b.columns.filter((c) => c.id !== column);
    return true;
  }

  // Tasks

  find(space: string, text: string) {
    const q = text.trim().toLowerCase();
    return this.tasks
      .filter(
        (t) =>
          t.space === space && (this.key(t).toLowerCase().includes(q) || t.title.toLowerCase().includes(q)),
      )
      .slice(0, 8);
  }
  createTask(o: { board: string; title: string; status?: string; source?: string; assignee?: string }) {
    const board = this.board(o.board)!;
    const status =
      o.status ??
      (board.columns.find((c) => c.id === board.intake) ??
        board.columns.find((c) => c.category === 'todo') ??
        board.columns[0])!.id;
    const task: Task = {
      id: crypto.randomUUID(),
      space: board.space,
      board: board.id,
      number: Math.max(0, ...this.tasks.filter((t) => t.space === board.space).map((t) => t.number)) + 1,
      title: o.title.trim().slice(0, 200) || 'Untitled task',
      status,
      rank: between(this.column(board.id, status).at(-1)?.rank, undefined)!,
      priority: 0,
      source: o.source,
      assignee: o.assignee,
      createdAt: Date.now(),
    };
    this.tasks.push(task);
    return task;
  }
  /** Where a new task goes from a room (a message, a page): the room's board, else the last one used. */
  boardFor(space: string, room?: string) {
    return (
      (room ? this.boardsForRoom(room)[0] : undefined) ??
      (this.lastBoard ? this.board(this.lastBoard) : undefined) ??
      this.boardsIn(space)[0] ??
      this.createBoard({ space, name: 'Tasks' })
    );
  }

  /** "Create task" on a message: title from its first sentence, the message gets a chip back to the task. */
  createFromMessage(m: MessageView) {
    const existing = this.chips[m._id];
    if (existing?.kind === 'task' && this.task(existing.id)) return this.task(existing.id)!;
    const room = backend.state.rooms.find((r) => r._id === m.room);
    const firstLine = m.body
      .split('\n')
      .find((l) => l.trim())
      ?.replace(/[*_`>#]/g, '')
      .trim();
    // The first sentence makes a better title than the whole message; it stays editable in the peek.
    const title = (firstLine?.split(/(?<=[.!?])\s/)[0] ?? 'Follow up').slice(0, 120);
    const space = room?.space ?? 'fieldwork';
    const task = this.createTask({
      board: this.boardFor(space, room?.kind === 'dm' ? undefined : room?._id).id,
      title,
      source: m._id,
    });
    this.chips[m._id] = { kind: 'task', id: task.id };
    return task;
  }

  /** Puts a task between two neighbours of a column (undefined = start or end). */
  move(id: string, status: string, before?: string, after?: string) {
    const t = this.task(id);
    if (!t) return;
    const rank = between(before, after);
    if (!rank) return;
    t.status = status;
    t.rank = rank;
  }
  update(id: string, patch: Partial<Pick<Task, 'title' | 'status' | 'assignee' | 'priority'>>) {
    const t = this.task(id);
    if (!t) return;
    if (patch.status && patch.status !== t.status)
      t.rank = between(this.column(t.board, patch.status).at(-1)?.rank, undefined)!;
    Object.assign(t, patch);
  }
  /** Moves a task to another board, into the first column of the same category. */
  moveToBoard(id: string, board: string) {
    const t = this.task(id),
      b = this.board(board);
    if (!t || !b || t.board === board) return;
    // Keep its place: a column of the same name, else the intake for new work, else the same kind.
    const from = this.status(t);
    const col =
      b.columns.find((c) => c.name.toLowerCase() === from.name.toLowerCase()) ??
      (from.category === 'todo' ? b.columns.find((c) => c.id === b.intake) : undefined) ??
      b.columns.find((c) => c.category === from.category) ??
      b.columns[0];
    t.board = board;
    t.status = col.id;
    t.rank = between(this.column(board, col.id).at(-1)?.rank, undefined)!;
  }

  /** The task's hidden discussion room: a normal room with no space, so no sidebar ever lists it. */
  discussion(id: string) {
    const t = this.task(id)!;
    if (!t.discussion || !backend.state.rooms.some((r) => r._id === t.discussion)) {
      const room: Room = {
        _id: `disc-${t.id}`,
        space: null,
        name: `${this.key(t)} · ${t.title}`,
        topic: '',
        kind: 'chat',
        position: 0,
        voice: [],
        private: false,
        audioProfile: 'voice',
        unread: 0,
        mentions: 0,
        myPerms: 1023,
      };
      backend.state.rooms.push(room);
      t.discussion = room._id;
      backend.notify();
    }
    return t.discussion;
  }
  comments(id: string) {
    observe();
    const room = this.task(id)?.discussion;
    return room ? backend.state.messages.filter((m) => m.room === room && !m.deleted).length : 0;
  }

  // Pages

  children(space: string, parent?: string) {
    return this.pages.filter((p) => p.space === space && p.parent === parent).sort(byRank);
  }
  /** The page and its ancestors, root first. */
  trail(id: string) {
    const out: Page[] = [];
    for (let p = this.page(id); p && out.length < 20; p = p.parent ? this.page(p.parent) : undefined)
      out.unshift(p);
    return out;
  }
  createPage(o: {
    space: string;
    title?: string;
    room?: string;
    parent?: string;
    initial?: string;
    icon?: string;
  }) {
    const parent = o.parent ? this.page(o.parent) : undefined;
    const page: Page = {
      id: `p-${crypto.randomUUID().slice(0, 8)}`,
      space: o.space,
      parent: parent?.id,
      rank: between(this.children(o.space, parent?.id).at(-1)?.rank, undefined)!,
      title: o.title ?? '',
      icon: o.icon,
      room: o.room ?? parent?.room,
      author: 'you',
      createdAt: Date.now(),
      initial: o.initial,
    };
    this.pages.push(page);
    return page;
  }
  /** A subpage made from the tree: Notion shows it as a link block at the end of its parent. */
  createSubpage(parent: string) {
    const p = this.page(parent)!;
    const child = this.createPage({ space: p.space, parent });
    (this.pendingLinks[parent] ??= []).push(child.id);
    return child;
  }
  updatePage(id: string, patch: Partial<Pick<Page, 'title' | 'icon' | 'cover'>>) {
    const p = this.page(id);
    if (!p) return;
    if (patch.title !== undefined) patch.title = patch.title.slice(0, 120);
    Object.assign(p, patch);
  }
  /** Pages whose content links to `id`. */
  backlinks(id: string) {
    return Object.entries(this.refs)
      .filter(([, r]) => r.pages.includes(id))
      .map(([page]) => this.page(page))
      .filter((p) => !!p);
  }
  pagesEmbedding(kind: 'tasks' | 'boards', id: string) {
    return Object.entries(this.refs)
      .filter(([, r]) => r[kind].includes(id))
      .map(([page]) => this.page(page))
      .filter((p) => !!p);
  }

  /** Meeting notes from the Call Pill: a dated page under the call's room, attendees from voice state,
   *  and a chip posted in the room's chat. One page per room per day. */
  meetingNotes(roomId: string) {
    const room = backend.state.rooms.find((r) => r._id === roomId);
    const date = new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    const title = `Meeting notes · ${date}`;
    const existing = this.pages.find((p) => p.room === roomId && p.title === title);
    if (existing) return existing;
    const voice = room?.voice ?? [];
    const attendees = [...new Set(['Alex Morgan', ...voice.map((p) => p.name)])];
    const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
    const page = this.createPage({
      space: room?.space ?? 'fieldwork',
      title,
      icon: '📝',
      room: room?.kind === 'dm' || !room?.space ? undefined : roomId,
      initial:
        `<p><strong>Attendees:</strong> ${attendees.map(esc).join(', ')}</p>` +
        '<h2>Agenda</h2><ul><li><p></p></li></ul><h2>Notes</h2><p></p><h2>Action items</h2>' +
        '<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><p></p></li></ul>',
    });
    const message = backend.mutate('messages:send', {
      room: roomId,
      body: `Started meeting notes: **${title}**`,
    });
    if (typeof message === 'string') this.chips[message] = { kind: 'page', id: page.id };
    return page;
  }
}

export const work = new Work();
