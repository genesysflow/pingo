// W0 prototype: tasks and pages for demo mode, kept in memory next to the mock backend.
// Shapes follow docs/WORK_PLAN.md §4.1 and §5.1 loosely; none of this is a contract.
import { createSubscriber } from 'svelte/reactivity';
import { backend } from '../data/hooks.svelte';
import { people } from '../data/seed';
import type { MessageView, Room } from '../data/types';
import { between } from '../../spike/rank';

export interface Status {
  id: string;
  name: string;
}
export interface Task {
  id: string;
  space: string;
  number: number;
  title: string;
  status: string;
  rank: string;
  assignee?: string;
  priority: 0 | 1 | 2 | 3;
  /** Home room: its Board tab shows the task. */
  room?: string;
  /** The message the task was created from. */
  source?: string;
  /** Hidden discussion room (WORK_PLAN §3.2), created on first open of the comments. */
  discussion?: string;
  createdAt: number;
}
export interface Page {
  id: string;
  space: string;
  title: string;
  room?: string;
  author: string;
  createdAt: number;
  /** HTML the editor starts from when the page's Yjs doc is still empty. */
  initial?: string;
}
export type Chip = { kind: 'task'; id: string } | { kind: 'page'; id: string };

export const statuses: Status[] = [
  { id: 'backlog', name: 'Backlog' },
  { id: 'todo', name: 'To do' },
  { id: 'doing', name: 'Doing' },
  { id: 'review', name: 'Review' },
  { id: 'done', name: 'Done' },
];
export const priorities = ['None', 'Low', 'Medium', 'High'] as const;
const byRank = (a: Task, b: Task) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0);
const DAY = 86_400_000;
/** Makes reads of the mock backend's plain state reactive, like the mock `useQuery` does. */
const observe = createSubscriber((update) => backend.subscribe(update));

function seedTasks(now: number): Task[] {
  const rows: [string, string, string | undefined, string, Task['priority']][] = [
    ['Softer palette for empty states', 'doing', 'sofia', 'design', 2],
    ['Make joining a call feel like pulling up a chair', 'todo', 'maya', 'design', 3],
    ['Connection indicator copy: Great, OK, Poor', 'review', 'leo', 'build', 1],
    ['Release notes for 0.1.8', 'todo', 'jules', 'build', 1],
    ['Onboarding checklist for new spaces', 'backlog', 'noah', 'general', 0],
    ['Lounge: soften the spatial falloff', 'doing', 'leo', 'design', 2],
    ['Dark mode contrast pass', 'done', 'ava', 'design', 1],
    ['Fix the flaky upload test on CI', 'doing', 'jules', 'build', 3],
    ['Pick a typeface for headings', 'review', 'sofia', 'design', 0],
    ['Friday demo: the new direction', 'todo', 'you', 'design', 2],
    ['Collect references for illustrations', 'backlog', 'maya', 'inspiration', 0],
    ['Ship desktop auto-update', 'done', 'leo', 'build', 2],
    ['Empty state for a brand new room', 'backlog', undefined, 'design', 0],
  ];
  const last: Record<string, string | undefined> = {};
  return rows.map(([title, status, assignee, room, priority], i) => {
    const rank = between(last[status], undefined)!;
    last[status] = rank;
    return {
      id: `t${i + 1}`,
      space: 'fieldwork',
      number: i + 1,
      title,
      status,
      rank,
      assignee,
      priority,
      room,
      createdAt: now - (20 - i) * DAY,
    };
  });
}

const seedPages = (now: number): Page[] => [
  {
    id: 'p-principles',
    space: 'fieldwork',
    title: 'Design principles',
    room: 'design',
    author: 'maya',
    createdAt: now - 9 * DAY,
    initial:
      '<h2>Less noise, more room to think</h2><p>Every screen earns its place. If it needs a tooltip, it needs a rethink.</p>' +
      '<h2>Warmth in the small moments</h2><p>Joining a call should feel like pulling up a chair. Tracking it here: <span data-task-ref data-id="t2" data-label="FW-2"></span></p>' +
      '<ul><li><p>Soft colours, generous spacing</p></li><li><p>Motion that explains, never decorates</p></li></ul>',
  },
  {
    id: 'p-release',
    space: 'fieldwork',
    title: 'Release checklist',
    room: 'build',
    author: 'jules',
    createdAt: now - 3 * DAY,
    initial:
      '<p>Before every release:</p><ol><li><p>Green CI on main</p></li><li><p>Release notes <span data-task-ref data-id="t4" data-label="FW-4"></span></p></li><li><p>Desktop build signed</p></li></ol>',
  },
];

export class Work {
  tasks = $state<Task[]>(seedTasks(Date.now()));
  pages = $state<Page[]>(seedPages(Date.now()));
  /** Message id → chip shown under it (the message↔task/page link; refs in the real design). */
  chips = $state<Record<string, Chip>>({});
  /** Page id → task ids embedded in it, refreshed by the editor (refs `by_source`). */
  embeds = $state<Record<string, string[]>>({ 'p-principles': ['t2'], 'p-release': ['t4'] });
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
  person(user?: string) {
    return user ? people.find((p) => p.user === user) : undefined;
  }
  status(id: string) {
    return statuses.find((s) => s.id === id)!;
  }
  roomName(id?: string) {
    observe();
    return id ? backend.state.rooms.find((r) => r._id === id)?.name : undefined;
  }
  column(space: string, status: string, room?: string) {
    return this.tasks
      .filter((t) => t.space === space && t.status === status && (!room || t.room === room))
      .sort(byRank);
  }
  find(space: string, text: string) {
    const q = text.trim().toLowerCase();
    return this.tasks
      .filter(
        (t) =>
          t.space === space && (this.key(t).toLowerCase().includes(q) || t.title.toLowerCase().includes(q)),
      )
      .slice(0, 8);
  }

  createTask(o: {
    space: string;
    title: string;
    status?: string;
    room?: string;
    source?: string;
    assignee?: string;
  }) {
    const status = o.status ?? 'todo';
    const col = this.column(o.space, status);
    const task: Task = {
      id: crypto.randomUUID(),
      space: o.space,
      number: Math.max(0, ...this.tasks.filter((t) => t.space === o.space).map((t) => t.number)) + 1,
      title: o.title.trim().slice(0, 200) || 'Untitled task',
      status,
      rank: between(col.at(-1)?.rank, undefined)!,
      priority: 0,
      room: o.room,
      source: o.source,
      assignee: o.assignee,
      createdAt: Date.now(),
    };
    this.tasks.push(task);
    return task;
  }

  /** "Create task" on a message: title from its first line, the message gets a chip back to the task. */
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
    const task = this.createTask({
      space: room?.space ?? 'fieldwork',
      title,
      room: room?.kind === 'dm' ? undefined : room?._id,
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
  update(id: string, patch: Partial<Pick<Task, 'title' | 'status' | 'assignee' | 'priority' | 'room'>>) {
    const t = this.task(id);
    if (!t) return;
    if (patch.status && patch.status !== t.status) {
      t.rank = between(this.column(t.space, patch.status).at(-1)?.rank, undefined)!;
    }
    Object.assign(t, patch);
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

  createPage(o: { space: string; title?: string; room?: string; initial?: string }) {
    const page: Page = {
      id: `p-${crypto.randomUUID().slice(0, 8)}`,
      space: o.space,
      title: o.title ?? '',
      room: o.room,
      author: 'you',
      createdAt: Date.now(),
      initial: o.initial,
    };
    this.pages.push(page);
    return page;
  }
  rename(id: string, title: string) {
    const p = this.page(id);
    if (p) p.title = title.slice(0, 120);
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
