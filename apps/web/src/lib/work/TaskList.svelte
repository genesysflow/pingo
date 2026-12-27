<script lang="ts">
  // List layout: the same cards as the board, grouped by status, assignee or priority. Click to peek,
  // Shift/Ctrl/Cmd-click or `x` to select, and the status menu moves a task to the end of a column.
  import type { SvelteSet } from 'svelte/reactivity';
  import Avatar from '../components/Avatar.svelte';
  import Icon from '../components/Icon.svelte';
  import type { ColumnInfo, Member, TaskCard, ViewGroup } from '../data';
  import { workUi } from './ui.svelte';
  import LoadMore from './LoadMore.svelte';
  import { groupCards, overdue, shortDate } from './views';

  let {
    columns,
    group,
    members,
    selected,
    canEdit,
    setStatus,
    loaded,
    total,
    complete,
    more,
  }: {
    columns: (ColumnInfo & { cards: TaskCard[] })[];
    group: ViewGroup;
    members: Member[];
    selected: SvelteSet<string>;
    canEdit: boolean;
    setStatus: (t: TaskCard, status: string) => void;
    /** Cards the board has, out of all of them; `more` asks for the next step. */
    loaded: number;
    total: number;
    /** No more cards will come, even if `total` says there are more. */
    complete: boolean;
    more: () => void;
  } = $props();
  const people = $derived(new Map(members.map((m) => [m.user, m])));
  const person = (user: string) => people.get(user);
  const groups = $derived(groupCards(columns, group, (u) => person(u)?.name ?? 'Someone'));
  /** Rows drawn: a screenful or two at first, more as the end comes near, so opening a long list is quick. */
  const ROWS = 100;
  let drawn = $state(ROWS);
  const rows = $derived(groups.reduce((n, g) => n + g.cards.length, 0));
  const shown = $derived.by(() => {
    let left = drawn;
    return groups.flatMap((g) => {
      if (left <= 0) return [];
      const cards = g.cards.slice(0, left);
      left -= cards.length;
      return [{ ...g, cards, count: g.cards.length }];
    });
  });
  const column = (id: string) => columns.find((c) => c._id === id);
  function toggle(id: string) {
    if (selected.has(id)) selected.delete(id);
    else selected.add(id);
  }
</script>

<div class="task-list" data-scroller>
  {#each shown as g (g.key)}<section aria-label={g.name}>
      <h3>{g.name} <span class="muted">{g.count}</span></h3>
      {#each g.cards as t (t._id)}{@const col = column(t.status)}{@const done =
          col?.category === 'done' || col?.category === 'canceled'}
        <div
          class="row"
          class:peeked={workUi.peek === t._id}
          class:selected={selected.has(t._id)}
          class:closed={done}
          role="button"
          tabindex="0"
          aria-label={`${t.key} ${t.title}${selected.has(t._id) ? ', selected' : ''}`}
          onclick={(e) => {
            if ((e.target as Element).closest('select')) return;
            if (e.shiftKey || e.ctrlKey || e.metaKey) toggle(t._id);
            else workUi.peek = t._id;
          }}
          onkeydown={(e) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              workUi.peek = t._id;
            } else if (e.key === 'x') {
              e.preventDefault();
              toggle(t._id);
            }
          }}
        >
          <span class="key">{t.key}</span>
          <span class="title">{t.title}</span>
          {#if t.blockers && !done}<span
              class="tag blocked"
              title={`Waiting for ${t.blockers} open task${t.blockers === 1 ? '' : 's'}`}
              ><Icon name="blocked" size={12} />Blocked</span
            >{/if}
          {#if t.progress}<span class="tag" title={`${t.progress.done} of ${t.progress.total} subtasks done`}
              ><Icon name="subtasks" size={12} />{t.progress.done}/{t.progress.total}</span
            >{/if}
          {#each t.labels.slice(0, 2) as l}<span class="tag">#{l}</span>{/each}
          {#if t.priority !== 'none'}<span class="prio {t.priority}"
              >{t.priority[0].toUpperCase() + t.priority.slice(1)}</span
            >{/if}
          {#if t.due !== undefined}<span class="due" class:late={overdue(t.due, done)}
              >{shortDate(t.due)}</span
            >{/if}
          <select
            class="status"
            aria-label={`Status of ${t.key}`}
            value={t.status}
            disabled={!canEdit}
            onchange={(e) => setStatus(t, e.currentTarget.value)}
            >{#each columns as c}<option value={c._id}>{c.name}</option>{/each}</select
          >
          <span class="who"
            >{#each t.assignees.slice(0, 3) as user (user)}{@const who = person(user)}{#if who}<Avatar
                  name={who.name}
                  color={who.color}
                  size={20}
                />{/if}{/each}</span
          >
        </div>{/each}
    </section>{:else}{#if complete}<p class="muted empty">No tasks match this view.</p>{/if}{/each}
  {#if rows > drawn || total > loaded}<LoadMore
      step={`${drawn} ${loaded}`}
      more={() => (rows > drawn ? (drawn += ROWS) : more())}
      >{#if total > loaded}{loaded} of {total} loaded{/if}</LoadMore
    >{/if}
</div>

<style>
  .task-list {
    flex: 1;
    overflow: auto;
    padding: 12px 20px 80px;
  }
  section {
    margin-bottom: 16px;
  }
  h3 {
    font-size: 12px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--muted);
    margin: 0 0 4px;
    padding: 0 8px;
  }
  .row {
    /* Off screen, a row costs no layout or paint. */
    content-visibility: auto;
    contain-intrinsic-size: auto 38px;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 7px 8px;
    border-radius: 8px;
    font-size: 14px;
    cursor: pointer;
    border: 1px solid transparent;
  }
  .row:hover,
  .row.peeked {
    background: var(--hover);
  }
  .row.selected {
    border-color: var(--accent);
  }
  .row.closed .title {
    color: var(--muted);
    text-decoration: line-through;
  }
  .key {
    font-family: var(--font-mono);
    font-size: 11.5px;
    color: var(--faint);
    width: 60px;
    flex-shrink: 0;
  }
  .title {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .tag,
  .due,
  .prio {
    font-size: 12px;
    color: var(--muted);
    white-space: nowrap;
  }
  .prio.urgent,
  .prio.high {
    color: var(--danger, #c0392b);
  }
  .status {
    font-size: 12px;
    max-width: 130px;
  }
  .tag {
    display: inline-flex;
    align-items: center;
    gap: 3px;
  }
  .blocked {
    color: var(--warn);
  }
  .late {
    color: var(--danger, #c0392b);
  }
  .who {
    display: flex;
    justify-content: flex-end;
    gap: 2px;
    min-width: 20px;
    flex-shrink: 0;
  }
  .empty {
    padding: 24px 8px;
  }
</style>
