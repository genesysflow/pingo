<script lang="ts">
  // My work: open tasks assigned to me, grouped by when they're due. One query
  // across spaces; the toggle only filters what's already loaded.
  import Icon from '../components/Icon.svelte';
  import { api, useQuery, type Priority, type TaskHit } from '../data';
  import { workUi } from './ui.svelte';

  let { space }: { space: string } = $props();
  const mine = useQuery(api.tasks.mine, () => ({}));
  let everywhere = $state(false);
  const weight: Record<Priority, number> = { urgent: 0, high: 1, medium: 2, low: 3, none: 4 };
  const day = 86_400_000;
  // Local midnight, so "today" means the user's day rather than UTC's.
  const today = new Date().setHours(0, 0, 0, 0);
  const groups = $derived.by(() => {
    const list = (mine.data ?? [])
      .filter((t) => everywhere || t.space === space)
      .sort((a, b) => (a.due ?? Infinity) - (b.due ?? Infinity) || weight[a.priority] - weight[b.priority]);
    const out: { name: string; tasks: TaskHit[] }[] = [
      { name: 'Overdue', tasks: list.filter((t) => t.due !== undefined && t.due < today) },
      {
        name: 'Today',
        tasks: list.filter((t) => t.due !== undefined && t.due >= today && t.due < today + day),
      },
      {
        name: 'Next 7 days',
        tasks: list.filter((t) => t.due !== undefined && t.due >= today + day && t.due < today + 8 * day),
      },
      { name: 'Later', tasks: list.filter((t) => t.due !== undefined && t.due >= today + 8 * day) },
      { name: 'No date', tasks: list.filter((t) => t.due === undefined) },
    ];
    return out.filter((g) => g.tasks.length);
  });
  const total = $derived(groups.reduce((n, g) => n + g.tasks.length, 0));
  const date = (ms: number) => new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
</script>

<div class="my-work">
  <div class="head">
    <h2>My work <span class="muted">{total || ''}</span></h2>
    <label class="toggle"><input type="checkbox" bind:checked={everywhere} />All spaces</label>
  </div>
  {#if mine.data && !total}<div class="empty">
      <Icon name="task" size={22} />
      <p>Nothing assigned to you{everywhere ? '' : ' in this space'}. Enjoy it.</p>
    </div>{/if}
  {#each groups as g (g.name)}<section aria-label={g.name}>
      <h3 class:overdue={g.name === 'Overdue'}>{g.name} <span class="muted">{g.tasks.length}</span></h3>
      {#each g.tasks as t (t._id)}<button
          class="row"
          class:peeked={workUi.peek === t._id}
          onclick={() => (workUi.peek = t._id)}
          ><span class="key">{t.key}</span><span class="title">{t.title}</span>{#if t.blockers}<span
              class="blocked"
              title={`Waiting for ${t.blockers} open task${t.blockers === 1 ? '' : 's'}`}
              ><Icon name="blocked" size={12} />Blocked</span
            >{/if}{#if t.priority === 'urgent' || t.priority === 'high'}<span class="priority {t.priority}"
              >{t.priority}</span
            >{/if}<span class="status">{t.statusName}</span><span class="board"
            >{t.boardIcon} {t.boardName}</span
          >{#if t.due !== undefined}<span class="due">{date(t.due)}</span>{/if}</button
        >{/each}
    </section>{/each}
</div>

<style>
  .my-work {
    flex: 1;
    overflow: auto;
    padding: 24px 32px;
    max-width: 900px;
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 12px;
  }
  .head h2 {
    font-size: 17px;
  }
  .toggle {
    display: inline-flex;
    gap: 6px;
    align-items: center;
    font-size: 13px;
    color: var(--muted);
  }
  section {
    margin-bottom: 18px;
  }
  h3 {
    font-size: 12px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--muted);
    margin: 0 0 6px;
  }
  h3.overdue {
    color: var(--danger, #c0392b);
  }
  .row {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    padding: 9px 10px;
    border-radius: 8px;
    text-align: left;
    font-size: 14px;
  }
  .row:hover,
  .row.peeked {
    background: var(--hover);
  }
  .key {
    font-family: var(--font-mono);
    font-size: 11.5px;
    color: var(--faint);
    width: 64px;
    flex-shrink: 0;
  }
  .title {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .status,
  .board,
  .due,
  .priority {
    font-size: 12px;
    color: var(--muted);
    white-space: nowrap;
  }
  .blocked {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    font-size: 12px;
    color: var(--warn);
  }
  .status {
    background: var(--raised);
    border-radius: 5px;
    padding: 1px 6px;
  }
  .priority {
    text-transform: capitalize;
  }
  .priority.urgent {
    color: var(--danger, #c0392b);
  }
  .empty {
    display: grid;
    justify-items: center;
    gap: 6px;
    padding: 48px 0;
    color: var(--muted);
  }
</style>
