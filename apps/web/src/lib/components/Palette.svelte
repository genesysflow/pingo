<script lang="ts">
  import { errorMessage } from '../data/errors';
  import { tick } from 'svelte';
  import { api, useQuery, useAuth, useMutation, type RoomSummary, type SpaceSummary } from '../data';
  import Icon from './Icon.svelte';
  import Modal from './Modal.svelte';
  import { hasWork } from '../server.svelte';
  const auth = useAuth();
  let {
    space,
    rooms,
    spaces,
    close,
    navigate,
    action,
  }: {
    space: string;
    rooms: RoomSummary[];
    spaces: SpaceSummary[];
    close: () => void;
    navigate: (room: string, space?: string) => void;
    action: (name: string) => void;
  } = $props();
  let text = $state(''),
    selected = $state(0),
    error = $state('');
  const query = $derived(text.trim().length > 1 ? { space, text: text.replace(/^search\s+/i, '') } : null);
  // One round trip for messages, tasks and pages where the server has work; messages alone elsewhere.
  const members = useQuery(api.spaces.members, () => ({ space })),
    everything = useQuery(api.search.all, () => (query && hasWork() ? query : 'skip')),
    messagesOnly = useQuery(api.messages.search, () => (query && !hasWork() ? query : 'skip')),
    openDm = useMutation(api.dms.open),
    createPage = useMutation(api.pages.create);
  const found = $derived(
    hasWork()
      ? (everything.data ?? { messages: [], tasks: [], pages: [] })
      : { messages: messagesOnly.data ?? [], tasks: [], pages: [] },
  );
  const entries = $derived(
    [
      ...rooms.map((r) => ({
        title: r.name,
        detail: r.kind === 'lounge' ? 'Lounge' : 'Room',
        icon: r.kind === 'lounge' ? ('radio' as const) : ('hash' as const),
        run: () => navigate(r._id),
      })),
      ...spaces.map((s) => ({
        title: s.name,
        detail: 'Space',
        icon: 'compass' as const,
        run: () => {
          navigate('', s._id);
        },
      })),
      ...(members.data ?? [])
        .filter((m) => m.user !== auth.userId)
        .map((p) => ({
          title: p.name,
          detail: 'Direct message',
          icon: 'users' as const,
          run: async () => navigate(await openDm({ user: p.user })),
        })),
      ...[
        { title: 'Start a call', action: 'call', icon: 'headphones' as const },
        { title: 'Share screen', action: 'share', icon: 'share' as const },
        { title: 'Toggle mute', action: 'mute', icon: 'mic' as const },
        { title: 'Set status', action: 'status', icon: 'smile' as const },
        { title: 'Change theme', action: 'theme', icon: 'sun' as const },
        { title: 'Sound check', action: 'sound', icon: 'audio' as const },
        { title: 'Inbox', action: 'inbox', icon: 'inbox' as const },
        { title: 'Keyboard shortcuts', action: 'shortcuts', icon: 'keyboard' as const },
        ...(hasWork() ? [{ title: 'My work', action: 'mywork', icon: 'task' as const }] : []),
      ].map((a) => ({ title: a.title, detail: 'Action', icon: a.icon, run: () => action(a.action) })),
      ...(hasWork()
        ? [
            {
              title: 'New page',
              detail: 'Action',
              icon: 'page' as const,
              run: async () => action(`page:${await createPage({ space, title: '' })}`),
            },
          ]
        : []),
    ].filter((e) => e.title.toLowerCase().includes(text.toLowerCase())),
  );
  const results = $derived([
    ...entries.slice(0, text ? 15 : 8),
    ...found.tasks.slice(0, 6).map((t) => ({
      title: `${t.key} ${t.title}`,
      detail: `${t.boardName} · ${t.statusName}`,
      icon: 'task' as const,
      run: () => action(`task:${t._id}`),
    })),
    // A task's description matches as its task: skipped when the task is listed already.
    ...found.pages
      .filter((p) => !p.page.task || !found.tasks.slice(0, 6).some((t) => t._id === p.page.task))
      .slice(0, 6)
      .map((p) => {
        const task = p.page.task;
        return task
          ? {
              title: p.page.title || 'Untitled',
              detail: 'Task description',
              icon: 'task' as const,
              run: () => action(`task:${task}`),
            }
          : {
              title: p.page.title || 'Untitled',
              detail: 'Page',
              icon: 'page' as const,
              run: () => action(`page:${p.page._id}`),
            };
      }),
    ...found.messages.slice(0, 8).map((m) => ({
      title: m.body.slice(0, 100),
      detail: `${m.author.name} · message`,
      icon: 'thread' as const,
      run: () => navigate(m.room),
    })),
  ]);
  async function run(i: number) {
    const entry = results[i];
    if (entry) {
      try {
        await entry.run();
        close();
      } catch (e) {
        error = errorMessage(e);
      }
    }
  }
  function keydown(e: KeyboardEvent) {
    if (['ArrowDown', 'ArrowUp'].includes(e.key)) {
      e.preventDefault();
      selected = (selected + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % Math.max(results.length, 1);
      void tick().then(() =>
        document.getElementById(`command-${selected}`)?.scrollIntoView({ block: 'nearest' }),
      );
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      void run(selected);
    }
  }
</script>

<Modal title="Search" {close} top>
  <div class="palette-search">
    <Icon name="search" size={22} /><input
      aria-label={hasWork()
        ? 'Search commands, rooms, people, messages, tasks and pages'
        : 'Search commands, rooms, people and messages'}
      placeholder={hasWork() ? 'Rooms, people, tasks, pages, messages…' : 'Rooms, people, messages, actions…'}
      bind:value={text}
      oninput={() => (selected = 0)}
      onkeydown={keydown}
      role="combobox"
      aria-expanded="true"
      aria-controls="command-results"
      aria-activedescendant={`command-${selected}`}
      autocomplete="off"
    /><kbd>esc</kbd>
  </div>
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  <div class="palette-section-label">{text ? 'Results' : 'Jump to'}</div>
  <div class="command-results" id="command-results" role="listbox">
    {#each results as r, i}<button
        id={`command-${i}`}
        role="option"
        aria-selected={selected === i}
        class:chosen={selected === i}
        onclick={() => run(i)}
        onpointermove={() => (selected = i)}
        ><span class="command-icon"><Icon name={r.icon} /></span><span
          ><strong>{r.title}</strong><small>{r.detail}</small></span
        >{#if selected === i}<Icon name="enter" size={16} />{/if}</button
      >{/each}{#if !results.length}<p class="search-empty">No matches.</p>{/if}
  </div>
  <div class="palette-footer">
    <span><kbd>↑</kbd><kbd>↓</kbd> move</span><span><kbd>↵</kbd> open</span><span><kbd>esc</kbd> close</span>
  </div>
</Modal>
