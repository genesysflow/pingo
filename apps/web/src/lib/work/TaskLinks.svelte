<script lang="ts">
  // The task peek's subtasks and dependencies: what this task waits for, and what waits for it. A block is
  // shown, never enforced, so nothing here stops a move.
  import { api, errorMessage, useMutation, useQuery, type TaskDetail, type TaskLink } from '../data';
  import { untrack } from 'svelte';
  import Icon from '../components/Icon.svelte';
  import { workUi } from './ui.svelte';

  let { task, report }: { task: TaskDetail; report: (message: string) => void } = $props();
  const create = useMutation(api.tasks.create),
    depend = useMutation(api.tasks.depend);
  const canEdit = $derived(task.canEdit && !task.archived);
  const closed = (l: { category?: string }) => l.category === 'done' || l.category === 'canceled';
  const uid = $props.id();

  let draft = $state(''),
    adding = $state(false);
  async function addSubtask() {
    const title = draft.trim();
    if (!title) return;
    draft = '';
    report('');
    try {
      await create({ board: task.board, title, parent: task._id });
    } catch (e) {
      // Give the text back, unless the next one is already being typed.
      draft ||= title;
      report(errorMessage(e));
    }
  }

  type Side = 'blockedBy' | 'blocks';
  let picking = $state<Side | null>(null),
    text = $state(''),
    active = $state(0);
  const hits = useQuery(api.tasks.search, () =>
    picking && text.trim() ? { space: task.space, text } : 'skip',
  );
  const options = $derived.by(() => {
    if (!picking || !text.trim()) return [];
    const taken = new Set([task._id, ...(task[picking] ?? []).map((l) => l.task)]);
    return (hits.data ?? []).filter((t) => !taken.has(t._id)).slice(0, 8);
  });
  const lists = $derived<{ side: Side; name: string; add: string; links: TaskLink[] }[]>([
    {
      side: 'blockedBy',
      name: 'Blocked by',
      add: 'Add a task this one waits for',
      links: task.blockedBy ?? [],
    },
    { side: 'blocks', name: 'Blocks', add: 'Add a task that waits for this one', links: task.blocks ?? [] },
  ]);
  const showSubtasks = $derived(!!task.subtasks && (adding || task.subtasks.length > 0));
  const shown = $derived(task.blockedBy ? lists.filter((l) => l.links.length || picking === l.side) : []);
  /** What's empty takes one line of buttons, so the comments stay near the top. */
  const empty = $derived(
    canEdit && task.blockedBy ? lists.filter((l) => !l.links.length && picking !== l.side) : [],
  );
  function open(side: Side) {
    picking = picking === side ? null : side;
    text = '';
    active = 0;
  }
  function link(side: Side, other: string, on: boolean) {
    report('');
    depend(
      side === 'blockedBy' ? { task: task._id, blocker: other, on } : { task: other, blocker: task._id, on },
    ).catch((e) => report(errorMessage(e)));
  }
  function pick(side: Side, other: string) {
    link(side, other, true);
    picking = null;
  }
  function keydown(e: KeyboardEvent, side: Side) {
    if (e.key === 'Escape') {
      // Closes the picker; the next Escape closes the peek as usual.
      e.stopPropagation();
      picking = null;
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (options.length)
        active = (active + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const hit = options[active];
      if (hit) pick(side, hit._id);
    }
  }
</script>

{#snippet row(l: TaskLink, remove?: () => void)}<li>
    <button class="link" class:closed={closed(l)} disabled={l.private} onclick={() => (workUi.peek = l.task)}
      >{#if l.private}<span class="title">A task you can't open</span>{:else}<span class="key">{l.key}</span
        ><span class="title">{l.title}</span><span class="status">{l.statusName}</span>{/if}</button
    >{#if remove}<button
        class="remove"
        aria-label={`Remove ${l.key ?? 'this task'}`}
        title="Remove"
        onclick={remove}><Icon name="close" size={13} /></button
      >{/if}
  </li>{/snippet}

{#if showSubtasks}<section aria-label="Subtasks">
    <h3>
      Subtasks{#if task.progress}<span class="count">{task.progress.done}/{task.progress.total}</span
        ><progress max={task.progress.total} value={task.progress.done} aria-label="Subtasks done"
        ></progress>{/if}
    </h3>
    {#if task.subtasks?.length}<ul>
        {#each task.subtasks as l (l.task)}{@render row(l)}{/each}
      </ul>{/if}
    {#if canEdit}<input
        class="field"
        aria-label="New subtask"
        placeholder="Add a subtask…"
        maxlength="200"
        bind:value={draft}
        {@attach (el) => {
          if (untrack(() => adding)) el.focus();
        }}
        onkeydown={(e) => {
          if (e.key === 'Enter') void addSubtask();
          else if (e.key === 'Escape') {
            e.stopPropagation();
            adding = false;
            e.currentTarget.blur();
          }
        }}
      />{/if}
  </section>{/if}
{#if shown.length}<section aria-label="Dependencies">
    {#each shown as { side, name, add, links } (side)}<h3>
        {name}{#if side === 'blockedBy' && task.blockers && !closed(task)}<span class="waiting"
            >{task.blockers} open</span
          >{/if}{#if canEdit}<button
            class="add"
            aria-label={add}
            title={add}
            aria-expanded={picking === side}
            onclick={() => open(side)}><Icon name="plus" size={14} /></button
          >{/if}
      </h3>
      {#if links.length}<ul aria-label={name}>
          {#each links as l (l.task)}{@render row(
              l,
              // Editing "Blocks" edits the other task, which takes being able to open it.
              canEdit && (side === 'blockedBy' || !l.private) ? () => link(side, l.task, false) : undefined,
            )}{/each}
        </ul>{/if}
      {#if picking === side}<div class="picker">
          <!-- Not `autofocus`: Svelte skips that while the button that opened this still holds focus. -->
          <input
            class="field"
            role="combobox"
            aria-label={add}
            aria-expanded={options.length > 0}
            aria-controls={`${uid}-options`}
            aria-autocomplete="list"
            aria-activedescendant={options[active] ? `${uid}-${active}` : undefined}
            placeholder="Find a task by name or key…"
            {@attach (el) => el.focus()}
            bind:value={text}
            oninput={() => (active = 0)}
            onkeydown={(e) => keydown(e, side)}
          />
          <div class="options" role="listbox" id={`${uid}-options`} aria-label="Tasks">
            {#each options as t, i (t._id)}<!-- svelte-ignore a11y_click_events_have_key_events -->
              <div
                class="link"
                class:active={i === active}
                class:closed={closed(t)}
                role="option"
                tabindex="-1"
                id={`${uid}-${i}`}
                aria-selected={i === active}
                onpointerenter={() => (active = i)}
                onclick={() => pick(side, t._id)}
              >
                <span class="key">{t.key}</span><span class="title">{t.title}</span><span class="status"
                  >{t.statusName}</span
                >
              </div>{/each}
          </div>
          {#if text.trim() && hits.data && !options.length}<p class="none">No other tasks match.</p>{/if}
        </div>{/if}
    {/each}
  </section>{/if}
{#if empty.length || (canEdit && task.subtasks && !showSubtasks)}<div class="empty">
    {#if task.subtasks && !showSubtasks}<button aria-label="Add a subtask" onclick={() => (adding = true)}
        ><Icon name="plus" size={13} />Subtask</button
      >{/if}{#each empty as { side, name, add } (side)}<button
        aria-label={add}
        title={add}
        onclick={() => open(side)}><Icon name="plus" size={13} />{name}</button
      >{/each}
  </div>{/if}

<style>
  section {
    padding: 10px 0 8px;
    border-top: 1px solid var(--border);
  }
  h3 {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 26px;
    margin: 0;
    padding: 0 12px 0 18px;
    font-size: 12px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--faint);
  }
  .empty {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    padding: 6px 12px;
    border-top: 1px solid var(--border);
  }
  .empty button {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 4px 8px 4px 6px;
    border-radius: 6px;
    font-size: 13px;
    color: var(--muted);
  }
  .empty button:hover {
    background: var(--hover);
    color: var(--text);
  }
  .count,
  .waiting {
    font-weight: 500;
    letter-spacing: normal;
    text-transform: none;
  }
  .waiting {
    color: var(--warn);
  }
  progress {
    width: 72px;
    height: 5px;
    margin-left: auto;
    margin-right: 6px;
    appearance: none;
    border: 0;
    border-radius: 999px;
    overflow: hidden;
    background: var(--hover);
  }
  progress::-webkit-progress-bar {
    background: var(--hover);
  }
  progress::-webkit-progress-value {
    background: var(--live);
  }
  progress::-moz-progress-bar {
    background: var(--live);
  }
  .add {
    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    margin-left: auto;
    border-radius: 6px;
    color: var(--muted);
  }
  .add:hover {
    background: var(--hover);
    color: var(--text);
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0 0 4px;
  }
  li {
    display: flex;
    align-items: center;
    padding-right: 12px;
  }
  li:hover {
    background: var(--hover);
  }
  .link {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 6px 6px 18px;
    text-align: left;
    font-size: 13px;
    color: var(--text);
  }
  .link:disabled {
    color: var(--faint);
  }
  .key {
    flex: none;
    font-family: var(--font-mono);
    font-size: 11.5px;
    color: var(--faint);
  }
  .title {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .closed .title {
    color: var(--muted);
    text-decoration: line-through;
  }
  .status {
    flex: none;
    padding: 1px 6px;
    border-radius: 5px;
    background: var(--raised);
    color: var(--muted);
    font-size: 11.5px;
  }
  .remove {
    display: grid;
    place-items: center;
    flex: none;
    width: 26px;
    height: 26px;
    border-radius: 6px;
    color: var(--faint);
    opacity: 0;
  }
  li:hover .remove,
  .remove:focus-visible {
    opacity: 1;
  }
  @media (hover: none) {
    .remove {
      opacity: 1;
    }
  }
  .remove:hover {
    color: var(--text);
  }
  .field {
    display: block;
    width: calc(100% - 36px);
    margin: 2px 18px 4px;
    padding: 6px 10px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: 13px;
  }
  .options .link {
    padding-right: 18px;
    cursor: pointer;
  }
  .options .active {
    background: var(--hover);
  }
  .none {
    margin: 4px 18px 6px;
    font-size: 13px;
    color: var(--faint);
  }
</style>
