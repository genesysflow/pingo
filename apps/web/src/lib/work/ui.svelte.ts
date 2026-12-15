// Work glue. Boards, tasks and My work run on the API; docs (pages) are still the W0 prototype, demo mode only.
// The heavy parts load lazily; this file stays tiny so the chat bundle doesn't grow. App.svelte fills in the
// navigation callbacks; components read and set the shared state.
import type { MessageView, RoomSummary } from '../data';
import type { Work } from './store.svelte';

/** A board on its own (`id`), or through a room's Board tab (`room`, plus `id` when the room has several). */
export type WorkView =
  | { kind: 'board'; id?: string; room?: string }
  | { kind: 'docs'; room: string }
  | { kind: 'page'; id: string }
  | { kind: 'mywork' };

export const workUi = $state<{
  store: Work | null;
  view: WorkView | null;
  /** Task open in the right panel: its id, or its key (`FW-12`) when it came from a link. */
  peek: string | null;
  /** The board last shown on its own: where "Create task" from a message goes when the room has none. */
  lastBoard: string | null;
  /** A board just created: its name starts selected. */
  freshBoard: string | null;
  /** A task just created: its peek opens with the title selected. */
  freshTask: string | null;
}>({ store: null, view: null, peek: null, lastBoard: null, freshBoard: null, freshTask: null });

/** `FW-12` → 12. */
export const taskNumber = (key: string) => Number(key.match(/^[A-Z][A-Z0-9]*-(\d+)$/)?.[1] ?? NaN);

/** A task link inside the app: `/s/<space>/t/<KEY>`, as chips and `/task` write them. */
export function parseTaskLink(href: string): { space: string; key: string } | null {
  const m = href.match(/^(?:https?:\/\/[^/]+)?\/s\/([^/]+)\/t\/([A-Z][A-Z0-9]*-\d+)\/?$/);
  return m ? { space: decodeURIComponent(m[1]), key: m[2] } : null;
}

/** Set by App.svelte: switch the main area to a work view (or back to chat with `null`). */
export const workNav: {
  go: (v: WorkView | null) => void;
  join: (room: Pick<RoomSummary, '_id' | 'name' | 'kind'>) => void;
  /** Open a room's chat. */
  room: (id: string) => void;
  /** "Create task" on a message; the work sidebar (which knows the space's boards) fills this in. */
  createFromMessage: (m: MessageView) => Promise<void>;
  /** `/task` in the composer: a task on the room's board (else the last or first board). */
  createTask: (room: string, title: string) => Promise<{ id: string; key: string }>;
} = {
  go: () => {},
  join: () => {},
  room: () => {},
  createFromMessage: async () => {},
  createTask: async () => {
    throw new Error('Boards are still loading. Try again in a moment.');
  },
};

export function workPath(space: string, v: WorkView): string {
  if (v.kind === 'mywork') return `/s/${space}/my-work`;
  if (v.kind === 'page') return `/s/${space}/p/${v.id}`;
  if (v.kind === 'docs') return `/s/${space}/r/${v.room}/docs`;
  if (v.room) return `/s/${space}/r/${v.room}/board${v.id ? `/${v.id}` : ''}`;
  return `/s/${space}/b/${v.id}`;
}

export function parseWorkPath(path: string): WorkView | null {
  const room = path.match(/^\/s\/[^/]+\/r\/([^/]+)\/(board|docs)(?:\/([^/]+))?$/);
  if (room)
    return room[2] === 'board'
      ? { kind: 'board', room: room[1], id: room[3] }
      : { kind: 'docs', room: room[1] };
  if (/^\/s\/[^/]+\/my-work$/.test(path)) return { kind: 'mywork' };
  const page = path.match(/^\/s\/[^/]+\/p\/([^/]+)$/);
  if (page) return { kind: 'page', id: page[1] };
  const board = path.match(/^\/s\/[^/]+\/b\/([^/]+)$/);
  return board ? { kind: 'board', id: board[1] } : null;
}

/** Loads the work store once (demo mode); components wait for `workUi.store`. */
export function loadWork() {
  if (!workUi.store) void import('./store.svelte').then((m) => (workUi.store = m.work));
}

/** "Meeting notes" in the Call Pill and Stage: create (or reopen) today's notes page and show it. */
export function openMeetingNotes(room: string | null) {
  if (!room || !workUi.store) return;
  const page = workUi.store.meetingNotes(room);
  workNav.go({ kind: 'page', id: page.id });
}
