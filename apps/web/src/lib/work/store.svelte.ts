// W0 docs prototype (demo mode only): pages kept in memory next to the mock backend. Boards and tasks are
// real API data now; the helpers below read them from the mock backend synchronously so the editor's chips,
// pickers and embeds show the same tasks as the board. None of this is a contract.
import { createSubscriber } from 'svelte/reactivity';
import { backend } from '../data/hooks.svelte';
import { people } from '../data/seed';
import type { BoardSummary, StatusCategory, TaskDetail, TaskHit } from '../data/types';
import { between } from '../logic/rank';
import { workUi } from './ui.svelte';

/** What the editor shows of a task: chips, pickers and "Referenced in". */
export interface TaskRef {
  id: string;
  key: string;
  title: string;
  status: { name: string; category: StatusCategory };
}
export interface BoardRef {
  id: string;
  name: string;
  icon: string;
  room?: string;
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
export type Chip = { kind: 'page'; id: string };
/** What a page's content points at, refreshed by the editor (the `refs` table's `by_source` side). */
export interface PageRefs {
  tasks: string[];
  pages: string[];
  boards: string[];
}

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
  pages = $state<Page[]>(seedPages(Date.now()));
  /** Message id → page chip shown under it (meeting notes). Task chips come from `MessageView.links`. */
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
  people = people;

  key(t: TaskRef) {
    return t.key;
  }
  task(id: string): TaskRef | undefined {
    observe();
    try {
      const d = backend.query('tasks:get', { task: id }) as TaskDetail | undefined;
      if (!d) return undefined;
      return { id: d._id, key: d.key, title: d.title, status: { name: d.statusName, category: d.category } };
    } catch {
      return undefined;
    }
  }
  page(id: string) {
    return this.pages.find((p) => p.id === id);
  }
  person(user?: string) {
    return user ? people.find((p) => p.user === user) : undefined;
  }
  /** The column a task sits in (name and category). */
  status(t: TaskRef) {
    return t.status;
  }
  roomName(id?: string) {
    observe();
    return id ? backend.state.rooms.find((r) => r._id === id)?.name : undefined;
  }

  // Boards and tasks, through the mock API

  boardsIn(space: string): BoardRef[] {
    observe();
    return ((backend.query('boards:list', { space }) as BoardSummary[] | undefined) ?? []).map((b) => ({
      id: b._id,
      name: b.name,
      icon: b.icon,
      room: b.room,
    }));
  }
  createBoard(o: { space: string; name?: string; room?: string; icon?: string }): BoardRef {
    const name = o.name || 'Untitled board';
    const id = backend.mutate('boards:create', {
      space: o.space,
      name,
      icon: o.icon,
      room: o.room,
    }) as string;
    return { id, name, icon: o.icon ?? '📋', room: o.room };
  }
  find(space: string, text: string): TaskRef[] {
    observe();
    return ((backend.query('tasks:search', { space, text }) as TaskHit[] | undefined) ?? [])
      .slice(0, 8)
      .map((t) => ({
        id: t._id,
        key: t.key,
        title: t.title,
        status: { name: t.statusName, category: t.category },
      }));
  }
  createTask(o: { board: string; title: string }): TaskRef {
    const made = backend.mutate('tasks:create', {
      board: o.board,
      title: o.title.trim().slice(0, 200) || 'Untitled task',
    }) as { id: string };
    return this.task(made.id)!;
  }
  /** Where a new task goes from a page: its room's board, else the board last open, else the first. */
  boardFor(space: string, room?: string): BoardRef {
    const list = this.boardsIn(space);
    return (
      (room ? list.find((b) => b.room === room) : undefined) ??
      list.find((b) => b.id === workUi.lastBoard) ??
      list[0] ??
      this.createBoard({ space, name: 'Tasks', icon: '✅' })
    );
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
