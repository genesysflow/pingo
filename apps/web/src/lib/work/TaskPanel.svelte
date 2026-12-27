<script lang="ts">
  // Task peek: inline fields, the description (a page of its own, co-edited like any page), "Referenced in",
  // activity, and comments in the task's discussion room, so the composer, mentions,
  // reactions and calls come for free.
  import { api, errorMessage, useMutation, usePaginatedQuery, useQuery, type Priority } from '../data';
  import Avatar from '../components/Avatar.svelte';
  import Composer from '../components/Composer.svelte';
  import Icon from '../components/Icon.svelte';
  import Message from '../components/Message.svelte';
  import { createReadObserver } from '../logic/read-messages';
  import { onDestroy } from 'svelte';
  import TaskLinks from './TaskLinks.svelte';
  import { copyWorkLink, taskNumber, workNav, workUi } from './ui.svelte';
  import { serverOrigin } from '../desktop/bridge';

  /** `peek` is a task id, or a key (`FW-12`) from a link, resolved in this space. */
  let { space, peek }: { space: string; peek: string } = $props();
  const number = $derived(taskNumber(peek));
  const found = useQuery(api.tasks.find, () => (Number.isNaN(number) ? 'skip' : { space, number }));
  const id = $derived(Number.isNaN(number) ? peek : (found.data ?? ''));
  const query = useQuery(api.tasks.get, () => (id ? { task: id } : 'skip'));
  const task = $derived(query.data);
  const refs = useQuery(api.tasks.references, () => (id ? { task: id } : 'skip'));
  const pages = useQuery(api.docs.taskPages, () => (id ? { task: id } : 'skip'));
  const info = useQuery(api.boards.get, () => (task ? { board: task.board } : 'skip'));
  const boards = useQuery(api.boards.list, () => (task ? { space: task.space } : 'skip'));
  const members = useQuery(api.spaces.members, () => (task ? { space: task.space } : 'skip'));
  const prs = useQuery(api.github.taskPrs, () => (id ? { task: id } : 'skip'));
  const github = useQuery(api.github.status, () => (task ? { space: task.space } : 'skip'));
  const prLabel = { open: 'Open', draft: 'Draft', merged: 'Merged', closed: 'Closed' } as const;
  /** A branch name GitHub links back here: the key, then the title. */
  const branchName = (key: string, title: string) =>
    `${key.toLowerCase()}-${title
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40)
      .replace(/-+$/, '')}`.replace(/-$/, '');
  let branchCopied = $state(false);
  async function copyBranch() {
    if (!task) return;
    try {
      await navigator.clipboard.writeText(branchName(task.key, task.title));
      branchCopied = true;
      setTimeout(() => (branchCopied = false), 1500);
    } catch (e) {
      error = errorMessage(e);
    }
  }
  const update = useMutation(api.tasks.update),
    moveTask = useMutation(api.tasks.moveTask),
    moveToBoard = useMutation(api.tasks.moveToBoard),
    assign = useMutation(api.tasks.assign),
    archive = useMutation(api.tasks.archive),
    restore = useMutation(api.tasks.restore),
    openDiscussion = useMutation(api.tasks.discussion),
    makeDescription = useMutation(api.tasks.description);
  // Like the discussion, the description page is made when someone starts writing, not on every peek, and
  // the editor (and its /live socket) only loads once there is one.
  let madePage = $state<string | null>(null),
    writeNow = $state(false);
  const descPage = $derived(task?.page ?? madePage);
  const pageView = () => import('./PageView.svelte');
  async function startDescription() {
    writeNow = true;
    try {
      madePage = await makeDescription({ task: id });
    } catch (e) {
      writeNow = false;
      error = errorMessage(e);
    }
  }
  // The discussion room is made on the first comment (or call), not on every peek.
  let made = $state<string | null>(null);
  const room = $derived(task?.discussion ?? made);
  const comments = usePaginatedQuery(api.messages.list, () => (room ? { room } : 'skip'), {
    initialNumItems: 50,
  });
  const thread = $derived([...comments.results].reverse());
  // Comments seen in the peek clear their inbox items, as in a thread.
  const markSeen = useMutation(api.inbox.markRead);
  const reads = createReadObserver((messages) => markSeen({ messages }));
  onDestroy(() => reads.destroy());
  const priorities: Priority[] = ['none', 'low', 'medium', 'high', 'urgent'];
  const label = (p: string) => p[0].toUpperCase() + p.slice(1);
  const person = (user?: string) => (user ? members.data?.find((m) => m.user === user) : undefined);
  const who = $derived(person(task?.assignees[0]));
  let error = $state(''),
    panel: HTMLElement | undefined = $state(),
    focusComposer = $state(false);
  // "Write a comment…" makes the room first; its composer mounts a moment later and takes the focus.
  $effect(() => {
    if (!room || !focusComposer || !panel) return;
    const input = panel.querySelector<HTMLTextAreaElement>(
      '.composer textarea, textarea[aria-label^="Message"]',
    );
    if (input) {
      focusComposer = false;
      input.focus();
    }
  });
  let titleInput: HTMLTextAreaElement | undefined = $state();
  // Grow the title box with its text, so long titles never scroll inside it.
  $effect(() => {
    void task?.title;
    if (!titleInput) return;
    titleInput.style.height = 'auto';
    titleInput.style.height = `${titleInput.scrollHeight}px`;
  });
  $effect(() => {
    // Fresh tasks (from a message or quick-add) open with the title ready to edit.
    if (task && workUi.freshTask === id && titleInput) {
      workUi.freshTask = null;
      titleInput.focus();
      titleInput.select();
    }
  });
  function run(p: Promise<unknown>) {
    error = '';
    p.catch((e) => (error = errorMessage(e)));
  }
  async function ensureRoom() {
    if (room) return room;
    made = await openDiscussion({ task: id });
    return made;
  }
  async function hopIn() {
    try {
      const r = await ensureRoom();
      workNav.join({ _id: r, name: task ? `${task.key} · ${task.title}` : 'Task', kind: 'discussion' });
    } catch (e) {
      error = errorMessage(e);
    }
  }
  const others = $derived((task?.assignees ?? []).slice(1));
  /** Swaps the first assignee; the others are added and removed one by one. */
  function setAssignee(user: string) {
    if (!task) return;
    const old = task.assignees[0];
    if (old === user) return;
    run(
      (async () => {
        if (old) await assign({ task: id, user: old, on: false });
        if (user) await assign({ task: id, user, on: true });
      })(),
    );
  }
  const day = (ms?: number) => (ms ? new Date(ms).toISOString().slice(0, 10) : '');
  const ago = (ms: number) => new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  function describe(kind: string, detail: string) {
    const name = (u: string) => person(u)?.name.split(' ')[0] ?? 'someone';
    // The history holds the other task's id, so a private one's key never leaks through it.
    const other = () => task?.blockedBy?.find((l) => l.task === detail)?.key ?? 'another task';
    switch (kind) {
      case 'created':
        return 'created this task';
      case 'status':
        return `moved it to ${detail}`;
      case 'board':
        return `moved it to the ${detail} board`;
      case 'assigned':
        return `assigned ${name(detail)}`;
      case 'unassigned':
        return `unassigned ${name(detail)}`;
      case 'title':
        return 'renamed it';
      case 'priority':
        return `set priority to ${detail}`;
      case 'blockedBy':
        return `made it wait for ${other()}`;
      case 'unblockedBy':
        return `stopped it waiting for ${other()}`;
      case 'pr':
        return `linked ${detail}`;
      case 'prMerged':
        return `saw ${detail} merge`;
      case 'env':
        return `saw it reach ${detail}`;
      case 'envGone':
        return `saw it leave ${detail}`;
      default:
        return kind;
    }
  }
  function close() {
    workUi.peek = null;
  }
  let copied = $state(false);
  async function copyLink() {
    if (!task) return;
    try {
      await copyWorkLink(serverOrigin(), task.space, { key: task.key });
      copied = true;
      setTimeout(() => (copied = false), 1500);
    } catch (e) {
      error = errorMessage(e);
    }
  }
  /** S, A, P, D, L: jump to status, assignee, priority, due date or labels. */
  const fieldKeys: Record<string, string> = {
    s: 'Status',
    a: 'Assignee',
    p: 'Priority',
    d: 'Due date',
    l: 'Labels',
  };
  function fieldKey(e: KeyboardEvent) {
    const t = e.target;
    if (e.ctrlKey || e.metaKey || e.altKey || !fieldKeys[e.key] || !panel || !task?.canEdit) return;
    if (
      t instanceof HTMLInputElement ||
      t instanceof HTMLTextAreaElement ||
      t instanceof HTMLSelectElement ||
      (t instanceof HTMLElement && t.isContentEditable) ||
      document.querySelector('[role="dialog"]')
    )
      return;
    const field = panel.querySelector<HTMLElement>(`[aria-label="${fieldKeys[e.key]}"]`);
    if (!field) return;
    e.preventDefault();
    field.focus();
    try {
      if (field instanceof HTMLSelectElement) field.showPicker?.();
    } catch {
      // Not every browser opens a select from script; the focus alone is enough.
    }
  }
</script>

<svelte:window onkeydown={fieldKey} />
{#if task}<aside
    class="right-panel thread-panel task-panel"
    aria-label={`Task ${task.key}`}
    bind:this={panel}
  >
    <div class="panel-heading">
      <div>
        <Icon name="task" />
        <h2>{task.key}</h2>
      </div>
      <div class="heading-actions">
        <button
          class="button small soft"
          aria-label="Hop in: start a call about this task"
          title="Start a call about this task"
          onclick={hopIn}><Icon name="headphones" size={14} />Hop in</button
        ><button
          class="icon-button"
          aria-label={copied ? 'Link copied' : 'Copy link to this task'}
          title={copied ? 'Copied: paste it in any chat' : 'Copy link (paste it in chat)'}
          onclick={copyLink}><Icon name={copied ? 'check' : 'link'} size={16} /></button
        ><button class="icon-button" onclick={close} aria-label="Close task"><Icon name="close" /></button>
      </div>
    </div>
    <div class="task-scroll">
      {#if task.archived}<p class="task-archived">
          This task is archived. <button class="text-link" onclick={() => run(restore({ task: id }))}
            >Restore</button
          >
        </p>{/if}
      {#if task.parentTask}{@const up = task.parentTask}<button
          class="parent"
          disabled={up.private}
          onclick={() => (workUi.peek = up.task)}
          ><Icon name="subtasks" size={13} /><span
            >Subtask of {up.private ? "a task you can't open" : `${up.key} ${up.title}`}</span
          ></button
        >{/if}
      <textarea
        class="task-title"
        aria-label="Task title"
        rows="1"
        maxlength="200"
        readonly={!task.canEdit}
        bind:this={titleInput}
        value={task.title}
        onchange={(e) => run(update({ task: id, title: e.currentTarget.value.replace(/\n/g, ' ') }))}
        onkeydown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            e.currentTarget.blur();
          }
        }}></textarea>
      {#if error}<p class="error" role="alert">{error}</p>{/if}
      <dl class="task-fields">
        <dt>Status</dt>
        <dd>
          <select
            aria-label="Status"
            value={task.status}
            disabled={!task.canEdit}
            onchange={(e) => run(moveTask({ task: id, status: e.currentTarget.value }))}
            >{#each info.data?.columns ?? [] as s}<option value={s._id}>{s.name}</option>{/each}</select
          >
        </dd>
        <dt>Assignee</dt>
        <dd class="with-avatar">
          {#if who}<Avatar name={who.name} color={who.color} size={20} />{/if}<select
            aria-label="Assignee"
            value={task.assignees[0] ?? ''}
            disabled={!task.canEdit}
            onchange={(e) => setAssignee(e.currentTarget.value)}
            ><option value="">Nobody yet</option>{#each members.data ?? [] as p}<option value={p.user}
                >{p.name}</option
              >{/each}</select
          >
          {#each others as user (user)}{@const p = person(user)}<span class="also"
              ><Avatar name={p?.name ?? '?'} color={p?.color} size={18} />{p?.name ??
                'Someone'}{#if task.canEdit}<button
                  aria-label={`Unassign ${p?.name ?? 'this person'}`}
                  onclick={() => run(assign({ task: id, user, on: false }))}
                  ><Icon name="close" size={12} /></button
                >{/if}</span
            >{/each}
          {#if who && task.canEdit && task.assignees.length < 10}<select
              class="add-person"
              aria-label="Add another assignee"
              value=""
              onchange={(e) => {
                const user = e.currentTarget.value;
                e.currentTarget.value = '';
                if (user) run(assign({ task: id, user, on: true }));
              }}
              ><option value="">+ Add</option
              >{#each (members.data ?? []).filter((p) => !task.assignees.includes(p.user)) as p}<option
                  value={p.user}>{p.name}</option
                >{/each}</select
            >{/if}
        </dd>
        <dt>Priority</dt>
        <dd>
          <select
            aria-label="Priority"
            value={task.priority}
            disabled={!task.canEdit}
            onchange={(e) => run(update({ task: id, priority: e.currentTarget.value as Priority }))}
            >{#each priorities as p}<option value={p}>{label(p)}</option>{/each}</select
          >
        </dd>
        <dt>Due</dt>
        <dd>
          <input
            type="date"
            aria-label="Due date"
            value={day(task.due)}
            disabled={!task.canEdit}
            onchange={(e) => {
              const v = e.currentTarget.value;
              run(
                v
                  ? update({ task: id, due: Date.parse(`${v}T12:00:00`) })
                  : update({ task: id, clearDue: true }),
              );
            }}
          />
        </dd>
        <dt>Labels</dt>
        <dd>
          <input
            aria-label="Labels"
            placeholder="bug, design"
            value={task.labels.join(', ')}
            disabled={!task.canEdit}
            onchange={(e) => run(update({ task: id, labels: e.currentTarget.value.split(',') }))}
          />
        </dd>
        <dt>Board</dt>
        <dd>
          <select
            aria-label="Board"
            value={task.board}
            disabled={!task.canEdit}
            onchange={(e) => run(moveToBoard({ task: id, board: e.currentTarget.value }))}
            >{#each boards.data ?? [] as b}<option value={b._id}>{b.icon} {b.name}</option>{/each}</select
          >{#if task.boardRoom}{@const home = task.boardRoom}<button
              class="text-link"
              onclick={() => workNav.room(home)}>Open room</button
            >{/if}
        </dd>
      </dl>
      <section class="task-description" aria-label="Description">
        <h3>Description</h3>
        {#if descPage}{#await pageView() then P}{#key descPage}<P.default
                space={task.space}
                id={descPage}
                description={{ board: task.board, room: task.boardRoom, focus: writeNow }}
              />{/key}{/await}{:else if task.canEdit && !task.archived}<button
            class="start-description"
            onclick={startDescription}>Add a description…</button
          >{:else}<p class="muted empty">No description.</p>{/if}
      </section>
      {#key id}<TaskLinks {task} report={(message) => (error = message)} />{/key}
      {#if prs.data?.length || github.data?.installs.length}<section class="task-prs" aria-label="Pull requests">
          <h3>
            Pull requests<button
              class="text-link copy-branch"
              title="A branch with the task's key links its pull request here"
              onclick={copyBranch}
              ><Icon name={branchCopied ? 'check' : 'copy'} size={12} />{branchCopied
                ? 'Copied'
                : 'Copy branch name'}</button
            >
          </h3>
          {#each prs.data ?? [] as p (`${p.repo}#${p.number}`)}<a
              class="ref pr"
              href={p.url}
              target="_blank"
              rel="noreferrer"
              ><span class="pr-icon {p.state}"><Icon name={p.state === 'merged' ? 'merge' : 'pr'} size={14} /></span
              ><span
                ><strong>{p.title}</strong><span class="muted"
                  >{p.repo.split('/').pop()}#{p.number} · {prLabel[p.state]} · {p.head}</span
                ></span
              >{#if p.envs.length}<span class="envs"
                  >{#each p.envs as env}<span class="env">{env}</span>{/each}</span
                >{/if}</a
            >{:else}<p class="muted empty">
              Put {task.key} in a branch or pull request title to link it here.
            </p>{/each}
        </section>{/if}
      {#if refs.data?.length || pages.data?.length}<section class="task-refs" aria-label="Referenced in">
          <h3>Referenced in</h3>
          {#each refs.data ?? [] as r (r.message._id)}<button
              class="ref"
              onclick={() => workNav.room(r.room._id)}
              ><Icon name="thread" size={14} /><span
                ><strong
                  >{r.message.author.name.split(' ')[0]} in {r.room.kind === 'discussion'
                    ? r.room.name
                    : `#${r.room.name}`}</strong
                >
                <span class="muted">{r.message.body.slice(0, 90)}</span></span
              ></button
            >{/each}
          {#each pages.data ?? [] as p (p._id)}{@const other = p.task}<button
              class="ref"
              onclick={() => (other ? (workUi.peek = other) : workNav.go({ kind: 'page', id: p._id }))}
              ><Icon name={other ? 'task' : 'page'} size={14} /><span
                ><strong>{p.title || 'Untitled'}</strong>{#if other}<span class="muted">Task description</span
                  >{/if}</span
              ></button
            >{/each}
        </section>{/if}
      <section class="task-comments" aria-label="Comments">
        <h3>Comments <span class="muted">{thread.length || ''}</span></h3>
        {#each thread as message (message._id)}<div use:reads.observe={message._id}>
            <Message {message} narrow />
          </div>{:else}<p class="muted empty">
            No comments yet. Mention someone with @ to pull them in.
          </p>{/each}
      </section>
      {#if task.events.length}<section class="task-activity" aria-label="Activity">
          <h3>Activity</h3>
          <ul>
            {#each task.events.slice(0, 8) as e}<li>
                <strong
                  >{e.actor ? (person(e.actor)?.name.split(' ')[0] ?? 'Someone') : 'GitHub'}</strong
                >
                {describe(e.kind, e.detail)} <span class="muted">{ago(e.at)}</span>
              </li>{/each}
          </ul>
        </section>{/if}
      {#if task.canEdit && !task.archived}<button
          class="text-link archive"
          onclick={() => {
            run(archive({ task: id }));
            close();
          }}>Archive task</button
        >{/if}
    </div>
    {#if room}<Composer {room} name={`${task.key} discussion`} dm space={task.space} />{:else}<button
        class="start-comment"
        onclick={() => {
          focusComposer = true;
          run(ensureRoom());
        }}>Write a comment…</button
      >{/if}
  </aside>{:else if query.error || found.error || found.data === null}<aside
    class="right-panel thread-panel task-panel"
    aria-label="Task"
  >
    <div class="panel-heading">
      <div>
        <Icon name="task" />
        <h2>Task</h2>
      </div>
      <button class="icon-button" onclick={close} aria-label="Close task"><Icon name="close" /></button>
    </div>
    <p class="muted empty">
      {query.error || found.error
        ? errorMessage(query.error ?? found.error)
        : `There's no task ${peek} you can see.`}
    </p>
  </aside>{/if}

<style>
  .task-archived {
    margin: 0 18px 10px;
    padding: 8px 10px;
    border-radius: 8px;
    background: var(--hover);
    font-size: 13px;
  }
  .task-activity {
    padding: 4px 18px 10px;
  }
  .task-activity h3 {
    padding-left: 0;
  }
  .task-activity ul {
    list-style: none;
    margin: 0;
    padding: 0;
    font-size: 13px;
    display: grid;
    gap: 4px;
  }
  .archive {
    margin: 6px 18px 12px;
    font-size: 13px;
    color: var(--faint);
  }
  .start-comment {
    margin: 10px 12px 12px;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: 10px;
    text-align: left;
    color: var(--faint);
  }
  .error {
    margin: 4px 18px;
    color: var(--danger, #c0392b);
    font-size: 13px;
  }
  .task-panel {
    width: 420px;
  }
  .heading-actions {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .heading-actions :global(.button) {
    display: inline-flex;
    gap: 6px;
    align-items: center;
  }
  .task-scroll {
    flex: 1;
    overflow: auto;
    padding: 14px 0 6px;
  }
  .task-title {
    width: calc(100% - 24px);
    margin: 0 12px;
    padding: 4px 6px;
    resize: none;
    border: 1px solid transparent;
    border-radius: 8px;
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: 18px;
    font-weight: 650;
    line-height: 1.3;
  }
  .task-title:hover,
  .task-title:focus {
    border-color: var(--border);
    background: var(--surface);
  }
  .task-fields {
    display: grid;
    grid-template-columns: 84px 1fr;
    gap: 6px 10px;
    align-items: center;
    padding: 10px 18px;
    font-size: 13px;
  }
  dt {
    color: var(--faint);
  }
  dd {
    margin: 0;
  }
  .with-avatar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .also {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 4px 2px 3px;
    border-radius: 999px;
    background: var(--hover);
  }
  .also button {
    display: grid;
    place-items: center;
    width: 18px;
    height: 18px;
    border-radius: 50%;
    color: var(--faint);
  }
  .also button:hover {
    color: var(--text);
  }
  .add-person {
    width: 76px;
    margin-left: 0;
    color: var(--muted);
  }
  .parent {
    display: flex;
    align-items: center;
    gap: 6px;
    max-width: calc(100% - 36px);
    margin: 0 18px 4px;
    font-size: 12.5px;
    color: var(--muted);
  }
  .parent span {
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .parent:hover:not(:disabled) {
    color: var(--text);
  }
  select {
    font: inherit;
    color: var(--text);
    background: transparent;
    border: 1px solid transparent;
    border-radius: 6px;
    /* Room between the native arrow and the border; the text still lines up with the fields' column. */
    padding: 3px 8px 3px 4px;
    margin-left: -5px;
  }
  select + .text-link {
    margin-left: 8px;
  }
  select:hover,
  select:focus {
    border-color: var(--border);
    background: var(--surface);
  }
  .text-link {
    color: var(--accent-text);
  }
  h3 {
    font-size: 12px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--faint);
    padding: 0 18px 6px;
  }
  .task-refs {
    padding: 8px 0 6px;
    border-top: 1px solid var(--border);
  }
  .ref {
    display: flex;
    gap: 8px;
    align-items: flex-start;
    width: 100%;
    padding: 6px 18px;
    text-align: left;
    font-size: 13px;
    color: var(--muted);
  }
  .ref:hover {
    background: var(--hover);
  }
  .ref span {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .ref strong {
    color: var(--text);
    font-weight: 600;
  }
  .ref .muted {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .task-prs {
    padding: 10px 0 6px;
    border-top: 1px solid var(--border);
  }
  .task-prs h3 {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .copy-branch {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 12px;
    font-weight: 500;
    text-transform: none;
    letter-spacing: normal;
  }
  .pr {
    text-decoration: none;
    align-items: center;
  }
  .pr > span:nth-child(2) {
    flex: 1;
  }
  .pr-icon {
    display: inline-flex;
    flex: none;
    color: var(--live);
  }
  .pr-icon.draft,
  .pr-icon.closed {
    color: var(--faint);
  }
  .pr-icon.merged {
    color: #8250df;
  }
  .envs {
    display: flex;
    flex-direction: row !important;
    gap: 4px;
    flex: none;
  }
  .env {
    padding: 1px 6px;
    border-radius: 999px;
    background: var(--hover);
    color: var(--muted);
    font-size: 11px;
    font-weight: 600;
  }
  .task-description {
    padding: 10px 0 8px;
    border-top: 1px solid var(--border);
  }
  .start-description {
    display: block;
    width: calc(100% - 36px);
    margin: 0 18px;
    padding: 8px 10px;
    border: 1px dashed var(--border);
    border-radius: 8px;
    text-align: left;
    font-size: 13px;
    color: var(--faint);
  }
  .start-description:hover {
    border-color: var(--border-strong, var(--border));
    color: var(--muted);
  }
  .task-comments {
    padding-top: 10px;
    border-top: 1px solid var(--border);
  }
  .empty {
    padding: 0 18px;
    font-size: 13px;
  }
  .task-panel :global(.composer-wrap) {
    padding: 8px 12px 12px;
  }
</style>
