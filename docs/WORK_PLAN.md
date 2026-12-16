# Pingo Work: plan for tasks and docs

> Status: proposal, nothing built. Written against Pingo v0.1.7 (`128b7e2`) and RxFerrix 0.22.0.
> Companion to `PLAN.md`. Proposed tables and functions here are **not** yet in `docs/API.md` or `pingo-proto`;
> each phase adds its part to those contracts when it lands.

---

## 1. What we're building

Two new parts of Pingo that feel like one product with chat and calls:

1. **Tasks**: a board like Jira's, but light. No required fields, no modal forms, no ticket ceremony.
   Cards move live on everyone's screen, and every action works from the keyboard.
2. **Docs**: pages like Notion's. A nested page tree, a block editor with slash commands, live co-editing with
   cursors, and embeds of tasks, boards and messages.

**The point is the integration, not the two apps.** A conversation in chat becomes a task in one keystroke.
A task's discussion is an ordinary Pingo thread, and you can hop into a call on it. Meeting notes start from the
Call Pill. A doc's checklist line turns into a task. Everything shows where else it's referenced.

**Product pillars, unchanged:** easy to use, fast, one binary to self-host.

### What "fluid" means, measurably

| Promise | Exit criterion |
|---|---|
| Creating a task is instant from anywhere | ≤ 2 keystrokes to open quick-add from any view; optimistic card painted in < 100 ms |
| No forms | Only a title is required. Every other field is edited inline. No full-page modal in the core flows |
| The board is live | Another person's move animates on your board within 300 ms on a LAN (FLIP animation, no reload) |
| Big boards stay smooth | 500-card board: first render < 150 ms, drag at 60 fps on a mid-range laptop |
| Nothing is lost | Every move, status change and delete has an undo toast (and Ctrl+Z) |
| Co-editing feels local | Keystrokes never wait on the network; remote edits appear in < 300 ms; no lost edits after a server restart |
| Keyboard-first | Everything on the board and in the editor is reachable without the mouse, and listed in the `?` sheet |

---

## 2. Design principles

1. **Space-level objects, room-level views.** Tasks and pages belong to a space. Either can have a *home room*,
   and a room shows its own tasks and pages in **Board** and **Docs** tabs next to Chat. Work isn't trapped in
   one room, but each room has a natural place for it. This extends PLAN.md's "every room is chat + call" idea
   to "every room is chat + call + work".
2. **Reuse the five primitives below** instead of building parallel systems for comments, notifications,
   access and search.
3. **Follow the RxFerrix rules in AGENTS.md.** Keystrokes, cursors and drag previews never go in the DB. Narrow
   index reads. No no-op writes. Small documents (warnings above 64 KiB, requests capped at 2 MiB).
4. **Don't break v0.1.7 installs or older desktop apps.** Changes must be additive. New required fields need
   migrations, and new values in shapes existing clients read must not crash them (§9).

---

## 3. The integration spine: five shared primitives

These primitives make the two parts one app. Build them first; every feature in §6 sits on them.

### 3.1 Access: no third permission system

- A task or page in a space checks `require_perm(space, …)`.
- A page or task can be **private** with `participants`, exactly like private rooms. Space owners keep access.
- A page homed in a private room inherits that room's access through `require_room`.
- Two new `Perm` bits:
  - `EDIT_WORK` (bit 10): create and edit tasks and pages.
  - `MANAGE_WORK` (bit 11): workflow statuses, views shared with everyone, deleting other people's pages and
    tasks.
- `DEFAULT_PERMS` gains `EDIT_WORK`. Existing `@everyone` roles don't have the bit, so a migration
  (`0001_work_perms` on `roles`, the server's first migration) grants it to `@everyone` **only where that role
  already has `SEND`**. A space that locked `@everyone` down stays locked down. Space owners already hold
  `Perm::all()`.
- **As built in W1: access is per board.** Every task belongs to a board, so a board homed in a private room
  is readable only by people who can open that room, and its tasks follow. Columns, counts and search check
  once per board; there's no per-task `restricted` flag to keep in step. Deleting a private room archives
  its boards. Private individual tasks (below) are deferred.
- **Restricted tasks (original proposal, deferred).** A task is *restricted* when it's private or homed in a private room. It carries a
  denormalized `restricted: bool` (in its indexes, see §4.1). Board columns read the public range, plus the
  restricted range filtered per card by `participants` or by room access (checked once per distinct room).
  Aggregate counts cover only public cards, and visible restricted cards are counted on top, so counts never
  leak. When a room becomes private or public, `rooms.update` re-flags its tasks in batches.
- Every search and list filters by readability, the way `messages.search` does.

### 3.2 Discussion: comments are Pingo threads

A task or page gets a **discussion room**, created lazily on the first comment:

- It's a normal `Room` row with `kind: Discussion` and `space: None`, plus three new optional fields:
  `subject_task`, `subject_page` and `subject_space`. These are plain optional ids rather than a data-carrying
  enum, which keeps them indexable and simple to migrate.
- `space: None` keeps it out of the `by_space_pos` range, so `rooms.list`, `spaces.list` unread walks and the
  sidebar never see it.
- The task or page stores `discussion: Option<Id<Room>>`.
- **Today `space: None` means "DM", so these existing functions need a change** (checked in code):

  | Function | Change |
  |---|---|
  | `model::require_room` | New `Discussion` branch: check access to the subject task or page |
  | `messages::notify_mentions` | It returns early when `room.space` is `None`; resolve the space through a new `room_space(room)` helper (`space.or(subject_space)`) |
  | `inbox::list` | Space name from the same helper |
  | `messages::search` | Walks `by_space_pos`, so it misses discussion comments; `search.all` adds them through a `by_subject_space` index |
  | `voice::join` | Works through `require_room`; the media token's capabilities come from the space perms |

  DM-only paths (`kind == Dm` checks in `messages::send`, `dms.rs`, `rooms.rs`) don't fire for discussions.
- What that buys: the composer, markdown, reactions, attachments, `@mentions` → Catch up inbox, unread state,
  typing indicators, edit and delete. Because every room has a call, there's also **"Hop in" on a task or doc**.

### 3.3 References: one `refs` table

- Internal links are plain URLs:
  - `/s/<slug>/t/<KEY-42>` for tasks;
  - `/s/<slug>/p/<pageId>` for pages;
  - the existing room and message routes.
- They're stored as ordinary markdown links in messages, so they still read correctly in old clients and in
  plain text.
- The `refs` table holds `source → target` rows. It's written at write time the way `messages.send` already
  parses `@name`:
  - message send and edit;
  - doc persistence (§5.4);
  - task description pages.
- `refs` powers:
  - **live chips** in chat (`PNG-42 · In progress · Ada`);
  - the **"Referenced in"** panel on tasks and pages;
  - backlinks;
  - "mentioned in #design" activity.
- Chips are hydrated server-side in `MessageView.links`, so a status change reruns the visible message page
  through normal reactivity. This means no per-chip subscription and stays well under the 1,024 live queries
  per socket. A chip shows only what the reader can see: a restricted task renders as "Private task".

```rust
/// Polymorphic keys as short strings ("m:<id>", "t:<id>", "p:<id>", "r:<id>"), encoded and decoded by a typed
/// `RefKey` enum in Rust. Two indexes instead of one per source and target kind.
#[table(name = "refs")]
#[index(by_source = [source])]                // diffed and replaced when the source is edited or flushed
#[index(by_target = [target])]                // "Referenced in", backlinks, chip hydration
pub struct Ref { pub space: Option<Id<Space>>, pub source: String, pub target: String }
```

### 3.4 Notices: inbox items that aren't messages

`Mention.message` is a required `Id<Message>`, and it's a hot table. Instead of migrating it, add a small
`notices` table:

- **Kinds:** `Assigned`, `DueSoon`, `MentionedInPage`, `WatchedChanged`.
- The Catch up inbox merges `mentions` and `notices`.
- Comments on tasks and docs are messages, so they already produce `Mention` rows.
- Older desktop apps read `inbox.list`, so its shape doesn't change. New clients call a new `inbox.feed`
  query. `inbox.count` stays message-only, and a new `inbox.feedCount` covers both.

```rust
/// At most one pending notice per (user, kind, subject): repeats update `actor` and the time instead of
/// inserting. Items are rechecked for access when hydrated, as inbox::list does.
#[table(name = "notices")]
#[index(by_user_done = [user, done])]
#[index(by_user_task = [user, task])]
#[index(by_user_page = [user, page])]
#[aggregate(pending_notices, group = [user, done])]
pub struct Notice { pub user: Id<User>, pub kind: NoticeKind, pub actor: Option<Id<User>>, pub space: Id<Space>,
                    pub task: Option<Id<Task>>, pub page: Option<Id<Page>>, pub done: bool }
```

### 3.5 Live channel: `/live` WebSocket

- The SFU data channel only reaches people in a call, so co-editing and board presence need their own channel.
- `/live` is a new route mounted through `app_routes`, like `/rtc`. It carries:
  - Yjs sync and awareness for docs (cursors, selections, who's here);
  - presence-only topics for boards (who's viewing, which card someone has open, drag ghosts).
- Nothing on this socket writes to the DB except the debounced doc flush (§5.4).
- The CRDT logic lives in a new library crate, **`crates/pingo-live`**. Like `pingo-sfu`, the server stays thin
  and the logic is testable without network.

---

## 4. Tasks

### 4.1 Data model (as built in W1; `crates/pingo-server/src/boards.rs`, `tasks.rs`, `views.rs`, `refs.rs`)

```rust
/// Per-space key prefix. Every card read depends on it, so it changes only on a rename, never per task.
#[table(name = "task_settings")] #[index(by_space = [space])]
pub struct TaskSettings { pub space: Id<Space>, pub prefix: String /* "FW", from the space name */ }

/// The task-number counter, in its own table so a new task doesn't rerun every open column.
#[table(name = "task_counters")] #[index(by_space = [space])]
pub struct TaskCounter { pub space: Id<Space>, pub next_number: u32 }

/// A space has many boards (§11.1, revised). A board may show up in one room's Board tab and then takes
/// that room's access; standalone boards (a roadmap) live in the sidebar.
#[table(name = "boards")] #[index(by_space_rank = [space, archived, rank])] #[index(by_room = [room])]
pub struct Board { pub space: Id<Space>, pub name: String, pub icon: String, pub room: Option<Id<Room>>,
                   pub intake: Option<Id<TaskStatus>> /* where new tasks land */, pub rank: String,
                   pub created_by: Id<User>, pub archived: bool }

/// Columns are per board. Category drives "done" semantics, moves between boards, burn-down later, and My work.
#[table(name = "task_statuses")] #[index(by_board_rank = [board, rank])]
pub struct TaskStatus { pub board: Id<Board>, pub name: String, pub category: StatusCategory /* Todo|Doing|Done|Canceled */,
                        pub rank: String }

#[table(name = "tasks")]
#[index(by_space_number = [space, number])]
#[index(by_board_status_rank = [board, archived, status, rank])]   // every column, ordered by hand
#[index(by_parent = [parent])]
#[index(by_source_message = [source_message])]
#[search_index(search_title, search = title, filter = [space])]
#[aggregate(tasks_per_status, group = [board, archived, status])]  // counts without reading cards
pub struct Task {
    pub space: Id<Space>, pub board: Id<Board>, pub number: u32, pub title: String /* ≤ 200 */,
    pub status: Id<TaskStatus>, pub rank: String /* fractional index */,
    pub done_at: Option<f64>,            // set on entering a closed (Done/Canceled) column
    pub parent: Option<Id<Task>>,
    pub priority: Priority /* None|Low|Medium|High|Urgent */, pub due: Option<f64>, pub labels: Vec<String>,
    pub assignees: Vec<Id<User>>,        // denormalized for the card; task_assignees is the index
    pub created_by: Id<User>, pub source_message: Option<Id<Message>>, pub archived: bool,
    pub discussion: Option<Id<Room>>,    // §3.2: made on the first comment or call, not on every peek
    // Later: page (description doc, W2); private + participants (deferred, see §3.1).
}

/// Join table: Vec fields can't be indexed. Powers "My work" and the assignee filter.
#[table(name = "task_assignees")] #[index(by_user_open = [user, open])] #[index(by_task = [task])]
pub struct TaskAssignee { pub task: Id<Task>, pub user: Id<User>, pub space: Id<Space>, pub open: bool }

/// History for the activity log. Append-only, never read by the board query.
#[table(name = "task_events")] #[index(by_task = [task])]
pub struct TaskEvent { pub task: Id<Task>, pub actor: Id<User>, pub kind: String, pub detail: String }

/// Saved views: personal (EDIT_WORK) or shared (the board's creator or MANAGE_WORK). The client applies the
/// filter to the column feeds it already has, so a view adds no read path. Calendar layout is W4.
#[table(name = "task_views")] #[index(by_board_rank = [board, rank])]
pub struct TaskView { pub board: Id<Board>, pub owner: Option<Id<User>> /* None = shared */, pub name: String,
                      pub layout: ViewLayout /* Board|List */, pub group: ViewGroup /* Status|Assignee|Priority */,
                      pub mine: bool, pub assignee: Option<Id<User>>, pub priorities: Vec<Priority>,
                      pub label: Option<String>, pub rank: String, pub created_by: Id<User> }

/// Message → task links (§3.3): `link` rows are rewritten on every edit, `created` marks "Create task".
#[table(name = "refs")] #[index(by_source = [source, kind])] #[index(by_target = [target])]
pub struct Ref { pub space: Option<Id<Space>>, pub source: String /* "m:<id>" */, pub target: String /* "t:<id>" */,
                 pub kind: String /* link|created */ }
```

**Why it looks like this:**

- **Fractional string ranks** (`"a0"`, `"a0V"`, …) instead of `i32 position`. A drag writes one row and never
  renumbers a column. Two people dropping into the same gap would get the same key, so the server checks
  and bisects again (found in W0). One shared helper serves tasks, pages and
  views, in Rust and TS, with the same tests on both sides.
- **No hot-row split.** The task row is small (title plus scalar fields). The large part, the description,
  lives in a page and the board query never reads it. A drag patches `status` and `rank` on a row of about
  300 bytes.
- **One subscription per column (to be confirmed by the W0 board spike).** A subscribed query reruns in full
  when anything it read changes, so a single `tasks.board` query would rerun the whole board on every card
  write. The proposal is `tasks.column(view, status)`: one subscription per column, 4–8 per board, far below
  the 1,024 limit. A move then reruns only the two columns it touches. Each column reads `take(200)` plus the
  aggregate count, and more cards page in on scroll. The spike measures both shapes on a 500-card board.
- **Done doesn't grow forever.** Archived cards are outside the board's index prefix. A card entering a
  closed column (Done, Canceled) lands at its top, so rank order there is "recently finished first" and the
  same `take(200)` reads the newest, without a second index. (The plan had a `done_at` index; W1 didn't need
  it.) Older cards page in on scroll.
- **The key is per space** (`ACME-42`), taken from `task_settings` in the same mutation. The single writer
  makes it race-free. It survives moving a task to another board, so links and chips never break.
- **Several boards per space, columns per board** (user request after the W0 prototype). Indexes are
  prefixed by `board`, so each board's columns stay narrow reads. Moving a task between boards rewrites
  `board`, `status` and `rank`: it keeps a column of the same name, else the board's intake column for
  to-do work, else the first column of the same category. A room's Board tab lists the boards homed there
  and switches between them.

### 4.2 Functions (as built in W1; the exact signatures are in `docs/API.md`)

| Module | Function | Kind | Notes |
|---|---|---|---|
| tasks | `column` | query | `board, status` → `ColumnCards` (≤ 200 cards in rank order, comment counts, an aggregate count). Views filter in the client, so there are no filter args |
| tasks | `get` / `find` | query | `task` → `TaskDetail` (fields, events tail, discussion id); `find(space, number)` resolves `FW-12` links |
| tasks | `mine` | query | Open tasks assigned to me across spaces |
| tasks | `search` | query | Exact key or number first, then title FTS |
| tasks | `references` | query | Messages that link to the task or that it was made from |
| tasks | `create` | mutation | `board, title, status?, assignees?, priority?, due?, labels?, parent?, sourceMessage?` → `{ id, key }` (`EDIT_WORK`, rate-limited) |
| tasks | `update` | mutation | Patch of scalar fields; skips no-op writes; writes `task_events` |
| tasks | `moveTask` | mutation | `task, status, before?, after?` → the new rank; no neighbours = the column's edge |
| tasks | `moveToBoard` | mutation | `task, board` → keeps the key; picks the column as in §4.1 |
| tasks | `moveMany` | mutation | Multi-select: ≤ 100 tasks on one board; status, priority, assignee or archive |
| tasks | `assign` / `archive` / `restore` / `discussion` | mutation | Assignees; soft delete for undo; the hidden discussion room |
| boards | `list` / `get` / `create` / `update` / `setRoom` / `reorder` / `remove` | query / mutation | Name, icon, intake, home room. Creating needs `EDIT_WORK`; changing needs the creator or `MANAGE_WORK` |
| boards | `addColumn` / `updateColumn` / `removeColumn` | mutation | ≤ 20 columns; removing one needs it empty |
| views | `list` / `save` / `remove` | query / mutation | Personal views need only `EDIT_WORK`; shared ones need the board's creator or `MANAGE_WORK` |

Not built: a paginated `tasks.list` (the List layout reuses the column feeds, ≤ 200 per column).

### 4.3 The board, made fluid

- **Quick-add everywhere.**
  - `C` anywhere, the palette's "New task", or typing at the bottom of a column.
  - Inline syntax: `Fix login @ada !high due:fri #bug`. Tokens become chips as you type, using the composer's
    suggestion engine.
- **Peek, don't navigate.** A task opens in the right panel (the slot Thread and Members use), so the board or
  chat stays visible. `Shift+Enter` or the expand button opens it full-width at `/s/<slug>/t/ACME-42`.
- **Inline everything.** Click a field to edit it. Keyboard shortcuts:
  - `S` status, `A` assign, `P` priority, `D` due date, `L` labels;
  - `J` / `K` move the selection;
  - `Alt+←/→` move the card between columns, `Alt+↑/↓` move it within a column.
- **Drag with intent.** Optimistic drop, `animate:flip` for every card that shifts, and multi-select with
  Shift/Ctrl followed by a drag or bulk shortcut. You can drop onto a room in the sidebar to re-home a card, or
  onto a person to assign them.
- **Live presence** over `/live`: avatars on cards others have open, and a faint ghost of a card someone is
  dragging.
- **Group by** status (default), assignee or priority, with a toggle between Board and List.
- **Subtasks** are tasks with `parent`. A checklist in a task's description converts to subtasks with one action.

---

## 5. Docs

### 5.1 Data model (proposed; as built in W2: `crates/pingo-server/src/pages.rs`, `docs.rs`)

As built, `pages` has no `task`, `discussion`, `private` or `participants` yet; `cover` is a preset name, not a
file. Content is `page_snapshots` (the folded state, inline ≤ 46 KiB or a file) plus `page_updates` (one row per
flush, inline or a file when a single flush is too big), and `page_text` holds the title on its first line so
search finds titles too. `page_versions` isn't built.

```rust
/// Tree metadata only, so the sidebar tree query never reads content.
#[table(name = "pages")]
#[index(by_space_parent_rank = [space, parent, rank])]
#[index(by_room = [room])]
pub struct Page {
    pub space: Id<Space>, pub parent: Option<Id<Page>>, pub rank: String,
    pub room: Option<Id<Room>>,          // shows in that room's Docs tab and inherits its access when private
    pub title: String, pub icon: Option<String>, pub cover: Option<Id<StoredFile>>,
    pub task: Option<Id<Task>>,          // set when this page is a task's description (hidden from the tree)
    pub discussion: Option<Id<Room>>,
    pub private: bool, pub participants: Vec<Id<User>>,
    pub created_by: Id<User>, pub archived: bool,
}

/// The CRDT state. Inline snapshot only while small (≤ 48 KiB raw, about 64 KiB in base64, the RxFerrix
/// warning size); bigger snapshots go to file storage. Read only by the /live hub, never by a subscription.
#[table(name = "page_content")] #[index(by_page = [page])]
pub struct PageContent { pub page: Id<Page>, pub snapshot: Option<Bytes>, pub snapshot_file: Option<Id<StoredFile>>,
                         pub seq: u64, pub updated_at: f64 }

/// Yjs updates appended between snapshots; compacted into page_content every ~100 rows or on last disconnect.
#[table(name = "page_updates")] #[index(by_page_seq = [page, seq])]
pub struct PageUpdate { pub page: Id<Page>, pub seq: u64, pub update: Bytes, pub authors: Vec<Id<User>> }

/// Plain-text projection for search; rewritten on flush only when the text changed.
#[table(name = "page_text")] #[search_index(search_text, search = text, filter = [space])]
pub struct PageText { pub page: Id<Page>, pub space: Id<Space>, pub text: String /* truncated to 32 KiB */ }

/// Named or periodic versions for history and restore (snapshot in file storage).
#[table(name = "page_versions")] #[index(by_page = [page])]
pub struct PageVersion { pub page: Id<Page>, pub file: Id<StoredFile>, pub authors: Vec<Id<User>>, pub label: Option<String> }
```

### 5.2 Editor

- **TipTap (ProseMirror) + `y-prosemirror`**, loaded as a lazy chunk. Chat stays on the current markdown
  composer, and the chat bundle doesn't grow.
- **Blocks:** paragraph, headings, bulleted, numbered and to-do lists, toggle, quote, callout, code (with
  highlighting), table, divider, and image or file (existing storage upload).
- **Pingo embeds:**
  - a task chip;
  - a **live task list or board view** (the Board component rendered inline, filtered);
  - a message quote (links to the message);
  - a page link;
  - a room link;
  - `@person`;
  - a date.
- **The same suggestion vocabulary as chat:** `@` people, `#` tasks, `[[` pages, `:` emoji, `/` commands. A
  shared `logic/suggest.ts` serves both the composer and the editor.
- **Block handles:** drag to reorder, plus a menu for turn into, duplicate, move up or down, copy link and
  **convert to task** (a to-do list converts item by item, each becoming a live chip).
- **Notion parity, as prototyped in W0:** an in-place `/` menu filtered by what you type, a bubble toolbar on
  selection (with "Turn into task"), placeholders per block, toggles, callouts, subpages created from `/page`
  or the tree (they appear as link blocks in the parent), and Enter in the title jumps into the body.
- **Markdown shortcuts and paste:** markdown, HTML and Notion exports paste cleanly.

### 5.3 Pages UI

- **Sidebar:** a collapsible **Docs** tree per space (drag to nest and reorder, fractional `rank`), plus
  "Recent" and "Favorites".
- **Room header:** Chat · Board · Docs tabs.
  - Docs lists pages homed in the room.
  - Board switches between the boards homed in the room (each board can also have saved `task_views`).
- **A page shows:** breadcrumbs, cover, icon, title and editor, plus a right rail with outline, "Referenced in" (from
  `refs`) and comments (the discussion thread).
- **Templates** are pages in a space-level Templates folder. "New from template" copies the snapshot.

### 5.4 Co-editing and persistence (`pingo-live`)

```text
browser/desktop ──WSS /live──► LiveHub (pingo-live, in pingo-server)
  y-sync + awareness            per open doc: tokio task holding a yrs::Doc in memory
                                 ├─ relays updates and awareness to the doc's other sockets (never the DB)
                                 ├─ flush: at most once per 10 s per doc while dirty, and on last disconnect/shutdown
                                 │    → app.mutation::<docs::persist>(page, merged_update, text, refs, mentions)
                                 │      (internal mutation: append page_updates, diff refs, upsert page_text only
                                 │       if the text changed, write MentionedInPage notices for new mentions)
                                 └─ compaction: every ~100 updates → internal action docs::compact
                                      (ctx.storage.store for big snapshots, then a mutation swaps the pointer
                                       and deletes the folded updates)
```

- **Auth:** the same pattern as `/rtc`. A `live.connect` mutation returns a short-lived signed token (like
  `voice.join` does), and the socket verifies it. Joining a doc or board topic then runs the internal query
  `docs::access` through the app (as `media.rs` already calls `app.query`). Access is rechecked on every flush,
  and the doc is dropped from the socket when access is revoked. Read-only users get sync without write.
- **Write rate:** at most one DB write per active doc every 10 s, however many people type. That meets
  PLAN.md's "about one update per 10 s per user" rule even for a lone editor. The rows written
  (`page_updates`) aren't read by any subscription, so a flush reruns nothing unless the doc's text or refs
  changed.
- **Size:** inline snapshots stop at 48 KiB raw, and anything bigger lives in file storage, so documents stay
  under the 64 KiB warning. `ctx.storage.store` only exists on actions (checked in RxFerrix's `CONTRACT.md`),
  so compaction is an internal action. Images are always files.
- **Text, refs and mentions are extracted in Rust with `yrs`** inside `pingo-live`, outside the mutation, so the
  mutation stays fast and does no I/O.
- **Restart safety:** up to 10 s of edits live only in the hub's memory between flushes. Clients keep their
  local Yjs state and resync on reconnect, so those edits merge back after a crash or a `--takeover`, and the
  hub flushes on graceful shutdown. The spike checks this with a kill test.
- **Fallback if the spike fails:** block rows (one `page_blocks` row per block, last writer wins per block,
  synced by reactive queries), with typing debounced into a block save every 2 s and `/live` used only for
  cursors. Less magical, but still within the rules.

---

## 6. Integration map

| Where | What it does | Built on |
|---|---|---|
| **Message actions** | "Create task" prefills the title from the message and sets `source_message`; the message gets a chip back to the task | `tasks.create`, refs |
| **Composer** | `/task …` quick-add; `#` suggests tasks, `[[` suggests pages; pasted internal URLs become chips | suggest.ts, refs |
| **Chat rendering** | Live chips for tasks and pages (status, assignee, title) | `MessageView.links` |
| **Room header** | Chat · Board · Docs tabs; the call stays in the pill while you switch. DMs have no space, so they get no tabs | `task_views.room`, `pages.room` |
| **DMs** | "Create task" from a DM message asks for a space (defaulting to the last one used). The chip back in the DM and the task's "Referenced in" entry show only to people who can read the DM | refs readability |
| **Task / doc discussion** | Comments are a thread; `@mentions` go to Catch up; **Hop in** starts a call on that task or doc | Discussion rooms |
| **Calls** | "Meeting notes" in the Call Pill and Stage creates a page under the room, dated, with attendees taken from `voice_states`, and posts a chip in the room chat | pages, refs |
| **Calls, later** | "Follow presenter": in a call, others' views follow the presenter's open doc or board (needs a new `DataMsg::Follow` in `pingo-proto`) | SFU data channel |
| **Docs** | `[ ]` line → "convert to task" (keeps a live chip in place); embed live board views; `@` mentions notify | refs, notices |
| **Catch up inbox** | Assigned to you, due tomorrow, mentioned in a page, a watched task changed; plus the existing mentions | `notices` + `mentions` |
| **Command palette** | Jump to a task by key or title, or a page by title; "New task", "New page", "My work" | `tasks.search`, `docs.search` |
| **Search** | One `search.all(space, text)` over messages, tasks and pages, readability-filtered | FTS indexes |
| **Sidebar** | "My work" entry with an open-count badge next to Catch up; Docs tree | `tasks.mine`, aggregates |
| **Members / profile card** | "Working on" shows the person's tasks in Doing | `task_assignees` |
| **Notifier** | Desktop notifications for notices, respecting DND | `notices` |
| **Room activity (optional)** | Coalesced lines in the home room, such as "Ada moved 3 tasks to Done"; a per-room setting, off by default | `task_events`, scheduled job |

---

## 7. Routing and UI structure

`App.svelte` routes by hand today (`/s/<slug>/r/<id>`, `/catch-up`, `/settings`). It gains:

- `/s/<slug>/r/<id>/board[/<boardId>]` and `/s/<slug>/r/<id>/docs`, for the room tabs;
- `/s/<slug>/b/<boardId>`, any board, including ones with no home room;
- `/s/<slug>/t/<KEY-N>`, a full task view (also opened as a peek in the right panel);
- `/s/<slug>/p/<pageId>`, a page;
- saved views as `?view=<id>` on a board or space route;
- `/my-work`.

`view` grows from `'chat' | 'inbox' | 'settings'` to include `'board' | 'page' | 'mywork'`. App.svelte is already
856 lines, so the first web step extracts routing into `lib/logic/router.svelte.ts` before adding routes.

New components:

- `Board.svelte`, `TaskCard.svelte`, `TaskPanel.svelte`, `QuickAdd.svelte`;
- `PageView.svelte`, `Editor.svelte` (lazy), `DocTree.svelte`;
- `LinkChip.svelte`, `ReferencedIn.svelte`.

---

## 8. Roadmap

Sizing assumes the same 2–3 engineers as PLAN.md. W1 and W2 run in parallel, and they ship together as one
release.

### W0: spikes (1–2 weeks). Each gives a yes or no answer.

> Results: [`docs/spikes/W0.md`](spikes/W0.md). Co-editing, board and bundle all came back **yes**. The
> clickable prototype is built; the hallway test ([script](spikes/W0-hallway.md)) still needs five people.

- [ ] **Co-editing spike:**
  - Setup: `pingo-live` with `yrs` behind `/live`, and TipTap + Yjs in the browser *and* in the Tauri webview
    (WebKitGTK). Three clients edit one page.
  - Kill the server mid-edit and restart it: no lost text.
  - Measure DB writes per second and flush latency.
  - Check that the hub can run the internal compaction action from route context (`app.run_action`), and
    that a snapshot round-trips through file storage.
  - **Yes** → CRDT. **No** → block-rows fallback (§5.4).
- [ ] **Board spike:** 500 cards with optimistic `move` and two clients moving at once. Compare one board query
  with one query per column. Measure rerun time, bytes sent per move, and drag frame rate.
- [ ] **Bundle check:** editor chunk ≤ 250 KB gzip, lazy-loaded; the chat route bundle unchanged.
- [ ] **Clickable prototype** (mock backend) of five journeys:
  - message → task;
  - board drag;
  - task peek and comment;
  - new page with a task embed;
  - meeting notes from a call.

  Hallway test with five people, as PLAN.md §6 does.

### W1: tasks MVP (3–4 weeks, backend + web)

- `task_settings`, `boards`, `task_statuses`, `tasks`, `task_assignees`, `task_views`, `task_events`.
- The `Perm` bits and the `0001_work_perms` migration.
- Board and List layouts, quick-add, the peek panel, inline edit, drag and keyboard moves, multi-select, and
  undo.
- Room Board tab, space work view, My work.
- Discussion rooms (§3.2) for task comments.
- `refs` + `MessageView.links` chips; "Create task" from a message; `/task` in the composer.
- `TestApp` tests for every permission path: private tasks, discussion-room access, cross-space isolation, and
  the migration on a v0.1.7 data copy.
- Mock backend and seed parity, so demo mode shows a populated board.

**Exit:** the team runs its own Pingo work on it for a week. The fluid criteria in §1 for tasks are measured
and met.

**W1 status (2026-12-15, branch `work/w1`, not pushed):** built and tested, exit not yet run.

- Built: every table above except private tasks; the migration; Board and List layouts with saved views,
  grouping and filters; quick-add (per column and `C`); the peek with inline fields, activity, archive, Hop
  in and comments in discussion rooms; drag, keyboard moves (`Alt+arrows`, `J`/`K`, `S`/`A`/`P`/`D`/`L`),
  multi-select (`x`, Shift/Ctrl-click) with bulk edits, undo (`Ctrl+Z`); Room Board tab, Boards in the
  sidebar, My work; chips from `MessageView.links`, "Create task" on messages, `/task` and `#` links in the
  composer, task links that open the peek; task comments in the inbox; demo mode on the same API shapes.
- Verified: `cargo test -p pingo-server` (69 tests, 14 for work; 76 with `--features work-spike`), clippy
  clean; `bun run test` (93), `bun run check`; the full mock e2e (28, 10 of them work journeys in
  `tests/e2e/work.spec.ts`) and the full real-server e2e (11, with `tests/e2e/real/work.spec.ts` covering a
  board, drag and reload, live updates for a second user, a task from a message and its chip, assign,
  comment, My work, the inbox, `/task`, `#` links, and reloading board, My work and task URLs). Server tests
  cover access per board, task links that never leak a message the reader can't see, bulk edits, and
  personal vs shared views. The migration ran on a copy of a v0.1.7 data dir seeded by v0.1.7's
  `dev:seed`: `@everyone` went from 483 to 1507 (EDIT_WORK added, nothing else), old messages still read,
  boards and tasks work, and a restart doesn't rerun it. That check was manual; it isn't in CI.
- Bundle: the chat route's main chunk grew 4.7 KB gzip (chips, "Create task", composer `/task` and `#`,
  inbox task items, function references). Boards, the peek and My work load as lazy chunks (WorkMain
  13.6 KB, TaskPanel 4.3 KB, Sidebar 2 KB gzip); demo-only code (the work mock and the docs prototype) isn't
  in the real build.
- Not built yet: private individual tasks (§3.1, deferred); inline quick-add tokens (`@ada !high due:fri`);
  dropping a card on a sidebar room or person; subtasks UI; cards past the first 200 per column; a default
  board for new spaces; `boards.restore`; live board presence (W2, needs `/live`); the editor's chips and
  board embeds still run on the docs prototype in demo mode only; no UI grants `MANAGE_WORK` yet (only the
  space owner has it); the peek of a board card isn't in the URL (`/t/KEY` links are).
- Known wrinkle: clients built before W1 count task comments in the inbox badge but can't list them,
  because `inbox.count` counts every pending item while `inbox.list` hides them without `includeWork`.
- Not measured: the §1 fluid criteria (drag-to-confirmed latency, rerun counts per move). RxFerrix keeps
  query read sets internal, so per-column reruns are correct by construction but unmeasured.

### W2: docs engine and pages (4–5 weeks, in parallel: live + web)

- `pingo-live` crate (hub, flush policy, `yrs` text/refs/mentions extraction), `/live` route, and `docs::persist`.
- `pages`, `page_content`, `page_updates`, `page_text`, and compaction.
- `DocTree`, `PageView`, the lazy `Editor` with the block set and suggestions from §5.2, and cursors and presence.
- Task descriptions as pages (`Task.page`).
- Board presence over `/live`.

**Exit:** three people co-edit a 20-page spec for a week with no lost edits, including across a server
`--takeover` restart. Editor criteria in §1 met.

**W2 status (2026-12-15, branch `work/w1`, not pushed):** built, apart from the cuts below; the exit's
week-long co-editing trial is still to run.

- Server: `pages` (tree, get, create, update, moveTo, setRoom, remove, restore) with access through the
  home room, and subpages copying their parent's room so nothing under a private page is public. A move that
  changes who can read a page needs its creator or MANAGE_WORK. `docs` (connect, search, backlinks, taskPages)
  is promoted from the W0 spike onto `pages`, with `/live` mounted in every build. The hub drops a removed page
  and closes its sockets (4404), rechecks access on every flush and every minute and closes sockets whose
  access dropped (4403), extracts refs (`taskRef`, `pageRef`, `boardEmbed`) next to the text and diffs them
  into `refs`, sends a flush too big to store inline through file storage, keeps the authors of a failed
  flush for the retry, and signs tickets with a `typ: live` claim. `tasks.chips` hydrates every task chip of
  a page in one query.
- Web: one UI path in both modes. The Docs tree, the room's Docs tab, the page header and backlinks read
  `api.pages.*`/`api.docs.*`, and the demo mock implements the same functions. Only the document source
  differs: a local TipTap document in demo mode, Yjs over `/live` (y-websocket, cursors, reconnect with a
  fresh ticket, gone and denied states) against a server. Meeting notes from the Call Pill and Stage now work
  against a server too: a dated page homed in the room, a template seeded by the client that created it, and
  a link posted in the room. (In W2 "today's page" was matched by title on the client; W3 replaced that
  with `pages.meetingNotes`, keyed on room and the caller's date.) The task peek's "Referenced in" lists the pages that mention the task. The prototype
  store (`store.svelte.ts`) is gone.
- Verified: `cargo test -p pingo-live` (13), `cargo test -p pingo-server` (80; 11 for docs), clippy clean;
  `bun run check` clean, `bun run test` (93); mock e2e 28/28; real e2e 13/13 (the calls test, which doesn't touch docs, failed once on the shared machine and passed twice on
  a rerun), including two new two-browser docs tests: live typing both ways, reload, the caret's name, a
  subpage link from the tree and delete closing the other editor; and meeting notes from a real call, with
  the template reaching the other browser and the chat link opening the page in place;
  the spike's durability e2e 3/3 (WebKitGTK peer, SIGKILL recovery). Main chunk 420.03 kB (139.23 kB gzip),
  +0.9 kB against W1; the editor chunk (TipTap, Yjs, y-websocket) loads with the first page, 549 kB (176 kB
  gzip).
- Deviations and cuts: one socket per open document instead of one multiplexed socket (a page view opens one
  document at a time). Not built: board presence over `/live`, task descriptions as pages (built later, see W4), page discussions,
  `@` mentions in pages (built in W3), version history, and the page chip under a message (built in W3). The server has `pages.moveTo`, `setRoom` and `restore`, but the
  UI doesn't use them yet: no drag to reorder or nest in the tree, no re-homing a page, and "Delete page"
  removes the page and its subpages at once, with no confirmation or undo. No role editor exists yet, so read-only pages can't be reached
  from the UI; the Rust tests cover read-only tickets.

### W3: integration (3 weeks)

- `notices`, `inbox.feed`, `inbox.feedCount`, and DueSoon scheduling (`scheduler.run_at` due − 24 h, rescheduled
  when `due` changes).
- Doc embeds: task chips, live board views and message quotes. `[ ]` → task. `@` in docs notifies.
- "Referenced in" panels and backlinks.
- Meeting notes from the Call Pill and Stage.
- `search.all`, plus palette entries for tasks and pages.
- Members "Working on" card; Notifier for notices.

**Exit:** each row of the §6 integration map works end to end in demo mode and against a real server.

**W3 status (2026-12-15, branch `work/w1`, not pushed):** done. Every row the plan kept works in demo mode and
against a real server, except two proven in demo only: Hop in (it starts a call, which the real e2e doesn't
drive from a task) and the Notifier. The rest are cut or deviate, as listed below. The exit, row by row (✓ proven by the
named test, – cut or deviation):

- Verified: `cargo test -p pingo-server` (89), `-p pingo-live` (13), `-p pingo-proto` (9), clippy and fmt
  clean; `bun run check` clean, `bun run test` (94); mock e2e 30/30; real e2e 14/14. Main chunk 428.92 kB
  (141.87 kB gzip), +8.9 kB against W2; the editor chunk is unchanged at 549 kB (176 kB gzip).
- Contract: `PROTOCOL` is 2 (`MIN_PROTOCOL` stays 1). The desktop app shows work only on a protocol 2 server;
  the web app always does. Live text indexes `mention` nodes as `u:` refs.
- Notices are built as `notices.list/done/doneAll` plus `inbox.feedCount`, and the web merges them with
  `inbox.list` by time, instead of one server-side `inbox.feed`: no union type, and `inbox.list` stays exactly
  as old apps read it. `WatchedChanged` is cut: there's no watch feature.

| §6 row | Demo | Real server | Proof / note |
|---|---|---|---|
| Message actions | ✓ | ✓ | `e2e/work.spec.ts` journeys; `real/work.spec.ts` |
| Composer: `/task`, `#` | ✓ | ✓ | same two specs |
| Composer: pasted page URLs as chips | ✓ | ✓ | any page link in a message becomes a chip (`MessageView.pages`) |
| Composer: `[[` pages | ✓ | ✓ | filters `pages.tree` on the client (titles you can read) and inserts a page link, which becomes a chip; mock composer spec and `real/docs.spec.ts` |
| Chat rendering: task chips | ✓ | ✓ | same two specs |
| Chat rendering: page chips | ✓ | ✓ | `MessageView.pages`; mock journeys and `real/docs.spec.ts` (meeting notes) |
| Room header tabs | ✓ | ✓ | `real/work.spec.ts`, `real/docs.spec.ts` |
| DMs: "Create task" asks for a space | – | – | deviation: DMs are listed inside a space's sidebar, so the task goes to the space being viewed (its room board, last board or first board); no picker. The server lets a DM message feed any board, and only the DM's members see it in "Referenced in" (`work_tests.rs`) |
| Task discussion, Hop in | ✓ | ✓ (comments) | Hop in only in the mock spec |
| Doc discussion | – | – | cut with page discussions |
| Meeting notes | ✓ | ✓ | `real/docs.spec.ts`; `pages.meetingNotes` keys the page on room and the caller's date, race-free |
| Docs: `[ ]` → task, board embeds | ✓ | ✓ | mock `Notion-style docs` spec; `real/docs.spec.ts` (keys follow document order: conversions run one at a time) |
| Docs: `@` notifies | ✓ (menu; demo has nobody else to notify) | ✓ | `real/docs.spec.ts`: a mention reaches Bob's Catch up after the 10 s save |
| Catch up: notices | ✓ | ✓ | mock `Catch up shows work notices`; `real/work.spec.ts` (assigned); due soon in `notices_tests.rs` only |
| Command palette: tasks, pages | ✓ | ✓ | mock `the palette finds tasks and pages`; `real/work.spec.ts` (task), `real/docs.spec.ts` (page); plus "My work" and "New page" actions ("New task" isn't one) |
| `search.all` | ✓ | ✓ | the palette's query; access per kind in `work_tests.rs` |
| Sidebar: My work, Docs tree | ✓ | ✓ | the badge counts my open tasks in the space (accent when any is overdue) from the same `tasks.mine` query; mock palette spec, `real/work.spec.ts` |
| Members: "Working on" | ✓ | ✓ | a toggle per member in the Members panel (there's no profile card); mock spec and `real/work.spec.ts` |
| Notifier for notices | ✓ | not checked | alerts and chimes like messages, and Do not disturb now holds all alerts; no e2e drives background notifications |
| Room activity lines | – | – | optional, cut |
| Message-quote embeds in docs | – | – | cut |

### W4: power features (later, pick by demand)

- Custom fields (`task_fields` + `task_values` tables) and a calendar layout.
- Inline doc comments anchored with Yjs relative positions.
- Version history UI and restore.
- Templates gallery.
- Simple automations, such as "when moved to Done, post in room" or "when created in #bugs, label bug".
- Import from Jira CSV and Notion markdown (as a workflow, batched per RxFerrix limits); export pages to
  markdown. **Outline import is built** (2026-12-15, see below).
- Read-only public share links for pages.
- Follow presenter (`DataMsg::Follow`).
- Optional coalesced room activity lines.

**Outline import (2026-12-15, branch `work/w1`, not pushed):** "Import from Outline" in the Docs section takes
an Outline export: the JSON zip (keeps the most), the Markdown zip, one collection's `.json` or a single `.md`.
- How: the browser reads the zip (fflate) and converts each document into the page schema, using the same
  extension list as the editor (`documentExtensions`), then encodes it as the Yjs update the editor would have
  written. The server only creates the tree (`imports.pages`, 100 per call) and stores each document as an empty
  page's first update (`imports.content`, an action so big documents can come as an upload), reading search text
  and refs from the bytes with `pingo_live::digest`. Everything lands under one new top-level page, "Imported from
  Outline", so a bad import is one delete. Not a server workflow: the conversion needs the editor's schema, which
  only the client has, and the batches keep each mutation short.
- Kept: collections and nesting in Outline's order, headings, lists, checklists, code, quotes, notices (callouts),
  toggles, rules, bold/italic/strike/underline/code, outside links, emoji icons. Links and document mentions
  between imported pages become page chips (clickable, and they count as backlinks).
- Images and attachments in the zip come along as image and file blocks (see "Images and files in pages" below).
- Degraded, and listed in the dialog before and after: images and attachments that aren't in the export (external
  images keep a link), or that sit in a heading, table cell or callout, become "[Image: …]" / "[Attachment: …]"
  placeholders; tables become one line per row; people mentions become plain "@name" (nobody is notified); highlights, colours and comments are dropped; a
  document that still doesn't fit the schema comes over as plain text. Links into the old Outline (`/doc/…`) to
  documents outside the export become plain text. Outline's markdown quirks are handled: the repeated `# Title`,
  `\` for an empty paragraph, `!!placeholders!!` from templates.
- Limits: imported pages are readable by the whole space, private Outline collections included (the dialog says
  so); a space holds ≤ 1000 pages, checked before anything is created, and if the tree still fails part way the
  pages made so far are removed again; authors, dates and history aren't kept; the whole zip is read into memory
  and decompressed on the main thread (documents first, then only the files a document uses, ≤ 100 MB each), so
  a very large export may freeze the tab for a while or fail to load. Someone who has an imported page
  open before its content lands keeps seeing it empty until they reopen it (the hub keeps the document in memory
  while a socket is open); if they type first, that page's import fails with `not_empty` and is listed.
- Verified: `imports_tests.rs` (3: tree batches and order, the empty-page guard with access, search and
  backlinks, the upload path) and `pingo-live` `digest`; vitest `outline-import.test.ts` (11: both formats, the
  schema check through Yjs, batching, failures, a half-made tree taken back, Outline's markdown quirks). The two
  real Markdown exports in Outline's own test fixtures (`server/test/fixtures/outline-markdown*.zip`) were run
  through the reader and encoder once, not committed (Outline's licence): every page fit the schema. No real JSON
  export was available; that path is built from Outline's exporter source (`ExportJSONTask.ts`) and its node
  definitions; e2e in demo mode (`work.spec.ts`) and on the real server (`real/docs.spec.ts`: tree,
  blocks, a chip to the linked page and its backlink, reload, search by body text). The importer is a lazy
  25.6 kB chunk (10.7 kB gzip); the main chunk grew 0.6 kB.

**Images and files in pages (2026-12-16, branch `work/w1`, not pushed):** the image and file blocks of §5.2.
- Editor: `/image` and `/file` in the slash menu, pasting files and dropping them onto the page (≤ 10 at once)
  upload through `files.generateUploadUrl` and insert blocks where the caret or drop point is. An image block
  shows the file inline (PNG, JPEG, GIF, WebP, AVIF, BMP, SVG); anything else is a file card with name, size and
  a download link. Nodes store the storage id, never a URL (API.md, "Live documents"), so pages survive a server
  moving and the desktop app points them at its own server. Only this app's markup parses into these blocks:
  pasted web images (remote or `data:` URLs) never land in a page. Search finds pages by an image's alt text or a
  file's name (`pingo-live` text extraction).
- Outline import: files of the zip that a document uses are uploaded after the tree and before the documents,
  once each however many pages use them, 50 upload URLs per `imports.uploadUrls` call, three uploads at a time;
  a `rate_limited` call waits a minute and retries. JSON exports find files by attachment id
  (`/api/attachments.redirect?id=…`) or a public bucket URL ending in the key, with Outline's names and content
  types; Markdown exports by path relative to the document (`uploads/…`, `./uploads/…`, `public/…`). An image
  in a line splits it around the block. A file over 100 MB, or one that fails to upload, becomes a placeholder
  and is listed after the import. Files nobody points at, or that could only become placeholders, aren't
  uploaded (or even decompressed) and are counted in the summary.
- Limits: like chat attachments, a file's URL is a capability (whoever has it can open it, and the dialog says
  so); files outlive the pages they're in (no cleanup when a page or block goes); no resizing, captions or
  galleries.
- Verified: `imports_tests.rs` (4, adds `upload_urls_come_in_batches_for_editors_only`), `pingo-live`
  `images_and_files_are_found_by_name`; vitest `outline-import.test.ts` (19: blocks and splitting, blocks inside
  lists, checklists, quotes and toggles from both formats, placeholders where blocks can't go or files are
  missing and no upload for those, both zip formats, upload batching, dedupe, failures, no URLs);
  both of Outline's real Markdown fixture zips again (every referenced image resolved, none degraded, not
  committed); e2e in demo mode (drop and slash menu; Outline import with an image and an attachment) and on the
  real server (slash menu upload seen by a second editor and kept on reload; Outline import whose image loads
  from `/api/storage/` after a reload and whose attachment downloads byte for byte). Full suites: `bun run test`
  113, mock e2e 32/32, real e2e 16/16. Main chunk 429.60 kB (142.06 kB gzip); the importer chunk is 31.6 kB
  (12.8 kB gzip); the editor chunk 554 kB (178 kB gzip).

**Task descriptions (2026-12-16, branch `work/w1`, not pushed):** the W2 cut "task descriptions as pages",
asked for after testing the peek.
- Server: `Page.task` and `Task.page`. `tasks.description` makes the page on first use (EDIT_WORK, not for an
  archived task), like `tasks.discussion`. The page keeps the task's title (renames follow) so search, mentions
  and "Referenced in" name it, and `PageSummary.task` / `NoticePage.task` tell the client to open the task.
  `by_space_tree` gained `task`, so the tree, `last_sibling` and the import's 1000-page count read only real
  pages and descriptions never use up the cap; migration `0002_page_task` gives older pages `task: null`, since an
  index keys a missing field apart from `null`. Access defers to the task in `pages::readable` and
  `Readable::page`, so `pages.get`, `/live` tickets and the hub's rechecks, search, backlinks and mention notices
  follow the task's board wherever it moves. Tree operations on a description are `task_description`.
- Web: a Description section in the task peek. "Add a description…" makes the page, and the editor (and its
  `/live` socket) only loads once there is one. It's `PageView` in a compact `description` mode: no title,
  cover or breadcrumbs, the block grip without the `+`, menus kept inside the panel, `[[` pages made at the top
  level in the board's room, new tasks on the task's board. The peek is 420 px wide (was 380). A description
  opened on its own (search, a link) shows its task instead, the palette lists a matching description as its task
  (or not at all when the task is listed), and Catch up says "Open task". The slash menu scrolls into view near
  the panel's bottom. Also fixed: the editor never started when its module was cached and resolved before the
  page metadata arrived, and Escape that closed an editor menu also closed the task panel.
- Not built: a description's history or templates; converting a description checklist into subtasks.
  Pre-existing and left alone: a flush with several authors credits its first author, so a mention typed by
  the second one doesn't notify the first.
- Verified: `cargo test -p pingo-server` 95 (adds the migration's test and
  `a_task_description_is_a_hidden_page_readable_as_the_task_is`: idempotent create, hidden from the tree,
  title follows, tree operations refused, access, ticket and search lost when the task moves to a private
  room's board), clippy clean; `bun run check` clean, `bun run test` 113; mock e2e 33/33 (adds the seeded
  description, chip and "Referenced in", writing one with the slash menu, Escape, kept after closing, not in the
  tree, a direct link opening the task, the palette listing it once);
  real e2e: the docs, work and inbox specs 8/8, including a new two-browser test (live co-editing, a mention
  whose Catch up item opens the task, kept on reload).

**Referencing work in chat (2026-12-16, branch `work/w1`, not pushed):** asked for after the descriptions.
`#FW-12` and `[[title` already linked tasks and pages, but nothing pointed at them.
- `#` now references a task or a page. Alone it offers your open tasks in the space and the first pages; with a
  word it searches tasks (`tasks.search`) and page titles. A bare `#` and Enter sends text unless an arrow key
  picked something. `[[` still links pages only.
- A `#` button in the composer toolbar, and "#task or page" in the hint line.
- "Copy link" on the task peek (link icon) and in a page's breadcrumb bar. Pasting a task or page URL into the
  composer turns it into `[FW-12](/s/…/t/FW-12)` or `[Page title](/s/…/p/…)`; the server already made chips from
  bare URLs, so the chip is the same either way. The composer loads the page tree while focused, for titles.
- Web only; no contract change. Verified: `bun run check` clean, `bun run test` 113, mock e2e 34/34 (adds the
  button, bare `#`, a page by `#`, Copy link pasted from a task and a page), real e2e chat, work and docs specs
  9/9.

**GitHub (2026-12-16, branch `work/w1`, not pushed):** asked for so a task shows its pull requests and which
environment it reached. Decided with the user: a GitHub App; environments from both a branch mapping and GitHub
Deployments; tasks move as PRs open and merge, per board and switchable off. `crates/pingo-server/src/github.rs`.
- Setup: each server registers its own GitHub App (docs/SELF_HOSTING.md "GitHub"); its credentials live in the
  Environment. Space admins (Manage space) connect in Settings → GitHub. GitHub doesn't vouch for the
  installation id in its setup redirect, so Connect GitHub signs the admin in with GitHub (signed `state`) and
  offers the installations their GitHub account can reach. The redirect only bounces `code` and `state` to the
  app in the URL fragment; the app finishes with `github.connect` as the signed-in user, so someone else's
  browser can't complete another admin's attempt.
- Webhooks (`/github/webhook`) are checked (HMAC over the raw body, constant time) in an action; mutations do no
  network I/O. `pull_request`: keys (`PREFIX-n`, any case, on word boundaries, ≤ 20) in the head branch, title
  and body link tasks, only in spaces the installation is connected to; one `task_prs` row per task and PR;
  `Task.github` keeps a card summary (count, state, furthest environment) so columns read no PR rows. Activity
  gets actor-less events (`TaskEventView.actor` is optional now; the UI says "GitHub").
- Moves, on a PR changing state: an open PR moves the task to the board's review column (default: the first
  column named like "review"); when nothing is open or draft and one merged, to its Done column (default: the
  first Done column). Only forward, never out of a closed column, never an archived task, never for a PR from a
  fork (it still links). `github.setBoard`
  turns it off or picks other columns.
- Environments, in promotion order per space. A branch maps pushes to an environment; otherwise a successful
  deployment to an environment of that name counts (unlisted ones, like per-PR previews, are ignored, and so are
  deployments to a branch-mapped one). Renamed or removed environments drop off cards and the peek. The
  `track` action asks GitHub's compare API which merged PRs (newest 50 per repo) the new head contains: one call
  when it moved forward from the last head, one per PR otherwise, so rollbacks take PRs out again. A merge
  rechecks against each environment's current head and can only add; heads carry the delivery's arrival time so
  an older delivery finishing late can't move one back. Disconnecting (or uninstalling) removes the links and
  badges in batches.
- UI: a PR badge on cards (state, environment), "Pull requests" in the peek with environment pills and "Copy
  branch name" (`fw-12-title-words`), a GitHub control in the board header, Settings → GitHub (install link,
  Connect, accounts, environments editor). Demo mode has seeded PRs and environments.
- Not built: GitHub issues, commit links, check status, PR reviews; repositories aren't chosen per board (an
  installation's repos all count); no retry when GitHub's API fails during tracking (the next push or
  deployment catches up).
- Verified: `cargo test -p pingo-server` 106 (adds 11 in `github_tests.rs`: GitHub's documented signature vector,
  key matching, connecting only as the person who started it, forged state, links scoped to connected spaces,
  moves and board settings, environments from pushes and deployments with a rollback, a merge and its push in
  either order, a stale move ignored, fork PRs, a renamed environment, a 2 MB delivery, disconnecting; against signed fixture payloads and a local fake GitHub
  API with RS256 checked on a PKCS#1 key), clippy clean; `bun run check` clean, `bun run test` 113; mock e2e
  35/35 (adds the GitHub journey); real e2e chat, docs, inbox, work and a new GitHub spec 11/11 (Connect GitHub
  through a fake GitHub sign-in in the browser, then signed webhooks link the task and move it to Done). Not
  tried against github.com.

### Thin v1 = W1 + W2 + W3. Non-goals for v1

- Sprints, story points, burndown and velocity charts.
- Gantt charts and dependency graphs.
- Arbitrary Notion-style databases (a task is a row, not "a page with any properties"; see decision 2).
- Offline editing beyond what Yjs gives during a short disconnect.
- Boards across several spaces.
- Guest editing.
- Doc E2EE.

---

## 9. Compatibility and contracts

- **Data migrations.**
  - New tables need none.
  - `Room` gains optional `subjectTask`, `subjectPage` and `subjectSpace` fields and the `Discussion` variant of `RoomKind`.
  - `MessageView` gains an optional `links`.
  - The only data migration is `0001_work_perms` on `roles`. Test it against a v0.1.7 data copy with
    `cargo run -- check --dir`.
- **Older desktop apps** (they ship their own UI):
  - `rooms.list` never returns discussion rooms.
  - `inbox.list` and `inbox.count` keep their shape and their message-only content.
  - `MessageView.links` is optional and ignored by old UIs, which still render the markdown link.
  - The one leak: a mention inside a discussion room shows up in an old app's inbox with `room.kind ==
    "discussion"`. Today's `Inbox.svelte` only special-cases `'dm'` and otherwise shows the room name, so it
    renders without crashing, but clicking it would navigate to a room the old app can't open. Filter
    discussion mentions out of `inbox.list` and serve them only through `inbox.feed`.
  - With that, no `MIN_PROTOCOL` bump is needed. `PROTOCOL` goes up when `/live` ships, so new desktop apps can
    tell whether a server has tasks and docs, and hide the tabs against older servers.
    Done in W2: `PROTOCOL` is 2, and the web UI's `hasWork()` (`apps/web/src/lib/server.svelte.ts`) gates every
    work entry point on it in the desktop app.
- **Contracts updated per phase, on every side that uses them:**
  - `docs/API.md`: tables, shapes, functions, error codes (`invalid_title`, `too_large`, `stale_rank`).
  - `pingo-proto`: `live.rs` frame types (W2) and `DataMsg::Follow` (W4).
  - The mock backend.
- **Ownership** (AGENTS.md areas):

  | Area | Owner |
  |---|---|
  | `pingo-server` tables, functions, migration | backend |
  | New `crates/pingo-live` crate and the `/live` mount | new **live** owner |
  | `apps/web` UI | web |
  | Root `Cargo.toml` (`yrs`), `pingo-proto`, `docs/API.md` | shared, minimal edits, mentioned in reports |

---

## 10. Risks

| Risk | Likelihood / impact | Mitigation |
|---|---|---|
| CRDT persistence bugs: lost edits, doc bloat from tombstones | Medium / High | W0 spike with a kill test; compaction tests in `pingo-live`; periodic version snapshots in file storage as a safety net; block-rows fallback |
| `/live` adds a second long-lived socket per client | Low / Medium | One socket multiplexes every open doc and board topic; it connects lazily, only when a page or board is open |
| A big board makes column reruns expensive | Medium / Medium | One subscription per column, `take(200)`, Done columns capped at 50, aggregate counts, no description reads; measured in the W0 board spike |
| Restricted-task filtering leaks or costs too much | Medium / Medium | Separate restricted index range so public reads don't filter; `TestApp` tests for counts, chips, search and notices as a non-participant |
| Chip hydration widens the read set of `messages.list` | Low / Medium | Only messages that contain internal links read targets, at most 10 links per message; task writes are rare compared with messages |
| The editor bloats the bundle, or WebKitGTK quirks break ProseMirror | Medium / Medium | Lazy chunk with a budget check in CI; the W0 spike runs in the Tauri webview |
| Feature creep toward full Jira or Notion | High / Medium | Non-goals list in §8; every W4 item needs a user asking for it |
| The single writer is contended by imports | Low / Medium | Imports run as batched workflows; per-doc flushes are at most one every 10 s |

---

## 11. Decisions (confirmed by the user on 2026-12-15)

All five defaults below are confirmed. §11.1 was revised first, after the W0 prototype: many boards per space.
The prototype replaced the sidebar's single "Work" entry (§11.5) with Boards and Docs sections; the space-level
area keeps the name Work in routes and docs.

1. **Scope: space-level objects with an optional home room** (Board and Docs tabs on rooms), rather than
   boards that belong to one room or a separate "Projects" layer.
   *Recommended*, because it keeps work findable across a space while giving every room a natural place for it.
   **Revised by the user after the W0 prototype:** a space has **many named boards**, each with its own
   columns and an optional home room; a room's Board tab switches between the boards homed there (§4.1).
2. **A task is a row with an optional description page**, rather than "everything is a page with properties"
   (Notion databases).
   *Recommended*, because it keeps board queries narrow and the model simple, and embeds give most of the
   Notion feel. Revisit in W4 if custom fields aren't enough.
3. **Co-editing depth: a real CRDT (Yjs + `yrs`) with live cursors**, gated by the W0 spike, with block-level
   last-writer-wins as the fallback.
   *Recommended*: Notion-like editing without CRDT feels broken when two people type in the same paragraph.
4. **Comments are Pingo threads in hidden discussion rooms**, rather than a separate comments table.
   *Recommended*, because it brings mentions, reactions, files, unread state and calls for free.
5. **Naming in the UI:** "Board" and "Docs" tabs, with "Work" for the space-level area and "My work" for the
   personal view. Cheap to change, but worth settling before the prototype.
