# Backend API contract (pingo-server → generated `api`)

This is the contract between `crates/pingo-server` (RxFerrix functions) and `apps/web` (UI). The generated
TypeScript `api` object mirrors it as `api.<module>.<function>`. Rust names are snake_case; JSON/TS fields are
camelCase (RxFerrix does that automatically). Ids are strings in TS (`Id<"rooms">` etc.).

If the backend needs to deviate, update this file in the same change.

Every function requires a signed-in user unless noted, and that user must be admitted by the registration policy
(`access.rs`, see below): RxFerrix's public-function guard enforces admission centrally, otherwise failing with
`invite_required`, `email_not_allowed` or `email_not_verified`. Authorization goes through one helper,
`require_perm(ctx, space, Perm::X)`. Errors use `user_error(code, message)` with the codes listed below.

## Tables (see PLAN.md §4.1)

`spaces`, `space_members`, `roles`, `rooms`, `messages`, `reactions`, `read_states`, `typing`, `presence`,
`voice_states`, `mentions`, `invites`, `profiles`, and for work: `boards`, `task_statuses`
(board columns), `task_settings`, `task_counters`, `tasks`, `task_assignees`, `task_deps`, `task_events`, `task_views`, `refs`,
and for docs: `pages` (the tree only), `page_snapshots`, `page_updates`, `page_text` (content, never read by a
subscription except search), and `notices` (inbox items that aren't messages). GitHub: `github_installs`, `github_pending`, `github_settings`, `task_prs`, `github_heads`, `board_github`.

- `RoomKind` = `"chat" | "lounge" | "stage" | "dm" | "discussion"`. A discussion room holds a task's comments: it has
  `space: null`, `subjectTask` and `subjectSpace`, never shows in `rooms.list`, and anyone who can read the task
  can use it with their space permissions (send, react, join its call).
- `AudioProfile` = `"voice" | "studio"`
- `PresenceStatus` = `"online" | "idle" | "dnd" | "offline"`
- `StatusCategory` = `"todo" | "doing" | "done" | "canceled"` (done and canceled are *closed*)
- `Priority` = `"none" | "low" | "medium" | "high" | "urgent"`
- Permissions are a `u64` bitflag on roles: `VIEW, SEND, MANAGE_MESSAGES, MANAGE_ROOMS, MANAGE_SPACE, INVITE, SPEAK,
  VIDEO, SHARE_SCREEN, MODERATE_VOICE, EDIT_WORK (1<<10), MANAGE_WORK (1<<11)`. Space owners have every permission.
  A default `@everyone` role is created with each space: `VIEW|SEND|INVITE|SPEAK|VIDEO|SHARE_SCREEN|EDIT_WORK`.
  Migration `0001_work_perms` grants `EDIT_WORK` to existing `@everyone` roles that have `SEND`; the server runs
  pending migrations in the background at startup (`RXFERRIX_MIGRATE`, on unless set).
- **Work access is per board.** A board homed in a private room is readable only by people who can open that
  room, and its tasks follow; other boards are readable with `VIEW`. `EDIT_WORK` creates boards and creates or
  edits tasks. A board's creator or `MANAGE_WORK` renames it, re-homes it, changes its columns or removes it.
- **Pages follow their home room the same way.** A subpage copies its parent's room when created or moved, so a
  page is never more visible than its parent (moving a page back to the top level keeps its room). `EDIT_WORK`
  creates pages and edits titles and content; the creator or `MANAGE_WORK` re-homes or removes them. Removing
  archives the page and its subpages.
- `COVERS` (page covers) = `"sunset" | "sky" | "mint" | "rose" | "ocean"`: presets, never URLs.

## Shapes returned to the client

```ts
Profile        { user, name, color, avatarUrl?: string, status: PresenceStatus, statusText: string }
SpaceSummary   { _id, name, slug, accent, iconUrl?: string, unread: boolean, mentions: number }
SpaceInfo      { ...Space, myPerms: number, memberCount: number, roles: Role[] }
RoomSummary    { _id, name, topic, kind, private, position, unread: number /* capped 100 */, mentions: number,
                 voice: VoiceParticipant[] /* who's in the room's call right now */ }
VoiceParticipant { user, name, color, muted, deafened, sharingScreen, video }
MessageView    { _id, _creationTime, room, author: { user, name, color, avatarUrl? }, body, threadRoot?,
                 replyCount, lastReplyAt?, attachments: { id, url, name, contentType, size, width?, height? }[],
                 reactions: { emoji, count, mine: boolean }[], editedAt?, deleted,
                 links?: TaskLink[] /* tasks it links to (/s/<space id or slug>/t/<KEY>) or was turned into */,
                 pages?: PageLink[] /* pages it links to (/s/<space>/p/<id>) */ }
TaskLink       { task, created: boolean, private: boolean /* unreadable: no key/title */, key?, title?,
                 statusName?, category?, assignees: Id<"_users">[] }
PageLink       { page, private: boolean /* unreadable: no title/icon */, title?, icon? }
InboxItem      { _id, kind: "mention" | "reply" | "dm", message: MessageView, room: { _id, name, kind },
                 space?: { _id, name }, task?: { _id, key, title } /* comments on a task */, done: boolean }
NoticeView     { _id, kind: "assigned" | "dueSoon" | "mentionedInPage" | "unblocked", actor?: { user, name, color, avatarUrl? },
                 space: { _id, name }, task?: { _id, key, title }, due?, page?: { _id, title, icon?, task? },
                 at /* when it last happened */, done: boolean }
TypingUser     { user, name }
Member         { user, name, color, avatarUrl?, status, roles: Id[] }
BoardSummary   { _id, space, name, icon, room?, rank }
BoardInfo      { ...BoardSummary, intake?: Id<"task_statuses">, columns: ColumnInfo[], canManage, canEdit }
ColumnInfo     { _id, name, category: StatusCategory, rank }
PageSummary    { _id, space, parent?, rank, title, icon?, cover?, room?, task? /* set on a task's description page:
                 open the task instead */ }
PageInfo       { ...PageSummary, createdBy, canEdit, canManage }
PageHit        { page: PageSummary, snippet /* start of the body text */ }
LiveTicket     { token /* 60 s, for /live/<page>?token= */, canWrite }
TaskCard       { _id, key /* "FW-12" */, number, board, status, rank, title, priority, due?, labels: string[],
                 assignees: Id<"_users">[], doneAt?, comments: number /* discussion messages; set by
                 tasks.column and tasks.get, 0 elsewhere */, github?: TaskGithub,
                 blockers?: number /* open tasks it waits for */, progress?: { done, total } /* its subtasks */,
                 parent?: Id<"tasks"> /* it's a subtask of */ }
TaskGithub     { prs: number, state: PrState /* any open, else draft, else merged, else closed */,
                 env? /* furthest environment a merged PR reached: by the space's order */ }
PrState        "open" | "draft" | "merged" | "closed"
PrView         { repo /* "owner/name" */, number, title, url, state: PrState, head, base, author, envs: string[] }
EnvRule        { name, branch? /* pushes to it count as deploying to `name` */ }
GithubStatus   { configured /* the operator set up the GitHub App */, installUrl?, installs: InstallChoice[],
                 choices: InstallChoice[] /* after Connect GitHub: the caller's installations not connected yet */,
                 returned: boolean, envs: EnvRule[], canManage }
InstallChoice  { installation: number, account }
BoardGithubView { auto, review?: Id<"task_statuses">, done?: Id<"task_statuses">, connected, canManage }
ColumnCards    { status, cards: TaskCard[] /* up to `limit`, rank order */, count /* all open cards in the column */ }
TaskDetail     { ...TaskCard, space, boardName, boardIcon, boardRoom?, statusName, category, createdBy, createdAt,
                 sourceMessage?, archived, canEdit, discussion?: Id<"rooms">, page?: Id<"pages"> /* description */,
                 events: { actor? /* absent: GitHub did it */, kind, detail, at }[] /* newest 20; GitHub adds kinds
                 "pr", "prMerged" (detail "owner/repo#n"), "env", "envGone" (detail: the environment);
                 "blockedBy", "unblockedBy" carry the other task's id, never its key */,
                 blockedBy?: TaskLink[], blocks?: TaskLink[], subtasks?: TaskLink[], parentTask?: TaskLink
                 /* archived tasks left out, unreadable ones private; the three lists are absent on servers from
                 before them, and clients hide those sections then */ }
TaskReference  { message: MessageView, room: { _id, name, kind }, created: boolean }
ViewInfo       { _id, board, name, shared: boolean, layout: "board" | "list", group: "status" | "assignee" | "priority",
                 mine: boolean /* assigned to the viewer */, assignee?, priorities: Priority[] /* any of; [] = any */,
                 label?, canEdit }  /* the client applies the filter to the column feeds it already has */
TaskHit        { ...TaskCard, space, boardName, boardIcon, statusName, category }
```

## Functions

| Module | Function | Kind | Args | Returns |
|---|---|---|---|---|
| access | `status` | query | – | `{ registration: "open" \| "invite", restrictedEmails, setup, admission?, email? }` (no auth required; `admission` = `"admitted" \| "verifyEmail" \| "emailNotAllowed" \| "inviteRequired"` when signed in; `setup` = no space exists yet, so the first account may sign up) |
| profiles | `me` | query | – | `Profile \| null` (null when signed out, no auth required) |
| profiles | `update` | mutation | `name?, color?, avatar?: Id<"_storage">` | – |
| spaces | `list` | query | – | `SpaceSummary[]` |
| spaces | `get` | query | `space` | `SpaceInfo` |
| spaces | `create` | mutation | `name, accent?` | `Id<"spaces">` (creates `#general` chat room + `Lounge` lounge room) |
| spaces | `update` | mutation | `space, name?, accent?, icon?` | – (MANAGE_SPACE) |
| spaces | `members` | query | `space` | `Member[]` |
| spaces | `leave` | mutation | `space` | – |
| invites | `create` | mutation | `space, maxUses?, expiresInHours?` | `string` code (INVITE) |
| invites | `preview` | query | `code` | `{ spaceName, accent, memberCount } \| null` (no auth required) |
| invites | `accept` | mutation | `code` | `Id<"spaces">` (allowed before admission: the way into an invite-only server; the email rule still applies) |
| rooms | `list` | query | `space` | `RoomSummary[]` ordered by position |
| calendar | `list` | query | `room, from, until` | Calls overlapping [from, until) in start order, up to 43 days. Times are Unix ms. Each has `_id, title, organizer` (display name), `start, minutes, canEdit`. Requires VIEW. |
| calendar | `save` | mutation | `room, call?, title, start, minutes` | Call ID. Chat and stage rooms advertise `calendar` in rooms.get. SEND to schedule, organizer with SEND or MANAGE_ROOMS to edit upcoming calls. Future start, 1–120 character title, 5–480 minutes. Overlap returns `conflict`. |
| calendar | `cancel` | mutation | `call` | null. Same permissions as editing. Joining uses voice.join for the room. |
| rooms | `get` | query | `room` | `Room & { myPerms, calendar }` |
| rooms | `create` | mutation | `space, name, topic?, kind, private` | `Id<"rooms">` (MANAGE_ROOMS) |
| rooms | `update` | mutation | `room, name?, topic?, audioProfile?, position?` | – (MANAGE_ROOMS) |
| rooms | `remove` | mutation | `room` | – (MANAGE_ROOMS) |
| rooms | `markRead` | mutation | `room` | – (skips no-op writes) |
| dms | `open` | mutation | `user` | `Id<"rooms">` (kind `dm`, no space; reuses existing) |
| dms | `list` | query | – | `{ room, other: Member, unread, lastMessageAt }[]` |
| messages | `list` | query, paginated | `room, paginationOpts` | `PaginationResult<MessageView>` newest first, top-level only |
| messages | `thread` | query | `root` | `{ root: MessageView, replies: MessageView[] }` |
| messages | `send` | mutation | `room, body, threadRoot?, attachments?: Id<"_storage">[]` | `Id<"messages">` (parses `@name` mentions → `mentions` rows; task links → `refs` (also on edit); clears typing and the sender's pending inbox items for the answered conversation; other threads stay pending) |
| messages | `edit` | mutation | `message, body` | – (author only) |
| messages | `remove` | mutation | `message` | – (author or MANAGE_MESSAGES; soft delete) |
| messages | `search` | query | `space, text` | `MessageView[]` (max 50, FTS, only readable rooms) |
| files | `generateUploadUrl` | mutation | – | upload URL (RxFerrix storage) |
| reactions | `toggle` | mutation | `message, emoji` | – |
| typing | `start` | mutation | `room` | – (row expires after 4 s via scheduler) |
| typing | `list` | query | `room` | `TypingUser[]` (excludes caller) |
| presence | `heartbeat` | mutation | – | – (client calls every 60 s; offline after 150 s via scheduler) |
| presence | `setStatus` | mutation | `status, text?` | – |
| inbox | `list` | query | `includeDone?, includeWork?` | `InboxItem[]` (max 100, newest first; task comments only with `includeWork`, which older apps don't send) |
| inbox | `count` | query | – | `number` (not done) |
| inbox | `markDone` | mutation | `item` | – |
| inbox | `markRead` | mutation | `messages: Id<"messages">[]` | – (max 100; completes only the caller's inbox items for these readable messages; skips no-op writes; clients acknowledge visible messages in chat/thread views, not inbox previews or hidden tabs) |
| inbox | `markAllDone` | mutation | – | – |
| inbox | `feedCount` | query | `includeUnblocked?` | `number` (pending mentions plus pending notices, with `unblocked` ones only if asked for, as in `notices.list`: the badge for clients that show notices; `count` stays mentions-only) |
| notices | `list` | query | `includeDone?, includeUnblocked?` | `NoticeView[]` (≤ 100, newest first; items whose task or page the caller can't read, or whose task is archived, are left out. `assigned`: someone else assigned you, withdrawn if undone before you saw it. `dueSoon`: 24 h before `due`, at once if it's less than a day away, to whoever is assigned then; never for a closed, archived or past-due task. `unblocked`: someone else, or GitHub, closed or archived the last open task yours waited for; withdrawn if, before you saw it, it's blocked again, closed or archived, or no longer yours; only with `includeUnblocked`, which older apps don't send. One pending item per kind and subject; a repeat moves it to the top) |
| notices | `done` | mutation | `notice, done?` | `null` (the caller's own; `done: false` undoes) |
| notices | `doneAll` | mutation | – | `null` (up to 500 pending) |
| voice | `join` | mutation | `room` | `{ token, url: "/rtc", iceServers: { urls: string[], username: string, credential: string }[], iceExpiresAt: number \| null }` – signs a `pingo_proto::MediaClaims` token (60 s) with env `PINGO_MEDIA_SECRET`; capabilities from perms. Optional coturn REST credentials last one hour; `iceExpiresAt` is Unix milliseconds. TURN disabled: `[]` and `null`. |
| voice | `participants` | query | `room` | `VoiceParticipant[]` |
| boards | `list` | query | `space` | `BoardSummary[]` (readable boards, sidebar order; filter by `room` for a room's Board tab) |
| boards | `get` | query | `board` | `BoardInfo` (columns in order) |
| boards | `create` | mutation | `space, name, icon?, room?` | `Id<"boards">` (EDIT_WORK; columns To do · In progress · Done, intake To do; a home room must be readable and in the space; rate-limited) |
| boards | `update` | mutation | `board, name?, icon?, intake?` | – (creator or MANAGE_WORK; skips no-op writes) |
| boards | `setRoom` | mutation | `board, room?` | – (creator or MANAGE_WORK; `null` = no home room) |
| boards | `reorder` | mutation | `board, before?, after?` | new rank (EDIT_WORK) |
| boards | `remove` | mutation | `board` | – (creator or MANAGE_WORK; archives) |
| boards | `addColumn` | mutation | `board, name, category?` | `Id<"task_statuses">` (creator or MANAGE_WORK; default `doing`; placed before the first closed column; ≤ 20) |
| boards | `updateColumn` | mutation | `status, name?, category?, before?, after?` | – (creator or MANAGE_WORK; can't switch between open and closed) |
| boards | `removeColumn` | mutation | `status` | – (creator or MANAGE_WORK; `not_empty` unless empty, keeps ≥ 1 column; archived tasks move to the intake) |
| tasks | `column` | query | `board, status, limit?` | `ColumnCards` (subscribe once per column; `limit` cards, 200 by default and at most 1000. Older servers ignore `limit`) |
| tasks | `get` | query | `task` | `TaskDetail` |
| tasks | `chips` | query | `tasks: Id<"tasks">[]` | `TaskLink[]` (one subscription for every task chip on a page; unreadable tasks come back `private`; missing ids are left out; ≤ 200) |
| tasks | `find` | query | `space, number` | `Id<"tasks"> \| null` (resolves `FW-12` links; null if unreadable) |
| tasks | `mine` | query | – | `TaskHit[]` (open tasks assigned to me, all spaces, ≤ 200) |
| tasks | `search` | query | `space, text` | `TaskHit[]` (exact key or number first, then title FTS; ≤ 20) |
| tasks | `create` | mutation | `board, title, status?, assignees?, priority?, due?, labels?, parent?, sourceMessage?` | `{ id, key }` (EDIT_WORK; lands in `status` or the intake; open columns append, closed ones prepend; rate-limited; ≤ 100 subtasks per `parent`, which restoring an archived one respects too) |
| tasks | `update` | mutation | `task, title?, priority?, due?, clearDue?, labels?` | – (EDIT_WORK; skips no-op writes) |
| tasks | `moveTask` | mutation | `task, status, before?, after?` | new rank (EDIT_WORK; `before`/`after` = neighbours' ranks in the mover's view; `stale_rank` if out of order; neither = the column's edge: the top of a closed column, the bottom of an open one) |
| tasks | `moveToBoard` | mutation | `task, board` | – (same space; keeps the key; same-named column, else the intake for to-do work, else the same category) |
| tasks | `moveMany` | mutation | `tasks: Id<"tasks">[], status?, priority?, assignee?, archived?` | `null` (multi-select; EDIT_WORK on each; ≤ 100 tasks, all on one board, else `too_large` / `not_found`; a column move puts them at its edge in board order and skips tasks already there; `assignee` adds that person) |
| tasks | `assign` | mutation | `task, user, on` | – (assignees must be space members; ≤ 10) |
| tasks | `depend` | mutation | `task, blocker, on` | – (`task` waits for `blocker`, or no longer does. EDIT_WORK on `task`; adding also needs VIEW on `blocker`. Same space; `loop` if they'd wait for each other through any chain; ≤ 30 each way, where links to archived tasks give way to new ones. The block is shown on cards, not enforced: moves always work) |
| tasks | `archive` / `restore` | mutation | `task` | – (soft delete, for undo) |
| tasks | `description` | mutation | `task` | `Id<"pages">` (the task's description page, created on first call; EDIT_WORK, `archived` for an archived task. It's edited over `/live` like any page, never shows in `pages.tree`, carries the task's title (renames follow), and is readable exactly as the task is, wherever its board moves. Tree operations on it (`update`, `moveTo`, `setRoom`, `remove`, `restore`, `create` under it, `imports.content`) are `task_description`) |
| tasks | `discussion` | mutation | `task` | `Id<"rooms">` (the task's comment room, created on first call; needs SEND. Comments notify the task's creator and assignees as `reply` items) |
| tasks | `workingOn` | query | `space, user` | `TaskHit[]` (that member's assigned tasks in a "doing" column of the space that the caller may read; ≤ 10; for the member card) |
| tasks | `references` | query | `task` | `TaskReference[]` ("Referenced in": readable messages linking the task, newest first, ≤ 20) |
| views | `list` | query | `board` | `ViewInfo[]` (tab order: shared views, then the caller's own) |
| views | `save` | mutation | `board, view?, name, shared, layout, group, mine, assignee?, priorities, label?` | `Id<"task_views">` (creates, or replaces `view`; personal: EDIT_WORK; shared, or changing a shared one: the board's creator or MANAGE_WORK; ≤ 50 shared per board, ≤ 50 personal per board and person) |
| views | `remove` | mutation | `view` | `null` (same rule as `save`) |
| pages | `tree` | query | `space` | `PageSummary[]` (readable, unarchived, ordered by parent then rank; ≤ 1000; the client nests them) |
| pages | `get` | query | `page` | `PageInfo` |
| pages | `create` | mutation | `space, parent?, room?, title, icon?` | `Id<"pages">` (EDIT_WORK; appended to its siblings; a subpage takes its parent's room and `room` is ignored; ≤ 32 levels; rate-limited) |
| pages | `update` | mutation | `page, title?, icon?, cover?` | `null` (EDIT_WORK; `""` clears icon or cover; skips no-op writes) |
| pages | `moveTo` | mutation | `page, parent?, before?, after?` | new rank (EDIT_WORK; `parent` empty = top level; under a new parent the subtree takes its room, and when that changes the room only the creator or MANAGE_WORK may move it; `invalid_move` into itself or a subpage; `stale_rank`) |
| pages | `setRoom` | mutation | `page, room?` | `null` (top-level pages only, else `invalid_move`; creator or MANAGE_WORK; the subtree follows) |
| pages | `meetingNotes` | mutation | `room, date /* the caller's local YYYY-MM-DD */, title` | `{ page, created }` (the room's notes for that day: the existing page if the caller can open it, else a new page homed in the room with icon 📝, and a "Started meeting notes" link posted in the room when the caller may send; only the caller that gets `created` fills in the template. `invalid_date`; DMs and discussions are `not_found`) |
| pages | `remove` / `restore` | mutation | `page` | `null` (creator or MANAGE_WORK; with the subtree; a restored page whose parent is archived returns at the top level) |
| docs | `connect` | mutation | `page` | `LiveTicket` (VIEW; `canWrite` with EDIT_WORK. Ask again before every reconnect) |
| docs | `comments` | query | `page` | `CommentView[]` (VIEW, chronological, up to 500 including replies). Fields are `id, author, at, parent, anchor, body, resolved`. A root anchor is empty for a page comment or JSON with a quote and two Yjs relative positions. |
| docs | `comment` | mutation | `page, parent?, anchor, body, mentions` | `Id<"page_comments">` (EDIT_WORK, replies to an open root on that page only, 4000 body bytes, 4096 anchor bytes, ≤12 user IDs). Only mentioned users who can read the page receive notices. |
| docs | `resolve` | mutation | `thread, resolved` | `null` (EDIT_WORK on the root's page, also reopens) |
| docs | `versions` | query | `page` | `{id, author, at, title}[]` (VIEW, last 30 editor checkpoints, newest first) |
| docs | `version` | query | `version` | `string` (VIEW on the current source page, revision body only) |
| docs | `checkpoint` | mutation | `page, title, data` | `null` (EDIT_WORK, skips consecutive duplicates). The editor supplies the UTF-8 byte length, colon, then base64 of raw DEFLATE TipTap JSON, at most 512 KiB encoded. Restore is a live edit after saving the current state. Discussion stays separate. |
| docs | `search` | query | `space, text` | `PageHit[]` (title and text, every word, the last as a prefix; readable pages only; ≤ 20) |
| docs | `backlinks` | query | `page` | `PageSummary[]` (readable pages whose content links to this one) |
| docs | `taskPages` | query | `task` | `PageSummary[]` (the task's "Referenced in" pages: readable pages with a chip for it; needs VIEW on the task) |
| imports | `pages` | mutation | `space, items: NewPage[] /* { title, icon?, parent?, within? } */` | `Id<"pages">[]` in item order (for importers: EDIT_WORK; ≤ 100 per call (`too_many`), the space stays ≤ 1000 pages (`too_many_pages`); each item nests under an existing `parent` page or, by `within`, an earlier item of the batch (`invalid_parent`), appended after its last sibling and taking its parent's room; titles are cut to 120 characters and an icon that isn't one emoji is dropped; ≤ 32 levels; rate-limited separately from `create`) |
| imports | `content` | action | `page, update? /* Bytes: one Yjs update of the whole document, field "default" */, file? /* an upload of the same bytes, for documents too big to send inline */` | `null` (EDIT_WORK on the page, which must have no content yet (`not_empty`); the server reads search text and refs from the bytes and refuses what it can't decode (`invalid_update`); ≤ 16 MiB (`too_large`); an upload must be the caller's (`forbidden`). The web app converts Outline exports with the page editor's schema and calls this once per page) |
| imports | `uploadUrls` | mutation | `space, count` | `string[]` (`count` one-use upload URLs, each good for an hour, for an import's images and attachments: EDIT_WORK; 1–50 per call (`too_many`); rate-limited to 20 calls a minute, separately from `files.generateUploadUrl`) |
| github | `status` | query | `space` | `GithubStatus` (VIEW) |
| github | `authorize` | mutation | `space` | the GitHub sign-in URL to open (MANAGE_SPACE; `not_configured`; replaces the caller's earlier attempt, 15 minutes) |
| github | `connect` | action | `code, state` | `Id<"spaces">` (finishes Connect GitHub: the web app reads `#githubCode=…&githubState=…` from the URL GitHub's sign-in returns to via `/github/callback`; only the person who called `authorize` (`forbidden`); stores the installations their GitHub account can reach as `choices`; `expired`, `github`) |
| github | `link` / `unlink` | mutation | `space, installation` | `null` (MANAGE_SPACE; `link` takes only one of the caller's `choices` (`forbidden`); `unlink` also removes the PR links it made) |
| github | `setEnvs` | mutation | `space, envs: EnvRule[]` | `null` (MANAGE_SPACE; ≤ 10 (`too_many`), names ≤ 40 characters and unique ignoring case (`duplicate`); `refs/heads/` is dropped from branches) |
| github | `taskPrs` | query | `task` | `PrView[]` (VIEW on the task) |
| github | `boardSettings` | query | `board` | `BoardGithubView` (without a saved setting: on, review = the first column named like "review", done = the first Done column) |
| github | `setBoard` | mutation | `board, auto, review?, done?` | `null` (the board's creator or MANAGE_WORK; columns of this board only; no column = don't move) |
| search | `all` | query | `space, text` | `{ messages: MessageView[], tasks: TaskHit[], pages: PageHit[], calls: { id, room, title, start }[] }` (up to 30 title matches from readable room calendars plus `messages.search`, `tasks.search` and `docs.search` in one call, each with its own limits and access filtering; for the palette) |
| voice | `setState` | internal mutation | `room, user, muted, deafened, sharingScreen, video` | – (called by the SFU only; upserts `voice_states`) |
| voice | `left` | internal mutation | `room, user` | – (called by the SFU only) |

Error codes: `not_found`, `forbidden`, `invalid_name`, `name_taken`, `invalid_invite`, `rate_limited`, `too_long`,
`invite_required`, `email_not_allowed`, `email_not_verified`, `misconfigured` (an invalid registration setting),
`invalid_title`, `too_large`, `stale_rank` (a move computed from an outdated view; refetch and retry), `not_empty`,
`invalid_move`, `too_deep`, `too_many`, `invalid_cover`, `invalid_date`, `too_many_pages`, `invalid_parent`,
`invalid_update`, `not_configured`, `expired`, `duplicate`, `github`.

GitHub routes (not functions): `GET /github/callback` (GitHub's sign-in redirect; sends the browser to the app with
`#githubCode=&githubState=`) and `POST /github/webhook` (deliveries, checked against `X-Hub-Signature-256`:
`pull_request` links tasks named `PREFIX-n` in the head branch, title or body and moves them, `push` and
`deployment_status` with state `success` update environments, `installation` `deleted` disconnects).

## Live documents: `/live/<page>?token=<LiveTicket.token>`

A WebSocket speaking the y-websocket protocol (Yjs sync and awareness), so the stock `y-websocket` provider works.
The editor binds the Yjs XML fragment `default` (TipTap's Collaboration default). Chips are inline nodes whose
`id` attribute the server indexes into `refs`: `taskRef` (task id), `pageRef` (page id), `boardEmbed` (board id),
`mention` (user id; a space member). A mention that appears in a flush sends that person a `mentionedInPage`
notice if they can open the page, named after the flush's first author.
Their `label` goes into the page's search text, so it holds only what every reader of the page may see: a task's
key, never its title, and nothing for a page link.

Images and files are block nodes holding a stored file's id, never a URL: `image` (`file`, `name`, `alt`, `size`)
and `file` (`file`, `name`, `size`, `type`). Clients upload with `files.generateUploadUrl` (or `imports.uploadUrls`)
and show `/api/storage/<file>` on the server they talk to. The server puts an image's `alt` (else its `name`) and a
file's `name` into the page's search text, and indexes no refs: as with chat attachments, the storage URL is a
capability, so anyone with a file's link can open it, and a file outlives the page it was in.

- Edits live in the server's memory and are written at most once per page every 10 s, plus once when the last
  editor leaves and on shutdown. Clients keep their own copy and resync on reconnect, so a crash loses nothing
  that an open client still has.
- Read-only tickets receive edits; the server drops theirs.
- Access is rechecked on every write and every minute. Close codes: `1012` the server is restarting (reconnect);
  `4403` access changed (get a new ticket from `docs.connect`, which says what's allowed now, or stop if it
  fails); `4404` the page was removed (stop).
- The ticket's signature uses the media key, with `"typ": "live"` in its claims so neither kind passes as the
  other.

## Version and compatibility

`GET /.well-known/pingo` (plain HTTP route, no auth, outside `/api`) returns `pingo_proto::VersionInfo`:

```ts
VersionInfo { version: string /* release, display only */, protocol: number, minProtocol: number }
```

The desktop app ships its own UI and media engine and updates separately from servers, so it reads this before
using a server. App and server work together when each one's `protocol` is at least the other's `minProtocol`
(`pingo_proto::version::compatibility`). Servers from before this route answer it with the web app's HTML;
clients treat that as protocol 1. Bump `PROTOCOL` in `crates/pingo-proto/src/version.rs` when a change to this
contract or to signaling can't be handled by the other side, and raise `MIN_PROTOCOL` when dropping support for
an older peer.

Protocol 2 adds boards, tasks, views, pages, docs and `/live`, and changes nothing that protocol 1 has, so
`MIN_PROTOCOL` stays 1. A desktop app hides those features (sidebar sections, room tabs, "Create task",
`/task`, `#`, meeting notes) against a protocol-1 server, and until it knows the server's protocol.

## Registration policy

Read from RxFerrix Environment (dashboard or `pingo-server env set`), falling back to the process environment:

- `PINGO_REGISTRATION` = `open` (default) or `invite`. With `invite`, a user is admitted once they belong to a
  space; until the first space exists, any account is admitted so it can create one.
- `PINGO_ALLOWED_EMAILS`: addresses and domains (`ada@example.com, @example.com`). When set, the account's email
  must match and be verified, invites included.

RxFerrix's `before_sign_up` hook rejects disallowed accounts before they are created (password, magic link/code,
and OAuth). After setup, invite-only sign-ups must pass an allowed `redirectTo` URL with the path `/invite/<code>`;
the invite must exist, be unexpired, have uses remaining, and refer to an existing space. Checking sign-up does
not consume the invite: `invites.accept` still checks and consumes it transactionally after sign-in. Password
sign-ups with an allowed but unverified address must verify it before using protected functions. Existing accounts
are checked by the guard on every public client call and subscribed-query rerun. `access.status`, `profiles.me`,
`invites.preview` and dev-only utilities remain exempt; `invites.accept` checks the email rule only. Internal/server
calls are trusted and bypass the guard. The dynamic policy remains app code because RxFerrix's builder allowlists
are fixed at startup.

Limits: message body ≤ 4000 chars, room/space name 1–32 chars, ≤ 10 attachments, 20 reactions per message.
