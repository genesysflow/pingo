<script lang="ts">
  // W0 prototype task peek: inline fields, "Referenced in", and comments as an ordinary Pingo room
  // (the hidden discussion room from WORK_PLAN §3.2), so the composer, mentions and calls come for free.
  import { api, usePaginatedQuery, type Room } from '../data';
  import { backend } from '../data/hooks.svelte';
  import Avatar from '../components/Avatar.svelte';
  import Composer from '../components/Composer.svelte';
  import Icon from '../components/Icon.svelte';
  import Message from '../components/Message.svelte';
  import { priorities, type Work } from './store.svelte';
  import { workNav, workUi } from './ui.svelte';

  let { work, space, id }: { work: Work; space: string; id: string } = $props();
  const task = $derived(work.task(id));
  // svelte-ignore state_referenced_locally
  const room = work.discussion(id);
  const comments = usePaginatedQuery(api.messages.list, () => ({ room }), { initialNumItems: 50 });
  const thread = $derived([...comments.results].reverse());
  const source = $derived(
    task?.source ? backend.state.messages.find((m) => m._id === task.source) : undefined,
  );
  const embeddedIn = $derived(work.pagesEmbedding('tasks', id));
  const board = $derived(task ? work.board(task.board) : undefined);
  const who = $derived(work.person(task?.assignee));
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
    if (task && Date.now() - task.createdAt < 1500 && titleInput) {
      titleInput.focus();
      titleInput.select();
    }
  });
  function close() {
    workUi.peek = null;
  }
</script>

{#if task}<aside class="right-panel thread-panel task-panel" aria-label={`Task ${work.key(task)}`}>
    <div class="panel-heading">
      <div>
        <Icon name="task" />
        <h2>{work.key(task)}</h2>
      </div>
      <div class="heading-actions">
        <button
          class="button small soft"
          aria-label="Hop in: start a call about this task"
          title="Start a call about this task"
          onclick={() => workNav.join(backend.state.rooms.find((r) => r._id === room) as Room)}
          ><Icon name="headphones" size={14} />Hop in</button
        ><button class="icon-button" onclick={close} aria-label="Close task"><Icon name="close" /></button>
      </div>
    </div>
    <div class="task-scroll">
      <textarea
        class="task-title"
        aria-label="Task title"
        rows="1"
        maxlength="200"
        bind:this={titleInput}
        value={task.title}
        oninput={(e) => work.update(id, { title: e.currentTarget.value.replace(/\n/g, ' ') })}
        onkeydown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            e.currentTarget.blur();
          }
        }}></textarea>
      <dl class="task-fields">
        <dt>Status</dt>
        <dd>
          <select
            aria-label="Status"
            value={task.status}
            onchange={(e) => work.update(id, { status: e.currentTarget.value })}
            >{#each board?.columns ?? [] as s}<option value={s.id}>{s.name}</option>{/each}</select
          >
        </dd>
        <dt>Assignee</dt>
        <dd class="with-avatar">
          {#if who}<Avatar name={who.name} color={who.color} size={20} />{/if}<select
            aria-label="Assignee"
            value={task.assignee ?? ''}
            onchange={(e) => work.update(id, { assignee: e.currentTarget.value || undefined })}
            ><option value="">Nobody yet</option>{#each work.people as p}<option value={p.user}
                >{p.user === 'you' ? `${p.name} (you)` : p.name}</option
              >{/each}</select
          >
        </dd>
        <dt>Priority</dt>
        <dd>
          <select
            aria-label="Priority"
            value={String(task.priority)}
            onchange={(e) => work.update(id, { priority: Number(e.currentTarget.value) as 0 | 1 | 2 | 3 })}
            >{#each priorities as p, i}<option value={String(i)}>{p}</option>{/each}</select
          >
        </dd>
        <dt>Board</dt>
        <dd>
          <select
            aria-label="Board"
            value={task.board}
            onchange={(e) => work.moveToBoard(id, e.currentTarget.value)}
            >{#each work.boardsIn(task.space) as b}<option value={b.id}
                >{b.icon} {b.name || 'Untitled board'}</option
              >{/each}</select
          >{#if board?.room}<button class="text-link" onclick={() => workNav.room(board.room!)}
              >#{work.roomName(board.room)}</button
            >{/if}
        </dd>
      </dl>
      {#if source || embeddedIn.length}<section class="task-refs" aria-label="Referenced in">
          <h3>Referenced in</h3>
          {#if source}<button class="ref" onclick={() => workNav.room(source.room)}
              ><Icon name="thread" size={14} /><span
                ><strong>{source.author.name.split(' ')[0]} in #{work.roomName(source.room)}</strong>
                <span class="muted">{source.body.slice(0, 90)}</span></span
              ></button
            >{/if}
          {#each embeddedIn as p (p.id)}<button
              class="ref"
              onclick={() => workNav.go({ kind: 'page', id: p.id })}
              ><Icon name="page" size={14} /><span><strong>{p.title || 'Untitled'}</strong></span></button
            >{/each}
        </section>{/if}
      <section class="task-comments" aria-label="Comments">
        <h3>Comments <span class="muted">{thread.length || ''}</span></h3>
        {#each thread as message (message._id)}<Message {message} narrow />{:else}<p class="muted empty">
            No comments yet. Mention someone with @ to pull them in.
          </p>{/each}
      </section>
    </div>
    <Composer {room} name={`${work.key(task)} discussion`} dm {space} />
  </aside>{/if}

<style>
  .task-panel {
    width: 380px;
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
    align-items: center;
    gap: 6px;
  }
  select {
    font: inherit;
    color: var(--text);
    background: transparent;
    border: 1px solid transparent;
    border-radius: 6px;
    padding: 3px 4px;
    margin-left: -5px;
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
