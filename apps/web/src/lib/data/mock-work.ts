// Demo-mode boards and tasks, with the same paths and shapes as pingo-server (docs/API.md). Rules follow the
// server where the UI can notice: keys per space, intake columns, moving between boards, private placeholders.
import type { Plain } from './api';
import type { CallInfo } from '../rxferrix/dataModel';
import type { JSONContent } from '@tiptap/core';
import type { Bytes } from '@rxferrix/client';
import { between } from '../logic/rank';
import type {
  BoardInfo,
  BoardSummary,
  ColumnCards,
  ColumnInfo,
  MessageView,
  Priority,
  Room,
  StatusCategory,
  TaskCard,
  TaskDetail,
  TaskEventView,
  TaskHit,
  TaskLink,
  TaskReference,
  ViewInfo,
  PageSummary,
  PageInfo,
  PageHit,
  NoticeView,
  PageLink,
  Profile,
  GithubStatus,
  PrView,
  TaskGithub,
  EnvRule,
} from './types';

type Args = Record<string, unknown>;
interface Board {
  _id: string;
  space: string;
  name: string;
  icon: string;
  room?: string;
  intake?: string;
  rank: string;
  archived: boolean;
}
interface Column extends ColumnInfo {
  board: string;
}
interface Task {
  _id: string;
  space: string;
  board: string;
  number: number;
  title: string;
  status: string;
  rank: string;
  doneAt?: number;
  priority: Priority;
  due?: number;
  labels: string[];
  assignees: string[];
  createdBy: string;
  createdAt: number;
  sourceMessage?: string;
  discussion?: string;
  /** The description page, once someone started one. */
  page?: string;
  parent?: string;
  archived: boolean;
  events: TaskEventView[];
}
interface Ref {
  source: string;
  target: string;
  kind: 'link' | 'created';
}
interface Page extends PageSummary {
  createdBy: string;
  archived: boolean;
}
/** Demo seed content: chips carry only a task's key (never its title) and no page label, as in the app. */
const chip = (kind: 'task' | 'page' | 'board', id: string, label = '') =>
  `<span data-${kind}-ref data-id="${id}" data-label="${label}"></span>`;
export const COVERS = ['sunset', 'sky', 'mint', 'rose', 'ocean'] as const;

/** What the work mock needs from the rest of the mock backend. */
export interface Host {
  me: string;
  rooms: Room[];
  messages: MessageView[];
  spaceSlug(space: string): string | undefined;
  spaceBySlug(slug: string): string | undefined;
  person(user: string): Profile | undefined;
}
interface Notice {
  _id: string;
  user: string;
  kind: NoticeView['kind'];
  actor?: string;
  space: string;
  task?: string;
  page?: string;
  at: number;
  done: boolean;
}

const DAY = 86_400_000;
interface GithubSpace {
  installs: { installation: number; account: string }[];
  choices: { installation: number; account: string }[];
  returned: boolean;
  envs: EnvRule[];
}
const closed = (c: StatusCategory) => c === 'done' || c === 'canceled';
const byRank = <T extends { rank: string }>(a: T, b: T) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0);
const fail = (message: string): never => {
  throw new Error(message);
};

export class WorkMock {
  boards: Board[] = [];
  columns: Column[] = [];
  tasks: Task[] = [];
  /** `task` waits for `blocker`. */
  deps: { task: string; blocker: string }[] = [];
  refs: Ref[] = [];
  prefixes: Record<string, string> = { fieldwork: 'FW' };
  counters: Record<string, number> = {};
  /** GitHub per space, PRs per task, automation per board (no entry: on, with the defaults). */
  github: Record<string, GithubSpace> = {};
  prs: Record<string, PrView[]> = {};
  boardGithub: Record<string, { auto: boolean; review?: string; done?: string }> = {};
  /** Saved views; `shared: false` ones belong to the demo user. */
  views: ViewInfo[] = [
    {
      _id: 'v-mine',
      board: 'b-design',
      name: 'My tasks',
      shared: true,
      layout: 'board',
      group: 'status',
      mine: true,
      priorities: [],
      canEdit: true,
    },
    {
      _id: 'v-urgent',
      board: 'b-design',
      name: 'Urgent list',
      shared: false,
      layout: 'list',
      group: 'assignee',
      mine: false,
      priorities: ['urgent', 'high'],
      canEdit: true,
    },
  ];

  calls: (Plain<CallInfo> & { room: string })[] = [];
  pages: Page[] = [];
  /** Demo only: what a page's editor starts from while its document is empty (seed HTML, or an import's
   *  document). The server never seeds. */
  initial: Record<string, string | JSONContent> = {};
  /** Demo only: what each page's content points at (`t:`, `p:`, `b:` keys), reported by the editor. */
  pageRefs: Record<string, string[]> = {};
  /** Demo only: each page's plain text, reported by the editor, for search. */
  private discussion: {
    id: string;
    page: string;
    parent?: string;
    author: string;
    at: number;
    anchor: string;
    body: string;
    resolved: boolean;
  }[] = [];
  private versions: { id: string; page: string; author: string; at: number; title: string; data: string }[] =
    [];
  pageText: Record<string, string> = {};

  /** Inbox items that aren't messages; the demo user's are seeded, the rest follow the server's rules. */
  notices: Notice[] = [];

  constructor(private host: Host) {
    const now = Date.now();
    this.seed(now);
    this.seedPages();
    this.seedNotices(now);
  }

  private seedNotices(now: number) {
    const task = (title: string) => this.tasks.find((t) => t.title === title)!;
    const soon = task('Tasks and docs in Pingo');
    soon.due = now + 20 * 3_600_000;
    const add = (n: Omit<Notice, '_id' | 'user' | 'space' | 'done'>) =>
      this.notices.push({
        ...n,
        _id: `n-${this.notices.length + 1}`,
        user: this.host.me,
        space: 'fieldwork',
        done: false,
      });
    add({ kind: 'mentionedInPage', actor: 'sofia', page: 'p-release', at: now - 3 * 3_600_000 });
    add({
      kind: 'assigned',
      actor: 'maya',
      task: task('Friday demo: the new direction')._id,
      at: now - 40 * 60_000,
    });
    add({ kind: 'dueSoon', task: soon._id, at: now - 5 * 60_000 });
  }

  /** As the server's `notices::notify`: one pending item per kind and subject, never for your own action. */
  notify(
    user: string,
    kind: Notice['kind'],
    actor: string | undefined,
    space: string,
    subject: { task?: string; page?: string },
  ) {
    if (actor === user) return;
    const same = this.notices.find(
      (n) =>
        n.user === user && !n.done && n.kind === kind && n.task === subject.task && n.page === subject.page,
    );
    if (same) Object.assign(same, { actor, at: Date.now() });
    else
      this.notices.push({
        _id: `n-${crypto.randomUUID()}`,
        user,
        kind,
        actor,
        space,
        ...subject,
        at: Date.now(),
        done: false,
      });
  }

  pendingNotices() {
    return this.notices.filter((n) => n.user === this.host.me && !n.done).length;
  }

  private noticeView(n: Notice): NoticeView | null {
    let task: NoticeView['task'], page: NoticeView['page'], due: number | undefined;
    if (n.task) {
      const t = this.tasks.find((t) => t._id === n.task);
      const b = t && this.boards.find((b) => b._id === t.board && !b.archived);
      if (!t || !b || t.archived || !this.readable(b)) return null;
      task = { _id: t._id, key: this.key(t), title: t.title };
      due = t.due;
    }
    if (n.page) {
      const p = this.pages.find((p) => p._id === n.page);
      if (!p || p.archived || !this.pageReadable(p)) return null;
      page = { _id: p._id, title: p.title, icon: p.icon, task: p.task };
    }
    const actor = n.actor ? this.host.person(n.actor) : undefined;
    return {
      _id: n._id,
      kind: n.kind,
      actor: actor && { user: actor.user, name: actor.name, color: actor.color, avatarUrl: actor.avatarUrl },
      space: { _id: n.space, name: 'Fieldwork' },
      task,
      due,
      page,
      at: n.at,
      done: n.done,
    };
  }

  private seedPages() {
    const page = (
      p: Omit<Page, 'space' | 'rank' | 'archived' | 'createdBy'>,
      html: string,
      refs: string[],
    ) => {
      const siblings = this.pages.filter((x) => x.parent === p.parent).sort(byRank);
      this.pages.push({
        ...p,
        space: 'fieldwork',
        rank: between(siblings.at(-1)?.rank, undefined)!,
        createdBy: 'maya',
        archived: false,
      });
      this.initial[p._id] = html;
      this.pageRefs[p._id] = refs;
    };
    page(
      { _id: 'p-handbook', title: 'Team handbook', icon: '📘', cover: 'mint' },
      '<p>Everything about how Fieldwork works, in one place. Start here.</p>' +
        `<p>${chip('page', 'p-principles')}</p><p>${chip('page', 'p-release')}</p>` +
        '<details><summary>How we use Pingo</summary><div data-type="detailsContent"><p>Chat for talking, boards for doing, docs for remembering. Calls are one click from all three.</p></div></details>',
      ['p:p-principles', 'p:p-release'],
    );
    page(
      { _id: 'p-principles', parent: 'p-handbook', title: 'Design principles', icon: '🎨', room: 'design' },
      '<div data-callout data-emoji="💡"><p>Three ideas we check every screen against.</p></div>' +
        '<h2>Less noise, more room to think</h2><p>Every screen earns its place. If it needs a tooltip, it needs a rethink.</p>' +
        `<h2>Warmth in the small moments</h2><p>Joining a call should feel like pulling up a chair. Tracking it here: ${chip('task', 't2', 'FW-2')}</p>` +
        '<ul><li><p>Soft colours, generous spacing</p></li><li><p>Motion that explains, never decorates</p></li></ul>',
      ['t:t2'],
    );
    page(
      { _id: 'p-release', parent: 'p-handbook', title: 'Release checklist', icon: '🚀', room: 'build' },
      '<p>Before every release:</p><ul data-type="taskList">' +
        '<li data-type="taskItem" data-checked="true"><p>Green CI on main</p></li>' +
        `<li data-type="taskItem" data-checked="false"><p>Release notes ${chip('task', 't4', 'FW-4')}</p></li>` +
        '<li data-type="taskItem" data-checked="false"><p>Desktop build signed</p></li></ul>' +
        `<h2>This release</h2>${chip('board', 'b-release', 'Releases')}`,
      ['t:t4', 'b:b-release'],
    );
    page(
      { _id: 'p-roadmap', title: 'Roadmap 2027', icon: '🗺️', cover: 'sky' },
      '<p>What we are building next, and why. Drag cards right on this page.</p>' +
        chip('board', 'b-roadmap', 'Roadmap') +
        '<h2>Why this order</h2><p>Work and docs first: every team asks for them, and they make chat stickier.</p>',
      ['b:b-roadmap'],
    );
    // A task's description: a page of its own, never in the tree.
    page(
      { _id: 'p-t1-desc', title: 'Softer palette for empty states', task: 't1' },
      '<p>Empty rooms, boards and inboxes read as cold. Warm them up without adding noise.</p>' +
        '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>Audit every empty state</p></li>' +
        '<li data-type="taskItem" data-checked="false"><p>Two palette options for review</p></li></ul>' +
        `<p>Builds on ${chip('task', 't7', 'FW-7')}.</p>`,
      ['t:t7'],
    );
    this.task('t1').page = 'p-t1-desc';
    for (const p of this.pages) this.pageText[p._id] = String(this.initial[p._id]).replace(/<[^>]+>/g, ' ');
  }

  private seed(now: number) {
    const board = (
      id: string,
      name: string,
      icon: string,
      room: string | undefined,
      cols: [string, string, StatusCategory][],
      intake?: string,
    ) => {
      this.boards.push({
        _id: id,
        space: 'fieldwork',
        name,
        icon,
        room,
        rank: between(this.boards.at(-1)?.rank, undefined)!,
        archived: false,
        intake: `${id}-${intake ?? cols[0][0]}`,
      });
      let rank: string | undefined;
      for (const [cid, cname, category] of cols) {
        rank = between(rank, undefined)!;
        this.columns.push({ _id: `${id}-${cid}`, board: id, name: cname, category, rank });
      }
    };
    board(
      'b-design',
      'Design',
      '🎨',
      'design',
      [
        ['backlog', 'Backlog', 'todo'],
        ['todo', 'To do', 'todo'],
        ['doing', 'Doing', 'doing'],
        ['review', 'Review', 'doing'],
        ['done', 'Done', 'done'],
      ],
      'todo',
    );
    board('b-release', 'Releases', '🚀', 'build', [
      ['todo', 'To do', 'todo'],
      ['progress', 'In progress', 'doing'],
      ['testing', 'Testing', 'doing'],
      ['shipped', 'Shipped', 'done'],
    ]);
    board(
      'b-roadmap',
      'Roadmap',
      '🗺️',
      undefined,
      [
        ['later', 'Later', 'todo'],
        ['next', 'Next', 'todo'],
        ['now', 'Now', 'doing'],
        ['shipped', 'Shipped', 'done'],
      ],
      'next',
    );
    const rows: [string, string, string, string | undefined, Priority][] = [
      ['Softer palette for empty states', 'b-design', 'doing', 'sofia', 'medium'],
      ['Make joining a call feel like pulling up a chair', 'b-design', 'todo', 'maya', 'high'],
      ['Connection indicator copy: Great, OK, Poor', 'b-release', 'testing', 'leo', 'low'],
      ['Release notes for 0.1.8', 'b-release', 'todo', 'jules', 'low'],
      ['Onboarding checklist for new spaces', 'b-roadmap', 'next', 'noah', 'none'],
      ['Lounge: soften the spatial falloff', 'b-design', 'doing', 'leo', 'medium'],
      ['Dark mode contrast pass', 'b-design', 'done', 'ava', 'low'],
      ['Fix the flaky upload test on CI', 'b-release', 'progress', 'jules', 'high'],
      ['Pick a typeface for headings', 'b-design', 'review', 'sofia', 'none'],
      ['Friday demo: the new direction', 'b-design', 'todo', 'you', 'medium'],
      ['Collect references for illustrations', 'b-design', 'backlog', 'maya', 'none'],
      ['Ship desktop auto-update', 'b-release', 'shipped', 'leo', 'medium'],
      ['Empty state for a brand new room', 'b-design', 'backlog', undefined, 'none'],
      ['Tasks and docs in Pingo', 'b-roadmap', 'now', 'you', 'high'],
      ['One-click self-hosting', 'b-roadmap', 'next', 'jules', 'low'],
      ['Mobile app', 'b-roadmap', 'later', undefined, 'none'],
    ];
    rows.forEach(([title, board, column, assignee, priority], i) => {
      const status = `${board}-${column}`;
      const cat = this.column(status).category;
      this.tasks.push({
        _id: `t${i + 1}`,
        space: 'fieldwork',
        board,
        number: i + 1,
        title,
        status,
        rank: between(this.cards(board, status).at(-1)?.rank, undefined)!,
        doneAt: closed(cat) ? now - DAY : undefined,
        priority,
        labels: [],
        assignees: assignee ? [assignee] : [],
        createdBy: 'maya',
        createdAt: now - (20 - i) * DAY,
        archived: false,
        events: [],
      });
    });
    this.counters.fieldwork = rows.length + 1;
    // The demo waits for the palette and the typeface; the palette has two subtasks, one done.
    this.deps = [
      { task: 't10', blocker: 't1' },
      { task: 't10', blocker: 't9' },
    ];
    for (const id of ['t7', 't13']) this.task(id).parent = 't1';
    this.github.fieldwork = {
      installs: [{ installation: 1, account: 'fieldwork-studio' }],
      choices: [],
      returned: false,
      envs: [{ name: 'Staging', branch: 'main' }, { name: 'Production' }],
    };
    const pr = (n: number, title: string, head: string, state: PrView['state'], envs: string[] = []): PrView => ({
      repo: 'fieldwork-studio/pingo',
      number: n,
      title,
      url: `https://github.com/fieldwork-studio/pingo/pull/${n}`,
      state,
      head,
      base: 'main',
      author: 'leo-codes',
      envs,
    });
    this.prs.t9 = [pr(128, 'FW-9: heading typeface', 'fw-9-heading-typeface', 'open')];
    this.prs.t14 = [
      pr(131, 'Task descriptions in the peek (FW-14)', 'fw-14-descriptions', 'draft'),
      pr(121, 'FW-14: boards and tasks', 'fw-14-boards', 'merged', ['Staging']),
    ];
    this.prs.t12 = [pr(97, 'Desktop auto-update (FW-12)', 'fw-12-auto-update', 'merged', ['Staging', 'Production'])];
    const gh = (id: string, kind: string, detail: string, ago: number) =>
      this.task(id).events.push({ kind, detail, at: now - ago });
    gh('t9', 'status', 'Review', 2 * 3_600_000);
    gh('t9', 'pr', 'fieldwork-studio/pingo#128', 2 * 3_600_000);
    gh('t14', 'env', 'Staging', 5 * 3_600_000);
    gh('t14', 'prMerged', 'fieldwork-studio/pingo#121', DAY);
    gh('t12', 'env', 'Production', DAY);
    gh('t12', 'env', 'Staging', 2 * DAY);
  }

  // Lookups

  private board(id: string) {
    return this.boards.find((b) => b._id === id && !b.archived) ?? fail('Board no longer exists');
  }
  private column(id: string) {
    return this.columns.find((c) => c._id === id) ?? fail('Column no longer exists');
  }
  private task(id: string) {
    return this.tasks.find((t) => t._id === id) ?? fail('Task no longer exists');
  }
  private columnsOf(board: string) {
    return this.columns.filter((c) => c.board === board).sort(byRank);
  }
  private cards(board: string, status: string) {
    return this.tasks.filter((t) => t.board === board && t.status === status && !t.archived).sort(byRank);
  }
  /** A board whose home room is gone is hidden, as on the server. */
  private readable(b: Board) {
    if (!b.room) return true;
    const room = this.host.rooms.find((r) => r._id === b.room);
    return !!room;
  }
  key(t: Task) {
    return `${this.prefixes[t.space] ?? 'T'}-${t.number}`;
  }
  /** A task chip as the demo user sees it. */
  private chip(t: Task, created: boolean): TaskLink {
    const b = this.boards.find((b) => b._id === t.board && !b.archived);
    const s = this.columns.find((c) => c._id === t.status);
    return b && s && !t.archived && this.readable(b)
      ? {
          task: t._id,
          created,
          private: false,
          key: this.key(t),
          title: t.title,
          statusName: s.name,
          category: s.category,
          assignees: [...t.assignees],
        }
      : { task: t._id, created, private: true, assignees: [] };
  }
  private related(ids: string[]) {
    return ids
      .map((id) => this.task(id))
      .filter((t) => !t.archived)
      .map((t) => this.chip(t, false));
  }
  private page(id: string) {
    const p = this.pages.find((p) => p._id === id && !p.archived);
    return p && this.pageReadable(p) ? p : fail('Page no longer exists');
  }
  private pageReadable(p: Page) {
    return !p.room || this.host.rooms.some((r) => r._id === p.room);
  }
  private pageSummary(p: Page): PageSummary {
    const { createdBy: _c, archived: _a, ...summary } = p;
    return { ...summary };
  }
  /** Every page under `id`, breadth first. */
  private subtree(id: string): Page[] {
    const out: Page[] = [];
    const queue = [id];
    while (queue.length) {
      const at = queue.shift()!;
      for (const p of this.pages)
        if (p.parent === at) {
          out.push(p);
          queue.push(p._id);
        }
    }
    return out;
  }
  private card(t: Task): TaskCard {
    return {
      _id: t._id,
      key: this.key(t),
      number: t.number,
      board: t.board,
      status: t.status,
      rank: t.rank,
      title: t.title,
      priority: t.priority,
      due: t.due,
      labels: [...t.labels],
      assignees: [...t.assignees],
      doneAt: t.doneAt,
      comments: t.discussion ? this.host.messages.filter((m) => m.room === t.discussion).length : 0,
      github: this.githubSummary(t),
      blockers: this.openBlockers(t) || undefined,
      progress: this.progress(t),
      parent: t.parent,
    };
  }
  private isOpen(t: Task) {
    return !t.archived && !closed(this.column(t.status).category);
  }
  private openBlockers(t: Task) {
    return this.deps.filter((d) => d.task === t._id && this.isOpen(this.task(d.blocker))).length;
  }
  private children(t: Task) {
    return this.tasks.filter((c) => c.parent === t._id && !c.archived);
  }
  private progress(t: Task) {
    const all = this.children(t);
    return all.length ? { done: all.filter((c) => !this.isOpen(c)).length, total: all.length } : undefined;
  }
  private waitsFor(from: string, to: string, seen = new Set<string>()): boolean {
    if (from === to) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return this.deps.some((d) => d.task === from && this.waitsFor(d.blocker, to, seen));
  }
  /** Runs `change` on `t`, then tells assignees of open tasks it was the last to hold up. */
  private unblocking<T>(t: Task, change: () => T): T {
    const waiting = this.deps.filter((d) => d.blocker === t._id).map((d) => this.task(d.task));
    const blocked = waiting.filter((w) => this.openBlockers(w));
    const out = change();
    for (const w of blocked)
      if (this.isOpen(w) && !this.openBlockers(w))
        for (const u of w.assignees) this.notify(u, 'unblocked', this.host.me, w.space, { task: w._id });
    return out;
  }
  /** As the server's card summary: any open PR shows as open, else draft, merged, closed. */
  private githubSummary(t: Task): TaskGithub | undefined {
    const rows = this.prs[t._id] ?? [];
    if (!rows.length) return undefined;
    const state = (['open', 'draft', 'merged'] as const).find((s) => rows.some((r) => r.state === s)) ?? 'closed';
    const order = this.github[t.space]?.envs.map((e) => e.name) ?? [];
    const reached = rows.filter((r) => r.state === 'merged').flatMap((r) => r.envs.filter((e) => order.includes(e)));
    const env = [...reached].sort((a, b) => order.indexOf(b) - order.indexOf(a))[0];
    return { prs: rows.length, state, env };
  }
  private githubOf(space: string): GithubSpace {
    return (this.github[space] ??= { installs: [], choices: [], returned: false, envs: [] });
  }
  private boardAutomation(board: string) {
    const cols = this.columnsOf(board);
    return (
      this.boardGithub[board] ?? {
        auto: true,
        review: cols.find((c) => c.name.toLowerCase().includes('review'))?._id,
        done: cols.find((c) => c.category === 'done')?._id,
      }
    );
  }
  private summary(b: Board): BoardSummary {
    return { _id: b._id, space: b.space, name: b.name, icon: b.icon, room: b.room, rank: b.rank };
  }
  private hit(t: Task): TaskHit {
    const b = this.board(t.board),
      s = this.column(t.status);
    return {
      ...this.card(t),
      space: t.space,
      boardName: b.name,
      boardIcon: b.icon,
      statusName: s.name,
      category: s.category,
    };
  }
  private log(t: Task, kind: string, detail = '') {
    t.events.unshift({ actor: this.host.me, kind, detail, at: Date.now() });
    t.events.length = Math.min(t.events.length, 20);
  }
  private edge(board: string, status: Column) {
    const cards = this.cards(board, status._id);
    return closed(status.category)
      ? between(undefined, cards[0]?.rank)!
      : between(cards.at(-1)?.rank, undefined)!;
  }
  private place(t: Task, to: Column, rank: string) {
    this.unblocking(t, () => this.put(t, to, rank));
  }
  private put(t: Task, to: Column, rank: string) {
    const from = this.column(t.status);
    if (to._id !== t.status) {
      if (closed(to.category) !== closed(from.category))
        t.doneAt = closed(to.category) ? Date.now() : undefined;
      this.log(t, 'status', to.name);
    }
    t.status = to._id;
    t.rank = rank;
  }

  // Links (refs)

  /** Replaces a message's `link` refs with the tasks its text links to now. */
  /** Pages each message links to, like the server's `p:` refs from `m:` sources. */
  messagePages: Record<string, string[]> = {};
  /** Meeting-notes pages by `room|date`, like the server's `meeting_notes`. */
  meetings: Record<string, string> = {};
  pageChips(message: string): PageLink[] | undefined {
    const ids = this.messagePages[message];
    if (!ids?.length) return undefined;
    return ids.map((id) => {
      const p = this.pages.find((p) => p._id === id && !p.archived);
      return p && this.pageReadable(p)
        ? { page: id, private: false, title: p.title, icon: p.icon }
        : { page: id, private: true };
    });
  }
  /** As `pages.meetingNotes`; the caller posts the room link when `created`. */
  meetingNotes(room: string, date: string, title: string, space: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return fail('Dates look like 2026-12-15');
    const key = `${room}|${date}`;
    const existing = this.pages.find((p) => p._id === this.meetings[key] && !p.archived);
    if (existing) return { page: existing._id, created: false };
    const page = this.mutate('pages:create', { space, room, title, icon: '📝' }) as string;
    this.meetings[key] = page;
    return { page, created: true };
  }
  indexMessage(message: string, body: string) {
    this.refs = this.refs.filter((r) => !(r.source === message && r.kind === 'link'));
    const pages = [...body.matchAll(/\/s\/[\w-]{1,64}\/p\/([\w-]{1,64})/g)].map((m) => m[1]);
    this.messagePages[message] = [...new Set(pages)].filter((id) => this.pages.some((p) => p._id === id));
    for (const [, slug, n] of body.matchAll(/\/s\/([\w-]{1,64})\/t\/[A-Za-z0-9]+-(\d+)/g)) {
      const space = this.host.spaceBySlug(slug);
      const t = this.tasks.find((t) => t.space === space && t.number === Number(n));
      if (t && !this.refs.some((r) => r.source === message && r.target === t._id))
        this.refs.push({ source: message, target: t._id, kind: 'link' });
    }
  }
  links(message: string): TaskLink[] | undefined {
    const out: TaskLink[] = [];
    for (const r of this.refs.filter((r) => r.source === message)) {
      const existing = out.find((l) => l.task === r.target);
      if (existing) {
        existing.created ||= r.kind === 'created';
        continue;
      }
      const t = this.tasks.find((t) => t._id === r.target);
      if (t) out.push(this.chip(t, r.kind === 'created'));
    }
    return out.length ? out : undefined;
  }

  // Dispatch

  query(path: string, a: Args): unknown {
    switch (path) {
      case 'notices:list':
        return this.notices
          .filter((n) => n.user === this.host.me && (a.includeDone || !n.done))
          .sort((x, y) => y.at - x.at)
          .map((n) => this.noticeView(n))
          .filter((n) => n !== null)
          .slice(0, 100);
      case 'boards:list':
        return this.boards
          .filter((b) => b.space === a.space && !b.archived && this.readable(b))
          .sort(byRank)
          .map((b) => this.summary(b));
      case 'boards:get': {
        const b = this.board(a.board as string);
        return {
          ...this.summary(b),
          intake: b.intake,
          columns: this.columnsOf(b._id).map(({ board: _, ...c }) => c),
          canManage: true,
          canEdit: true,
        } satisfies BoardInfo;
      }
      case 'tasks:column': {
        const all = this.cards(a.board as string, a.status as string);
        return {
          status: a.status as string,
          cards: all.slice(0, Math.min((a.limit as number) ?? 200, 1000)).map((t) => this.card(t)),
          count: all.length,
        } satisfies ColumnCards;
      }
      case 'tasks:get': {
        const t = this.task(a.task as string);
        const b = this.boards.find((x) => x._id === t.board) ?? fail('Board no longer exists');
        const s = this.column(t.status);
        return {
          ...this.card(t),
          space: t.space,
          boardName: b.name,
          boardIcon: b.icon,
          boardRoom: b.room,
          statusName: s.name,
          category: s.category,
          createdBy: t.createdBy,
          createdAt: t.createdAt,
          sourceMessage: t.sourceMessage,
          archived: t.archived,
          canEdit: true,
          discussion: t.discussion,
          page: t.page,
          events: [...t.events],
          blockedBy: this.related(this.deps.filter((d) => d.task === t._id).map((d) => d.blocker)),
          blocks: this.related(this.deps.filter((d) => d.blocker === t._id).map((d) => d.task)),
          subtasks: this.related(this.children(t).map((c) => c._id)),
          parentTask: t.parent ? this.related([t.parent])[0] : undefined,
        } satisfies TaskDetail;
      }
      case 'github:status': {
        const g = this.githubOf(a.space as string);
        return {
          configured: true,
          installUrl: 'https://github.com/apps/pingo/installations/new',
          installs: [...g.installs],
          choices: g.choices.filter((c) => !g.installs.some((i) => i.installation === c.installation)),
          returned: g.returned,
          envs: g.envs.map((e) => ({ ...e })),
          canManage: true,
        } satisfies GithubStatus;
      }
      case 'github:taskPrs':
        return [...(this.prs[a.task as string] ?? [])].sort((x, y) => y.number - x.number);
      case 'github:boardSettings': {
        const b = this.board(a.board as string);
        return { ...this.boardAutomation(b._id), connected: this.githubOf(b.space).installs.length > 0, canManage: true };
      }
      case 'tasks:find':
        return this.tasks.find((t) => t.space === a.space && t.number === a.number)?._id ?? null;
      case 'tasks:mine':
        return this.tasks
          .filter(
            (t) =>
              !t.archived && t.assignees.includes(this.host.me) && !closed(this.column(t.status).category),
          )
          .filter((t) => this.boards.some((b) => b._id === t.board && !b.archived))
          .map((t) => this.hit(t));
      case 'tasks:workingOn':
        return this.tasks
          .filter(
            (t) =>
              !t.archived &&
              t.space === a.space &&
              t.assignees.includes(a.user as string) &&
              this.column(t.status).category === 'doing',
          )
          .filter((t) => this.boards.some((b) => b._id === t.board && !b.archived && this.readable(b)))
          .slice(0, 10)
          .map((t) => this.hit(t));
      case 'tasks:search': {
        const q = String(a.text ?? '')
          .trim()
          .toLowerCase();
        if (!q) return [];
        const n = Number(q.split('-').at(-1));
        // As the server's full-text search: every word matches a word of the title, the last as a prefix.
        const terms = q.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
        const matchesTitle = (title: string) => {
          const words = title.toLowerCase().split(/[^\p{L}\p{N}]+/u);
          return (
            terms.length > 0 &&
            terms.every((term, i) =>
              words.some((w) => (i === terms.length - 1 ? w.startsWith(term) : w === term)),
            )
          );
        };
        return this.tasks
          .filter((t) => t.space === a.space && !t.archived && (t.number === n || matchesTitle(t.title)))
          .filter((t) => this.boards.some((b) => b._id === t.board && !b.archived))
          .sort((x, y) => Number(y.number === n) - Number(x.number === n))
          .slice(0, 20)
          .map((t) => this.hit(t));
      }
      case 'tasks:references': {
        const t = this.task(a.task as string);
        const out: TaskReference[] = [];
        for (const r of this.refs.filter((r) => r.target === t._id).reverse()) {
          const m = this.host.messages.find((m) => m._id === r.source && !m.deleted);
          const room = m && this.host.rooms.find((x) => x._id === m.room);
          if (!m || !room) continue;
          const existing = out.find((x) => x.message._id === m._id);
          if (existing) existing.created ||= r.kind === 'created';
          else
            out.push({
              message: { ...m, links: this.links(m._id) },
              room: { _id: room._id, name: room.name, kind: room.kind },
              created: r.kind === 'created',
            });
        }
        return out.slice(0, 20);
      }
      case 'tasks:chips': {
        const out: TaskLink[] = [];
        for (const id of (a.tasks as string[]).slice(0, 200)) {
          const t = this.tasks.find((t) => t._id === id);
          if (t && !out.some((l) => l.task === id)) out.push(this.chip(t, false));
        }
        return out;
      }
      case 'pages:tree':
        return this.pages
          .filter((p) => p.space === a.space && !p.archived && !p.task && this.pageReadable(p))
          .sort((x, y) => (x.parent ?? '').localeCompare(y.parent ?? '') || byRank(x, y))
          .map((p) => this.pageSummary(p));
      case 'pages:get': {
        const p = this.page(a.page as string);
        return {
          ...this.pageSummary(p),
          createdBy: p.createdBy,
          canEdit: true,
          canManage: true,
        } satisfies PageInfo;
      }
      case 'docs:comments':
        return this.discussion.filter((c) => c.page === a.page);
      case 'docs:versions':
        return this.versions.filter((c) => c.page === a.page);
      case 'docs:version':
        return this.versions.find((c) => c.id === a.version)?.data;
      case 'docs:search': {
        const terms = String(a.text)
          .toLowerCase()
          .split(/[^\p{L}\p{N}]+/u)
          .filter(Boolean);
        if (!terms.length) return [];
        const matches = (text: string) => {
          const words = text.toLowerCase().split(/[^\p{L}\p{N}]+/u);
          return terms.every((term, i) =>
            words.some((w) => (i === terms.length - 1 ? w.startsWith(term) : w === term)),
          );
        };
        return this.pages
          .filter((p) => p.space === a.space && !p.archived && this.pageReadable(p))
          .filter((p) => matches(`${p.title}\n${this.pageText[p._id] ?? ''}`))
          .slice(0, 20)
          .map((p): PageHit => ({
            page: this.pageSummary(p),
            snippet: (this.pageText[p._id] ?? '').trim().slice(0, 160),
          }));
      }
      case 'docs:backlinks': {
        this.page(a.page as string);
        const key = `p:${a.page}`;
        return this.pages
          .filter((p) => !p.archived && this.pageReadable(p) && this.pageRefs[p._id]?.includes(key))
          .map((p) => this.pageSummary(p));
      }
      case 'docs:taskPages': {
        const t = this.task(a.task as string);
        const key = `t:${t._id}`;
        return this.pages
          .filter(
            (p) =>
              p._id !== t.page && !p.archived && this.pageReadable(p) && this.pageRefs[p._id]?.includes(key),
          )
          .map((p) => this.pageSummary(p));
      }
      case 'calendar:list':
        return this.calls
          .filter(
            (c) =>
              c.room === a.room && c.start < Number(a.until) && c.start + c.minutes * 60000 > Number(a.from),
          )
          .sort((x, y) => x.start - y.start);
      case 'views:list':
        this.board(a.board as string);
        // Tab order as on the server: shared views, then the caller's own.
        return this.views
          .filter((v) => v.board === a.board)
          .sort((x, y) => Number(y.shared) - Number(x.shared));
    }
    return fail(`Unknown mock query: ${path}`);
  }

  /** Demo `imports.content`: decode the document the importer encoded and start the page's editor from it.
   *  Yjs loads only here, so demo code doesn't put it in the main chunk. */
  private async importContent(id: string, update: Bytes | undefined): Promise<null> {
    const page = this.page(id);
    if (!update) fail('Big documents can’t be imported in the demo');
    if (this.initial[page._id] !== undefined || this.pageText[page._id]?.trim())
      fail('That page already has content');
    const [Y, { yXmlFragmentToProsemirrorJSON }, { bytesFromJson }] = await Promise.all([
      import('yjs'),
      import('@tiptap/y-tiptap'),
      import('@rxferrix/client'),
    ]);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, bytesFromJson(update!));
    const json = yXmlFragmentToProsemirrorJSON(doc.getXmlFragment('default')) as JSONContent;
    const refs: string[] = [];
    const text: string[] = [];
    const walk = (n: JSONContent) => {
      const prefix = { taskRef: 't', pageRef: 'p', boardEmbed: 'b' }[n.type ?? ''];
      if (prefix && n.attrs?.id) refs.push(`${prefix}:${n.attrs.id}`);
      if (n.text) text.push(n.text);
      n.content?.forEach(walk);
      if (n.type === 'paragraph' || n.type === 'heading') text.push('\n');
    };
    walk(json);
    this.initial[page._id] = json;
    this.pageText[page._id] = text.join('');
    this.pageRefs[page._id] = [...new Set(refs)];
    return null;
  }
  mutate(path: string, a: Args): unknown {
    switch (path) {
      case 'notices:done': {
        const n = this.notices.find((n) => n._id === a.notice && n.user === this.host.me);
        if (!n) return fail('That item is gone');
        n.done = a.done !== false;
        return null;
      }
      case 'notices:doneAll':
        for (const n of this.notices) if (n.user === this.host.me) n.done = true;
        return null;
      case 'boards:create': {
        const id = `b-${crypto.randomUUID().slice(0, 8)}`;
        const name =
          String(a.name ?? '')
            .trim()
            .slice(0, 60) || 'Untitled board';
        this.boards.push({
          _id: id,
          space: a.space as string,
          name,
          icon: (a.icon as string) || '📋',
          room: (a.room as string) || undefined,
          rank: between(
            this.boards
              .filter((b) => b.space === a.space)
              .sort(byRank)
              .at(-1)?.rank,
            undefined,
          )!,
          archived: false,
          intake: `${id}-todo`,
        });
        let rank: string | undefined;
        for (const [cid, cname, category] of [
          ['todo', 'To do', 'todo'],
          ['doing', 'In progress', 'doing'],
          ['done', 'Done', 'done'],
        ] as const) {
          rank = between(rank, undefined)!;
          this.columns.push({ _id: `${id}-${cid}`, board: id, name: cname, category, rank });
        }
        return id;
      }
      case 'boards:update': {
        const b = this.board(a.board as string);
        if (typeof a.name === 'string') b.name = a.name.trim().slice(0, 60) || 'Untitled board';
        if (typeof a.icon === 'string' && a.icon.trim()) b.icon = a.icon.trim();
        if (typeof a.intake === 'string') b.intake = a.intake;
        return null;
      }
      case 'boards:setRoom':
        this.board(a.board as string).room = (a.room as string) || undefined;
        return null;
      case 'boards:reorder': {
        const rank =
          between(a.before as string | undefined, a.after as string | undefined) ??
          fail('The list changed; try again');
        this.board(a.board as string).rank = rank;
        return rank;
      }
      case 'boards:remove':
        this.board(a.board as string).archived = true;
        return null;
      case 'boards:addColumn': {
        const b = this.board(a.board as string);
        const cols = this.columnsOf(b._id);
        if (cols.length >= 20) fail('A board has at most 20 columns');
        const name = String(a.name ?? '').trim();
        if (!name || name.length > 32) fail('Column names have 1–32 characters');
        const at = cols.findIndex((c) => closed(c.category));
        const i = at < 0 ? cols.length : at;
        const id = `${b._id}-${crypto.randomUUID().slice(0, 6)}`;
        this.columns.push({
          _id: id,
          board: b._id,
          name,
          category: (a.category as StatusCategory) ?? 'doing',
          rank: between(cols[i - 1]?.rank, cols[i]?.rank)!,
        });
        return id;
      }
      case 'boards:updateColumn': {
        const c = this.column(a.status as string);
        if (typeof a.name === 'string') {
          const name = a.name.trim();
          if (!name || name.length > 32) fail('Column names have 1–32 characters');
          c.name = name;
        }
        if (a.category) c.category = a.category as StatusCategory;
        if (a.before || a.after)
          c.rank = between(a.before as string, a.after as string) ?? fail('The board changed; try again');
        return null;
      }
      case 'boards:removeColumn': {
        const c = this.column(a.status as string);
        if (this.cards(c.board, c._id).length) fail('Move the tasks out of this column first');
        const rest = this.columnsOf(c.board).filter((x) => x._id !== c._id);
        if (!rest.length) fail('A board needs at least one column');
        const b = this.board(c.board);
        if (b.intake === c._id) b.intake = (rest.find((x) => x.category === 'todo') ?? rest[0])._id;
        this.columns = this.columns.filter((x) => x._id !== c._id);
        return null;
      }
      case 'tasks:create': {
        const b = this.board(a.board as string);
        const title = String(a.title ?? '')
          .split(/\s+/)
          .filter(Boolean)
          .join(' ');
        if (!title || title.length > 200) fail('Task titles have 1–200 characters');
        const status = this.column((a.status as string) ?? b.intake ?? this.columnsOf(b._id)[0]._id);
        if (status.board !== b._id) fail("That column isn't on this board");
        const number = (this.counters[b.space] ??= 1);
        this.counters[b.space] = number + 1;
        const t: Task = {
          _id: crypto.randomUUID(),
          space: b.space,
          board: b._id,
          number,
          title,
          status: status._id,
          rank: this.edge(b._id, status),
          doneAt: closed(status.category) ? Date.now() : undefined,
          priority: (a.priority as Priority) ?? 'none',
          due: a.due as number | undefined,
          labels: (a.labels as string[]) ?? [],
          assignees: (a.assignees as string[]) ?? [],
          createdBy: this.host.me,
          createdAt: Date.now(),
          sourceMessage: a.sourceMessage as string | undefined,
          parent: (a.parent as string | null) ?? undefined,
          archived: false,
          events: [],
        };
        this.tasks.push(t);
        this.log(t, 'created');
        if (t.sourceMessage) this.refs.push({ source: t.sourceMessage, target: t._id, kind: 'created' });
        return { id: t._id, key: this.key(t) };
      }
      case 'tasks:update': {
        const t = this.task(a.task as string);
        if (typeof a.title === 'string') {
          const title = a.title.split(/\s+/).filter(Boolean).join(' ');
          if (!title || title.length > 200) fail('Task titles have 1–200 characters');
          if (title !== t.title) this.log(t, 'title', title);
          t.title = title;
          const desc = this.pages.find((p) => p._id === t.page);
          if (desc) desc.title = title.slice(0, 120);
        }
        if (a.priority && a.priority !== t.priority) {
          t.priority = a.priority as Priority;
          this.log(t, 'priority', t.priority);
        }
        if (a.clearDue) t.due = undefined;
        else if (typeof a.due === 'number') t.due = a.due;
        if (Array.isArray(a.labels))
          t.labels = [
            ...new Set(
              (a.labels as string[]).map((l) => l.trim().replace(/^#/, '').toLowerCase()).filter(Boolean),
            ),
          ];
        return null;
      }
      case 'tasks:moveTask': {
        const t = this.task(a.task as string);
        const to = this.column(a.status as string);
        if (to.board !== t.board) fail("That column isn't on this board");
        if (!a.before && !a.after) {
          if (t.status === to._id) return t.rank;
          const edge = this.edge(t.board, to);
          this.place(t, to, edge);
          return edge;
        }
        let rank =
          between(a.before as string | undefined, a.after as string | undefined) ??
          fail('The board changed; try again');
        // Same gap as someone else: bisect towards the next card, as the server does.
        const taken = () => this.cards(t.board, to._id).some((x) => x._id !== t._id && x.rank === rank);
        for (let i = 0; i < 8 && taken(); i++) {
          const next = this.cards(t.board, to._id).find((x) => x.rank > rank);
          rank = between(rank, next?.rank)!;
        }
        this.place(t, to, rank);
        return rank;
      }
      case 'tasks:moveMany': {
        const ids = [...new Set(a.tasks as string[])];
        if (ids.length > 100) fail('Edit at most 100 tasks at once');
        const all = ids.map((id) => this.task(id));
        if (!all.length) return null;
        if (all.some((t) => t.board !== all[0].board)) fail('Pick tasks from one board');
        if (a.status) {
          const to = this.column(a.status as string);
          if (to.board !== all[0].board) fail("That column isn't on this board");
          // Board order (column, then rank), at the column's edge: on top of a closed one, after an open one.
          const order = all
            .filter((t) => t.status !== to._id)
            .map((t) => ({ t, col: this.column(t.status).rank }))
            .sort((x, y) => (x.col !== y.col ? (x.col < y.col ? -1 : 1) : x.t.rank < y.t.rank ? -1 : 1))
            .map((x) => x.t);
          const cards = this.cards(all[0].board, to._id);
          if (closed(to.category)) {
            let next = cards[0]?.rank;
            for (const t of order.reverse()) this.place(t, to, (next = between(undefined, next)!));
          } else {
            let prev = cards.at(-1)?.rank;
            for (const t of order) this.place(t, to, (prev = between(prev, undefined)!));
          }
        }
        for (const t of all) {
          if (a.priority) this.mutate('tasks:update', { task: t._id, priority: a.priority });
          if (a.assignee) this.mutate('tasks:assign', { task: t._id, user: a.assignee, on: true });
          if (typeof a.archived === 'boolean')
            this.mutate(a.archived ? 'tasks:archive' : 'tasks:restore', { task: t._id });
        }
        return null;
      }
      case 'tasks:moveToBoard': {
        const t = this.task(a.task as string);
        const b = this.board(a.board as string);
        if (t.board === b._id) return null;
        const from = this.column(t.status);
        const cols = this.columnsOf(b._id);
        const to =
          cols.find((c) => c.name.toLowerCase() === from.name.toLowerCase()) ??
          (from.category === 'todo' ? cols.find((c) => c._id === b.intake) : undefined) ??
          cols.find((c) => c.category === from.category) ??
          cols[0];
        if (closed(to.category) !== closed(from.category))
          t.doneAt = closed(to.category) ? Date.now() : undefined;
        const rank = this.edge(b._id, to);
        this.unblocking(t, () => Object.assign(t, { board: b._id, status: to._id, rank }));
        this.log(t, 'board', b.name);
        return null;
      }
      case 'tasks:assign': {
        const t = this.task(a.task as string);
        const user = a.user as string;
        if (a.on && !t.assignees.includes(user)) {
          t.assignees.push(user);
          this.log(t, 'assigned', user);
          this.notify(user, 'assigned', this.host.me, t.space, { task: t._id });
        } else if (!a.on && t.assignees.includes(user)) {
          t.assignees = t.assignees.filter((u) => u !== user);
          this.log(t, 'unassigned', user);
          this.notices = this.notices.filter(
            (n) => !(n.user === user && !n.done && n.kind === 'assigned' && n.task === t._id),
          );
        }
        return null;
      }
      case 'tasks:depend': {
        const t = this.task(a.task as string),
          b = this.task(a.blocker as string);
        const at = this.deps.findIndex((d) => d.task === t._id && d.blocker === b._id);
        if (a.on && at < 0) {
          if (b.space !== t.space) fail("That task isn't in this space");
          if (t.archived || b.archived) fail('Restore the task first');
          if (this.waitsFor(b._id, t._id)) fail('Those tasks would end up waiting for each other');
          this.deps.push({ task: t._id, blocker: b._id });
          this.log(t, 'blockedBy', b._id);
        } else if (!a.on && at >= 0) {
          this.deps.splice(at, 1);
          this.log(t, 'unblockedBy', b._id);
        }
        return null;
      }
      case 'tasks:archive':
      case 'tasks:restore': {
        const t = this.task(a.task as string);
        const archived = path === 'tasks:archive';
        if (t.archived === archived) return null;
        if (!archived) t.rank = this.edge(t.board, this.column(t.status));
        this.unblocking(t, () => (t.archived = archived));
        this.log(t, archived ? 'archived' : 'restored');
        return null;
      }
      case 'github:authorize': {
        // No GitHub in the demo: come straight back with one installation to pick.
        const g = this.githubOf(a.space as string);
        g.returned = true;
        g.choices = [{ installation: 2, account: 'you' }];
        return '';
      }
      case 'github:link': {
        const g = this.githubOf(a.space as string);
        const c = g.choices.find((c) => c.installation === a.installation) ?? fail("Your GitHub account can't reach that installation");
        if (!g.installs.some((i) => i.installation === c.installation)) g.installs.push({ ...c });
        return null;
      }
      case 'github:unlink': {
        const g = this.githubOf(a.space as string);
        g.installs = g.installs.filter((i) => i.installation !== a.installation);
        return null;
      }
      case 'github:setEnvs': {
        const envs = (a.envs as EnvRule[])
          .map((e) => ({ name: e.name.trim(), branch: e.branch?.trim().replace(/^refs\/heads\//, '') || undefined }))
          .filter((e) => e.name);
        if (new Set(envs.map((e) => e.name.toLowerCase())).size !== envs.length)
          return fail('Each environment needs its own name');
        this.githubOf(a.space as string).envs = envs;
        return null;
      }
      case 'github:setBoard':
        this.boardGithub[a.board as string] = {
          auto: a.auto as boolean,
          review: (a.review as string | null) ?? undefined,
          done: (a.done as string | null) ?? undefined,
        };
        return null;
      case 'tasks:description': {
        const t = this.task(a.task as string);
        if (t.archived) fail('Restore the task to edit it');
        if (!t.page || !this.pages.some((p) => p._id === t.page)) {
          t.page = `p-${crypto.randomUUID().slice(0, 8)}`;
          this.pages.push({
            _id: t.page,
            space: t.space,
            rank: 'a0',
            title: t.title.slice(0, 120),
            task: t._id,
            createdBy: this.host.me,
            archived: false,
          });
        }
        return t.page;
      }
      case 'tasks:discussion': {
        const t = this.task(a.task as string);
        if (!t.discussion || !this.host.rooms.some((r) => r._id === t.discussion)) {
          t.discussion = `disc-${t._id}`;
          this.host.rooms.push({
            _id: t.discussion,
            space: null,
            name: this.key(t),
            topic: '',
            kind: 'discussion',
            position: 0,
            voice: [],
            private: false,
            audioProfile: 'voice',
            unread: 0,
            mentions: 0,
            myPerms: 4095,
          });
        }
        return t.discussion;
      }
      case 'calendar:cancel':
        this.calls = this.calls.filter((c) => c._id !== a.call);
        return null;
      case 'calendar:save': {
        const start = Number(a.start),
          minutes = Number(a.minutes);
        if (start <= Date.now()) fail('Choose a future start time');
        if (
          this.calls.some(
            (c) =>
              c.room === a.room &&
              c._id !== a.call &&
              c.start < start + minutes * 60000 &&
              c.start + c.minutes * 60000 > start,
          )
        )
          fail('Another call is scheduled in this room at that time');
        const _id = String(a.call ?? crypto.randomUUID());
        this.calls = this.calls.filter((c) => c._id !== _id);
        this.calls.push({
          _id,
          room: String(a.room),
          start,
          minutes,
          title: String(a.title),
          organizer: this.host.person(this.host.me)?.name ?? 'You',
          canEdit: true,
        });
        return _id;
      }
      case 'views:save': {
        this.board(a.board as string);
        const name = String(a.name ?? '')
          .split(/\s+/)
          .filter(Boolean)
          .join(' ');
        if (!name || name.length > 40) fail('View names have 1–40 characters');
        const label = typeof a.label === 'string' ? a.label.trim().replace(/^#/, '').toLowerCase() : '';
        const view: ViewInfo = {
          _id: (a.view as string) ?? `v-${crypto.randomUUID().slice(0, 8)}`,
          board: a.board as string,
          name,
          shared: !!a.shared,
          layout: a.layout as ViewInfo['layout'],
          group: a.group as ViewInfo['group'],
          mine: !!a.mine,
          assignee: (a.assignee as string) ?? undefined,
          priorities: [...new Set(a.priorities as Priority[])],
          label: label || undefined,
          canEdit: true,
        };
        const at = this.views.findIndex((v) => v._id === a.view);
        if (a.view && at < 0) fail('That view no longer exists');
        if (at >= 0) this.views[at] = view;
        else this.views.push(view);
        return view._id;
      }
      case 'docs:comment': {
        const id = crypto.randomUUID();
        this.discussion.push({
          id,
          page: String(a.page),
          parent: a.parent as string | undefined,
          anchor: String(a.anchor),
          author: this.host.me,
          at: Date.now(),
          body: String(a.body),
          resolved: false,
        });
        return id;
      }
      case 'docs:resolve': {
        const c = this.discussion.find((c) => c.id === a.thread);
        if (c) c.resolved = !!a.resolved;
        return null;
      }
      case 'docs:checkpoint': {
        const items = this.versions.filter((v) => v.page === a.page);
        if (items[0]?.data === a.data && items[0]?.title === a.title) return null;
        if (items.length >= 30) this.versions.splice(this.versions.indexOf(items[29]), 1);
        this.versions.unshift({
          id: crypto.randomUUID(),
          page: String(a.page),
          author: this.host.me,
          at: Date.now(),
          title: String(a.title),
          data: String(a.data),
        });
        return null;
      }
      case 'docs:connect':
        this.page(a.page as string);
        return { token: 'demo', canWrite: true };
      case 'pages:create': {
        const parent = a.parent ? this.page(a.parent as string) : undefined;
        const siblings = this.pages
          .filter((p) => p.space === a.space && !p.archived && p.parent === parent?._id)
          .sort(byRank);
        const id = `p-${crypto.randomUUID().slice(0, 8)}`;
        this.pages.push({
          _id: id,
          space: a.space as string,
          parent: parent?._id,
          rank: between(siblings.at(-1)?.rank, undefined)!,
          title: String(a.title ?? '')
            .replace(/[\u0000-\u001f]/g, ' ')
            .trim()
            .slice(0, 120),
          icon: (a.icon as string | null) || undefined,
          room: parent ? parent.room : (a.room as string | null) || undefined,
          createdBy: this.host.me,
          archived: false,
        });
        return id;
      }
      case 'imports:pages': {
        const items = (a.items as { title: string; icon?: string; parent?: string; within?: number }[]) ?? [];
        if (items.length > 100) fail('Import at most 100 pages per call');
        const ids: string[] = [];
        for (const it of items) {
          const parent = it.within !== undefined ? ids[it.within] : it.parent;
          const icon = it.icon && [...it.icon].length <= 8 ? it.icon : undefined;
          ids.push(
            this.mutate('pages:create', {
              space: a.space,
              parent,
              title: it.title.slice(0, 120),
              icon,
            }) as string,
          );
        }
        return ids;
      }
      case 'imports:content':
        return this.importContent(a.page as string, a.update as Bytes | undefined);
      case 'imports:uploadUrls': {
        const count = Number(a.count);
        if (!(count >= 1 && count <= 50)) fail('Ask for 1 to 50 upload URLs at a time');
        return Array.from({ length: count }, () => 'mock://upload');
      }
      case 'pages:update': {
        const p = this.page(a.page as string);
        if (typeof a.title === 'string')
          p.title = a.title
            .replace(/[\u0000-\u001f]/g, ' ')
            .trim()
            .slice(0, 120);
        if (typeof a.icon === 'string') p.icon = a.icon || undefined;
        if (typeof a.cover === 'string') {
          if (a.cover && !(COVERS as readonly string[]).includes(a.cover)) fail('Pick one of the covers');
          p.cover = a.cover || undefined;
        }
        return null;
      }
      case 'pages:moveTo': {
        const p = this.page(a.page as string);
        const parent = a.parent ? this.page(a.parent as string) : undefined;
        if (parent && (parent._id === p._id || this.subtree(p._id).some((d) => d._id === parent._id)))
          fail("A page can't go inside one of its own subpages");
        const rank = between(
          (a.before as string | null) ?? undefined,
          (a.after as string | null) ?? undefined,
        );
        if (!rank) fail('The list changed; try again');
        const room = parent ? parent.room : p.room;
        for (const d of [p, ...this.subtree(p._id)]) d.room = room;
        p.parent = parent?._id;
        p.rank = rank!;
        return rank;
      }
      case 'pages:setRoom': {
        const p = this.page(a.page as string);
        if (p.parent) fail("Subpages follow their parent's room");
        for (const d of [p, ...this.subtree(p._id)]) d.room = (a.room as string | null) || undefined;
        return null;
      }
      case 'pages:remove': {
        const p = this.page(a.page as string);
        for (const d of [p, ...this.subtree(p._id)]) d.archived = true;
        return null;
      }
      case 'pages:restore': {
        const p = this.pages.find((p) => p._id === a.page) ?? fail('Page no longer exists');
        for (const d of [p, ...this.subtree(p._id)]) d.archived = false;
        if (p.parent && this.pages.find((x) => x._id === p.parent)?.archived) p.parent = undefined;
        return null;
      }
      case 'views:remove':
        this.views = this.views.filter((v) => v._id !== a.view);
        return null;
    }
    return fail(`Unknown mock mutation: ${path}`);
  }
}
