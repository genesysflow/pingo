<script lang="ts">
  // Above a board: saved views as tabs, then layout, grouping and filters. Changing a control makes the
  // view "edited"; Save keeps it as a new view (personal, or shared for board managers) or updates the open one.
  import Icon from '../components/Icon.svelte';
  import { api, errorMessage, useMutation, useQuery, type BoardInfo, type Member } from '../data';
  import { defaultView, fromInfo, priorityFilters, sameView, type ViewState } from './views';

  let {
    board,
    view = $bindable(),
    viewId = $bindable(),
    members,
    say,
  }: {
    board: BoardInfo;
    view: ViewState;
    viewId: string | null;
    members: Member[];
    say: (text: string) => void;
  } = $props();
  const views = useQuery(api.views.list, () => ({ board: board._id }));
  const save = useMutation(api.views.save),
    remove = useMutation(api.views.remove);
  const current = $derived(views.data?.find((v) => v._id === viewId));
  const base = $derived(current ? fromInfo(current) : defaultView());
  const edited = $derived(!sameView(view, base));
  let naming = $state<string | null>(null),
    shared = $state(false);
  const priorityKey = $derived(
    priorityFilters.findIndex((f) => [...f.priorities].sort().join() === [...view.priorities].sort().join()),
  );

  function open(id: string | null) {
    viewId = id;
    const v = views.data?.find((x) => x._id === id);
    view = v ? fromInfo(v) : defaultView();
  }
  async function store(id: string | null, name: string, share: boolean) {
    try {
      const saved = await save({
        board: board._id,
        view: id,
        name,
        shared: share,
        layout: view.layout,
        group: view.group,
        mine: view.mine,
        assignee: view.assignee ?? null,
        priorities: view.priorities,
        label: view.label ?? null,
      });
      viewId = saved;
      naming = null;
    } catch (e) {
      say(errorMessage(e));
    }
  }
</script>

<div class="view-bar">
  <div class="view-tabs" role="tablist" aria-label="Views">
    <button role="tab" aria-selected={viewId === null} onclick={() => open(null)}>All tasks</button>
    {#each views.data ?? [] as v (v._id)}<span class="view-tab"
        ><button
          role="tab"
          aria-selected={viewId === v._id}
          title={v.shared ? 'Shared view' : 'Only you see this'}
          onclick={() => open(v._id)}
          ><Icon name={v.layout === 'list' ? 'list' : 'board'} size={13} />{v.name}</button
        >{#if v.canEdit && viewId === v._id}<button
            class="remove"
            aria-label={`Remove view ${v.name}`}
            onclick={() =>
              remove({ view: v._id })
                .then(() => open(null))
                .catch((e) => say(errorMessage(e)))}><Icon name="close" size={12} /></button
          >{/if}</span
      >{/each}
  </div>
  <div class="view-controls">
    <div class="segmented" role="group" aria-label="Layout">
      <button aria-pressed={view.layout === 'board'} onclick={() => (view.layout = 'board')}
        ><Icon name="board" size={13} />Board</button
      ><button aria-pressed={view.layout === 'list'} onclick={() => (view.layout = 'list')}
        ><Icon name="list" size={13} />List</button
      >
    </div>
    {#if view.layout === 'list'}<select aria-label="Group by" bind:value={view.group}
        ><option value="status">By status</option><option value="assignee">By assignee</option><option
          value="priority">By priority</option
        ></select
      >{/if}
    <select
      aria-label="Filter by assignee"
      value={view.mine ? 'me' : (view.assignee ?? '')}
      onchange={(e) => {
        const v = e.currentTarget.value;
        view.mine = v === 'me';
        view.assignee = v && v !== 'me' ? v : undefined;
      }}
      ><option value="">Anyone</option><option value="me">Me</option>{#each members as m}<option
          value={m.user}>{m.name}</option
        >{/each}</select
    >
    <select
      aria-label="Filter by priority"
      value={String(Math.max(0, priorityKey))}
      onchange={(e) => (view.priorities = [...priorityFilters[Number(e.currentTarget.value)].priorities])}
      >{#each priorityFilters as f, i}<option value={String(i)}>{f.label}</option>{/each}</select
    >
    <input
      class="label-filter"
      aria-label="Filter by label"
      placeholder="#label"
      maxlength="40"
      value={view.label ?? ''}
      onchange={(e) => (view.label = e.currentTarget.value.trim() || undefined)}
    />
    {#if edited && board.canEdit}{#if naming !== null}<form
          class="save-view"
          onsubmit={(e) => {
            e.preventDefault();
            void store(null, naming ?? '', shared);
          }}
        >
          <!-- svelte-ignore a11y_autofocus -->
          <input
            aria-label="View name"
            placeholder="View name"
            maxlength="40"
            bind:value={naming}
            autofocus
          />
          {#if board.canManage}<label class="shared"
              ><input type="checkbox" bind:checked={shared} />Shared</label
            >{/if}<button class="button small primary" disabled={!naming?.trim()}>Save</button><button
            type="button"
            class="button small"
            onclick={() => (naming = null)}>Cancel</button
          >
        </form>{:else}{#if current?.canEdit}<button
            class="button small"
            onclick={() => void store(current._id, current.name, current.shared)}>Update view</button
          >{/if}<button
          class="button small soft"
          onclick={() => {
            naming = '';
            shared = false;
          }}>Save as view</button
        ><button class="text-link" onclick={() => (view = { ...base, priorities: [...base.priorities] })}
          >Reset</button
        >{/if}{/if}
  </div>
</div>

<style>
  .view-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 16px;
    padding: 6px 20px 8px;
    border-bottom: 1px solid var(--border);
    font-size: 13px;
  }
  .view-tabs {
    display: flex;
    flex-wrap: wrap;
    gap: 2px;
  }
  .view-tabs button,
  .view-tab {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .view-tabs button[role='tab'] {
    padding: 5px 9px;
    border-radius: 7px;
    color: var(--muted);
  }
  .view-tabs button[aria-selected='true'] {
    background: var(--hover);
    color: var(--text);
    font-weight: 600;
  }
  .view-tab .remove {
    width: 18px;
    height: 18px;
    display: grid;
    place-items: center;
    border-radius: 5px;
    color: var(--faint);
  }
  .view-tab .remove:hover {
    background: var(--hover);
    color: var(--text);
  }
  .view-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    margin-left: auto;
  }
  .view-controls select,
  .view-controls input {
    font-size: 13px;
  }
  .segmented {
    display: inline-flex;
    border: 1px solid var(--border);
    border-radius: 8px;
    overflow: hidden;
  }
  .segmented button {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 4px 9px;
    color: var(--muted);
  }
  .segmented button[aria-pressed='true'] {
    background: var(--hover);
    color: var(--text);
    font-weight: 600;
  }
  .label-filter {
    width: 90px;
  }
  .save-view {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .shared {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--muted);
  }
</style>
