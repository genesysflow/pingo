<script lang="ts">
  import { tick, type ComponentProps } from 'svelte';
  import {
    api,
    errorMessage,
    useQuery,
    useAuth,
    useMutation,
    type RoomSummary,
    type SpaceSummary,
  } from '../data';
  import Icon from './Icon.svelte';
  import Modal from './Modal.svelte';
  import { hasWork } from '../server.svelte';
  import { workNav } from '../work/ui.svelte';

  let {
    space,
    rooms,
    currentRoom,
    spaces,
    close,
    navigate,
    openMessage,
    action,
  }: {
    space: string;
    rooms: RoomSummary[];
    currentRoom?: { _id: string; name: string; calendar?: boolean };
    spaces: SpaceSummary[];
    close: () => void;
    navigate: (room: string, space?: string) => void;
    openMessage: (room: string, root: string, id: string) => void;
    action: (name: string) => void;
  } = $props();

  const auth = useAuth();
  const categories = [
    'All',
    'Messages',
    'Docs',
    'Tasks',
    'Boards',
    'Calls',
    'Rooms',
    'People',
    'Actions',
  ] as const;
  type Category = (typeof categories)[number];
  type Result = {
    title: string;
    detail: string;
    icon: ComponentProps<typeof Icon>['name'];
    run: () => void | Promise<void>;
  };
  const filters = $derived(
    categories.filter((c) => {
      if (c === 'Calls') return hasWork() && currentRoom?.calendar !== undefined;
      return hasWork() || !['Docs', 'Tasks', 'Boards'].includes(c);
    }),
  );
  let input: HTMLInputElement;
  let list: HTMLDivElement;
  let text = $state(''),
    selected = $state(0),
    error = $state('');
  let category = $state<Category>('All');
  const term = $derived(
    text
      .trim()
      .replace(/^search\s+/i, '')
      .trim(),
  );
  const needle = $derived(term.toLowerCase());
  const query = $derived(
    term.length >= 2 && ['All', 'Messages', 'Tasks', 'Docs', 'Calls'].includes(category)
      ? { space, text: term }
      : null,
  );
  const members = useQuery(api.spaces.members, () => ({ space }));
  const boards = useQuery(api.boards.list, () => (hasWork() ? { space } : 'skip'));
  const pages = useQuery(api.pages.tree, () =>
    hasWork() && category === 'Docs' && !query ? { space } : 'skip',
  );
  const assigned = useQuery(api.tasks.mine, () => (hasWork() && category === 'Tasks' && !term ? {} : 'skip'));
  const everything = useQuery(api.search.all, () => (query && hasWork() ? query : 'skip'));
  const messagesOnly = useQuery(api.messages.search, () => (query && !hasWork() ? query : 'skip'));
  const openDm = useMutation(api.dms.open),
    createPage = useMutation(api.pages.create);
  const remote = $derived(hasWork() ? everything : messagesOnly);
  const source = $derived.by(() => {
    if (query) return remote;
    if (category === 'Docs') return pages;
    if (category === 'Boards') return boards;
    if (category === 'People') return members;
    if (category === 'Tasks' && !term) return assigned;
  });
  const loading = $derived(source?.isLoading);
  const failure = $derived(source?.error);
  const found = $derived(query && hasWork() ? everything.data : undefined);
  const roomLabel = (id?: string) => {
    const room = rooms.find((r) => r._id === id);
    return room ? '#' + room.name : '';
  };
  const format = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  function excerpt(body: string) {
    const line = body.replace(/\s+/g, ' ');
    const start = Math.max(0, line.toLowerCase().indexOf(needle) - 24);
    return (start ? '…' : '') + line.slice(start, start + 140);
  }
  const results = $derived.by(() => {
    const rows: Result[] = [];
    const rank = (r: Result) =>
      r.title.toLowerCase() === needle ? 0 : r.title.toLowerCase().startsWith(needle) ? 1 : 2;
    const byMatch = (a: Result, b: Result) => rank(a) - rank(b);
    // A broad search leaves room for each kind of result. Filters show the full matching set.
    function add(group: Category, items: Result[], limit = 4, local = false) {
      if (category !== 'All' && category !== group) return;
      if (local) {
        const match =
          group === 'Rooms'
            ? needle.replace(/^#/, '')
            : group === 'People'
              ? needle.replace(/^@/, '')
              : needle;
        items = items.filter((r) => r.title.toLowerCase().includes(match));
      }
      if (needle) items.sort(byMatch);
      rows.push(...(category === 'All' ? items.slice(0, limit) : items));
    }
    const here = currentRoom;
    const myWork: Result = {
      title: 'My work',
      detail: 'Tasks assigned to me',
      icon: 'task',
      run: () => action('mywork'),
    };
    const actions: Result[] = [
      { title: 'Inbox', detail: 'Mentions, replies and updates', icon: 'inbox', run: () => action('inbox') },
      ...(hasWork()
        ? [
            myWork,
            {
              title: 'New page',
              detail: 'Docs',
              icon: 'page' as const,
              run: async () => action('page:' + (await createPage({ space, title: '' }))),
            },
          ]
        : []),
      ...(
        [
          ['Start a call', 'call', 'headphones'],
          ['Share screen', 'share', 'share'],
          ['Toggle mute', 'mute', 'mic'],
          ['Set status', 'status', 'smile'],
          ['Change theme', 'theme', 'sun'],
          ['Sound check', 'sound', 'audio'],
          ['Keyboard shortcuts', 'shortcuts', 'keyboard'],
        ] as const
      ).map(([title, name, icon]) => ({ title, detail: 'Action', icon, run: () => action(name) })),
    ];
    if (hasWork() && here?.calendar) {
      actions.splice(
        2,
        0,
        {
          title: 'Calendar',
          detail: 'Calls in #' + here.name,
          icon: 'calendar',
          run: () => workNav.go({ kind: 'calendar', room: here._id }),
        },
        {
          title: 'Room docs',
          detail: '#' + here.name,
          icon: 'page',
          run: () => workNav.go({ kind: 'docs', room: here._id }),
        },
        {
          title: 'Room board',
          detail: '#' + here.name,
          icon: 'board',
          run: () => workNav.go({ kind: 'board', room: here._id }),
        },
      );
    }
    if (!term) add('Actions', actions, 5);
    add(
      'Rooms',
      [
        ...rooms.map((r) => ({
          title: r.name,
          detail: r.kind === 'lounge' ? 'Lounge' : r.private ? 'Private room' : 'Room',
          icon: r.kind === 'lounge' ? ('radio' as const) : r.private ? ('lock' as const) : ('hash' as const),
          run: () => navigate(r._id),
        })),
        ...spaces.map((s) => ({
          title: s.name,
          detail: 'Space',
          icon: 'compass' as const,
          run: () => navigate('', s._id),
        })),
      ],
      term ? 4 : 3,
      true,
    );
    if (term || category === 'People')
      add(
        'People',
        (members.data ?? [])
          .filter((m) => m.user !== auth.userId)
          .map((p) => ({
            title: p.name,
            detail: 'Direct message',
            icon: 'users',
            run: async () => navigate(await openDm({ user: p.user })),
          })),
        3,
        true,
      );
    if (term || category === 'Boards')
      add(
        'Boards',
        (boards.data ?? []).map((b) => ({
          title: b.name || 'Untitled board',
          detail: ['Board', roomLabel(b.room)].filter(Boolean).join(' · '),
          icon: 'board',
          run: () => workNav.go({ kind: 'board', id: b._id, room: b.room }),
        })),
        4,
        true,
      );
    if (term) add('Actions', actions, 3, true);
    if (!term && category === 'Tasks') rows.push(myWork);
    if (category === 'Calls' && !term) {
      add(
        'Calls',
        rooms
          .filter((r) => r.kind === 'chat' || r.kind === 'stage')
          .map((r) => ({
            title: '#' + r.name,
            detail: 'Room calendar',
            icon: 'calendar',
            run: () => workNav.go({ kind: 'calendar', room: r._id }),
          })),
      );
    }
    const hits =
      category === 'Tasks' && !term ? assigned.data?.filter((t) => t.space === space) : found?.tasks;
    const tasks: Result[] = (hits ?? []).map((t) => ({
      title: t.key + ' ' + t.title,
      detail: 'Task · ' + t.boardName + ' · ' + t.statusName,
      icon: 'task',
      run: () => action('task:' + t._id),
    }));
    const docs: Result[] = [];
    for (const { page, snippet } of found?.pages ?? []) {
      if (page.task) {
        if (!found?.tasks.some((t) => t._id === page.task))
          tasks.push({
            title: page.title || 'Untitled',
            detail: 'Task description · ' + excerpt(snippet),
            icon: 'task',
            run: () => action('task:' + page.task),
          });
      } else
        docs.push({
          title: page.title || 'Untitled',
          detail: ['Doc', roomLabel(page.room), excerpt(snippet)].filter(Boolean).join(' · '),
          icon: 'page',
          run: () => action('page:' + page._id),
        });
    }
    add('Tasks', tasks);
    add('Docs', docs);
    if (category === 'Docs' && !query)
      add(
        'Docs',
        (pages.data ?? [])
          .filter((p) => !p.task)
          .map((p) => ({
            title: p.title || 'Untitled',
            detail: roomLabel(p.room) || 'Doc',
            icon: 'page',
            run: () => action('page:' + p._id),
          })),
        4,
        true,
      );
    add(
      'Calls',
      (found?.calls ?? []).map((c) => ({
        title: c.title,
        detail: 'Call · ' + roomLabel(c.room) + ' · ' + format.format(c.start),
        icon: 'calendar',
        run: () => workNav.go({ kind: 'calendar', room: c.room, focus: { id: c.id, start: c.start } }),
      })),
    );
    const messages = hasWork() ? found?.messages : query ? messagesOnly.data : [];
    add(
      'Messages',
      (messages ?? []).map((m) => ({
        title: excerpt(m.body),
        detail: [roomLabel(m.room), m.author.name, format.format(m._creationTime)]
          .filter(Boolean)
          .join(' · '),
        icon: 'thread',
        run: () => openMessage(m.room, m.threadRoot ?? m._id, m._id),
      })),
      6,
    );
    if (needle) rows.sort(byMatch);
    return rows;
  });
  const active = $derived(Math.min(selected, Math.max(0, results.length - 1)));
  function reset() {
    selected = 0;
    error = '';
    list.scrollTop = 0;
  }
  function filter(c: Category) {
    category = c;
    reset();
    input.focus();
  }
  async function run(i: number) {
    const entry = results[i];
    if (!entry) return;
    try {
      await entry.run();
      close();
    } catch (e) {
      error = errorMessage(e);
    }
  }
  function keydown(e: KeyboardEvent) {
    if (e.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      selected = (active + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % Math.max(results.length, 1);
      void tick().then(() =>
        document.getElementById('command-' + active)?.scrollIntoView({ block: 'nearest' }),
      );
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      void run(active);
    }
  }
</script>

{#snippet highlight(value: string)}
  {@const at = needle ? value.toLowerCase().indexOf(needle) : -1}
  {#if at < 0}{value}{:else}{value.slice(0, at)}<mark>{value.slice(at, at + needle.length)}</mark
    >{value.slice(at + needle.length)}{/if}
{/snippet}

<Modal title="Search" {close} top wide>
  <div class="palette-search">
    <Icon name="search" size={21} /><input
      bind:this={input}
      aria-label="Search workspace"
      placeholder={category === 'All'
        ? 'Search or type a command…'
        : 'Search ' + category.toLowerCase() + '…'}
      bind:value={text}
      oninput={reset}
      onkeydown={keydown}
      role="combobox"
      aria-expanded="true"
      aria-controls="command-results"
      aria-activedescendant={results.length ? 'command-' + active : undefined}
      autocomplete="off"
    />
    {#if text}<button
        class="icon-button"
        aria-label="Clear search"
        onclick={() => {
          text = '';
          filter(category);
        }}><Icon name="close" size={15} /></button
      >{/if}
  </div>
  <div class="filters" role="group" aria-label="Search filters">
    {#each filters as c}<button aria-pressed={category === c} onclick={() => filter(c)}>{c}</button>{/each}
  </div>
  {#if error || failure}<p class="error" role="alert">{error || errorMessage(failure)}</p>{/if}
  <div class="palette-section-label" role="status">
    {loading
      ? 'Searching…'
      : term
        ? results.length + ' ' + (results.length === 1 ? 'result' : 'results')
        : category === 'All'
          ? 'Jump to'
          : category}
  </div>
  <div
    bind:this={list}
    class="command-results"
    id="command-results"
    role="listbox"
    aria-label="Search results"
  >
    {#each results as r, i}
      <button
        id={'command-' + i}
        role="option"
        tabindex="-1"
        aria-label={r.title + ' ' + r.detail}
        aria-selected={active === i}
        class:chosen={active === i}
        onclick={() => run(i)}
        onpointermove={() => (selected = i)}
      >
        <span class="command-icon"><Icon name={r.icon} /></span>
        <span><strong>{@render highlight(r.title)}</strong><small>{@render highlight(r.detail)}</small></span>
        {#if active === i}<Icon name="enter" size={16} />{/if}
      </button>
    {/each}
  </div>
  {#if !loading && !failure && !results.length}
    <div class="search-empty">
      {#if term.length < 2 && ['Messages', 'Tasks', 'Calls', 'All'].includes(category)}Type at least two
        characters to search.
      {:else if !term}No {category.toLowerCase()} here yet.
      {:else}No matches for “{term}”. {#if category !== 'All'}<button onclick={() => filter('All')}
            >Search all</button
          >{:else}Try a shorter phrase.{/if}{/if}
    </div>
  {/if}
  <div class="palette-footer">
    <span><kbd>↑</kbd><kbd>↓</kbd> move</span><span><kbd>↵</kbd> open</span><span><kbd>esc</kbd> close</span>
  </div>
</Modal>

<style>
  mark {
    color: var(--accent-text);
    background: var(--tint);
    font-weight: 650;
    border-radius: 2px;
  }
  .palette-search input {
    padding-inline: 8px;
    min-width: 0;
  }
  .filters {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin: 0 0 16px;
  }
  .filters button {
    font-size: 13px;
    font-weight: 500;
    padding: 6px 10px;
    color: var(--muted);
    border-radius: 8px;
  }
  .filters button:hover {
    background: var(--hover);
    color: var(--text);
  }
  .filters button[aria-pressed='true'] {
    color: var(--accent-text);
    background: var(--tint);
    font-weight: 600;
  }
  .command-results {
    max-height: min(410px, 48dvh);
  }
  .command-results button {
    text-align: left;
  }
  .command-results small {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .search-empty {
    overflow-wrap: anywhere;
  }
  .search-empty button {
    color: var(--accent-text);
    font-weight: 600;
  }
  @media (max-width: 540px) {
    .filters button {
      padding: 9px 8px;
    }
  }
</style>
