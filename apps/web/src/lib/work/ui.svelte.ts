// W0 prototype glue (demo mode only). The heavy parts load lazily; this file stays tiny so the chat bundle
// doesn't grow. App.svelte fills in the navigation callbacks; components read and set the shared state.
import type { RoomSummary } from '../data';
import type { Work } from './store.svelte';

export type WorkView =
  { kind: 'board'; room?: string } | { kind: 'docs'; room: string } | { kind: 'page'; id: string };

export const workUi = $state<{
  store: Work | null;
  view: WorkView | null;
  /** Task open in the right panel. */
  peek: string | null;
}>({ store: null, view: null, peek: null });

/** Set by App.svelte: switch the main area to a work view (or back to chat with `null`). */
export const workNav: {
  go: (v: WorkView | null) => void;
  join: (room: RoomSummary) => void;
  /** Open a room's chat, optionally scrolled to a thread root. */
  room: (id: string, thread?: string) => void;
} = { go: () => {}, join: () => {}, room: () => {} };

export function workPath(space: string, v: WorkView): string {
  if (v.kind === 'page') return `/s/${space}/p/${v.id}`;
  if (v.kind === 'docs') return `/s/${space}/r/${v.room}/docs`;
  return v.room ? `/s/${space}/r/${v.room}/board` : `/s/${space}/work`;
}

export function parseWorkPath(path: string): WorkView | null {
  const room = path.match(/^\/s\/[^/]+\/r\/([^/]+)\/(board|docs)$/);
  if (room) return room[2] === 'board' ? { kind: 'board', room: room[1] } : { kind: 'docs', room: room[1] };
  const page = path.match(/^\/s\/[^/]+\/p\/([^/]+)$/);
  if (page) return { kind: 'page', id: page[1] };
  return /^\/s\/[^/]+\/work$/.test(path) ? { kind: 'board' } : null;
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
