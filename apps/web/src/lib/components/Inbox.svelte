<script lang="ts">
  import { api, useQuery, useMutation, errorMessage, isDemo, type InboxItem, type NoticeView } from '../data';
  import { hasWork } from '../server.svelte';
  import { formatTime } from '../logic/chat';
  import Avatar from './Avatar.svelte';
  import Markdown from './Markdown.svelte';
  import Icon from './Icon.svelte';
  let {
    open,
    openTask,
    openPage,
  }: {
    open: (room: string, thread?: string) => void;
    /** Task comments open the task's peek: its discussion room has no place of its own in the app. */
    openTask: (task: string) => void;
    openPage: (space: string, page: string) => void;
  } = $props();
  // The count always included task comments, so the list does too. Servers without work have no notices.
  const items = useQuery(api.inbox.list, () => ({ includeWork: true })),
    notices = useQuery(api.notices.list, () => (hasWork() ? { includeUnblocked: true } : 'skip')),
    feedCount = useQuery(api.inbox.feedCount, () => (hasWork() ? { includeUnblocked: true } : 'skip')),
    messageCount = useQuery(api.inbox.count, () => (hasWork() ? 'skip' : {})),
    done = useMutation(api.inbox.markDone),
    allDone = useMutation(api.inbox.markAllDone),
    noticeDone = useMutation(api.notices.done),
    noticesDone = useMutation(api.notices.doneAll);
  const count = $derived(hasWork() ? feedCount.data : messageCount.data);
  type Entry = { key: string; at: number } & (
    { item: InboxItem; notice?: undefined } | { notice: NoticeView; item?: undefined }
  );
  let filter = $state('All'),
    selected = $state(0),
    error = $state('');
  const entries = $derived(
    [
      ...(items.data ?? []).map((item): Entry => ({ key: item._id, at: item.message._creationTime, item })),
      ...(notices.data ?? []).map((notice): Entry => ({ key: notice._id, at: notice.at, notice })),
    ].sort((a, b) => b.at - a.at),
  );
  const filtered = $derived(
    entries.filter(({ item: i, notice: n }) =>
      filter === 'All'
        ? true
        : filter === 'Work'
          ? !!n || !!i?.task
          : filter === 'Mentions'
            ? i?.kind === 'mention' || n?.kind === 'mentionedInPage'
            : filter === 'Replies'
              ? i?.kind === 'reply'
              : i?.kind === 'dm',
    ),
  );
  function jump(e: Entry) {
    if (e.notice?.task) openTask(e.notice.task._id);
    else if (e.notice?.page?.task) openTask(e.notice.page.task);
    else if (e.notice?.page) openPage(e.notice.space._id, e.notice.page._id);
    else if (e.item?.task) openTask(e.item.task._id);
    else if (e.item) open(e.item.message.room, e.item.message.threadRoot);
  }
  const finish = (e: Entry) =>
    (e.notice ? noticeDone({ notice: e.notice._id }) : done({ item: e.item!._id })).catch(
      (err) => (error = errorMessage(err)),
    );
  const noticeLabel = {
    assigned: 'Assigned to you',
    dueSoon: 'Due soon',
    mentionedInPage: 'Page mention',
    unblocked: 'Unblocked',
  };
  const dueText = (due?: number) =>
    due
      ? new Date(due).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })
      : 'soon';
  function keydown(e: KeyboardEvent) {
    if (
      e.target instanceof HTMLInputElement ||
      e.target instanceof HTMLTextAreaElement ||
      document.querySelector('[role="dialog"]')
    )
      return;
    if (['j', 'k'].includes(e.key)) {
      e.preventDefault();
      selected = Math.max(0, Math.min(filtered.length - 1, selected + (e.key === 'j' ? 1 : -1)));
      document.getElementById(`inbox-${selected}`)?.focus();
    }
    if (e.key === 'e' && filtered[selected]) void finish(filtered[selected]);
  }
</script>

<svelte:window onkeydown={keydown} />
<div class="inbox-view">
  <div class="inbox-filters">
    <div role="tablist" aria-label="Inbox filter">
      {#each ['All', 'Mentions', 'Replies', 'Direct messages', ...(hasWork() ? ['Work'] : [])] as f}<button
          class:active={filter === f}
          role="tab"
          aria-selected={filter === f}
          onclick={() => {
            filter = f;
            selected = 0;
          }}
          >{f}{#if f === 'All' && count}<span>{count}</span>{/if}</button
        >{/each}
    </div>
    <button
      class="text-button"
      disabled={!count}
      onclick={() =>
        Promise.all([allDone(), hasWork() ? noticesDone() : null]).catch((e) => (error = errorMessage(e)))}
      ><Icon name="checkAll" size={16} />Mark all done</button
    >
  </div>
  {#if error || items.error}<p class="error" role="alert">{error || errorMessage(items.error)}</p>{/if}
  <div class="inbox-feed">
    {#each filtered as entry, i (entry.key)}{#if entry.notice}{@const n = entry.notice}
        <article class="inbox-card notice" class:selected={selected === i}>
          <div class="inbox-card-top">
            <span class="inbox-kind {n.kind}"
              ><Icon name={n.page ? 'page' : n.kind === 'dueSoon' ? 'bell' : 'task'} size={13} />{noticeLabel[
                n.kind
              ]}</span
            ><span
              >{n.space.name} · {n.task ? `${n.task.key} ${n.task.title}` : (n.page?.title ?? '')}<time
                >{formatTime(n.at)}</time
              ></span
            >
          </div>
          <div class="inbox-card-body">
            {#if n.actor}<Avatar
                url={n.actor.avatarUrl}
                name={n.actor.name}
                color={n.actor.color}
                size={38}
              />{/if}
            <p>
              {#if n.kind === 'assigned'}<strong>{n.actor?.name ?? 'Someone'}</strong> assigned you
                <strong>{n.task?.key}</strong>
                {n.task?.title}
              {:else if n.kind === 'dueSoon'}<strong>{n.task?.key}</strong>
                {n.task?.title} is due
                {dueText(n.due)}
              {:else if n.kind === 'unblocked'}<strong>{n.task?.key}</strong>
                {n.task?.title} is no longer blocked
              {:else}<strong>{n.actor?.name ?? 'Someone'}</strong> mentioned you in
                <strong>{n.page?.icon ?? '📄'} {n.page?.title || 'Untitled'}</strong>{/if}
            </p>
          </div>
          <div class="inbox-card-actions">
            <button
              class="text-button"
              id={`inbox-${i}`}
              onfocus={() => (selected = i)}
              onclick={() => jump(entry)}
              >{n.page && !n.page.task ? 'Open page' : 'Open task'}<Icon
                name="arrowRight"
                size={14}
              /></button
            ><button class="button small" onclick={() => finish(entry)}
              ><Icon name="check" size={14} />Done</button
            >
          </div>
        </article>{:else}{@const item = entry.item!}
        <article class="inbox-card" class:selected={selected === i}>
          <div class="inbox-card-top">
            <span class="inbox-kind {item.kind}"
              ><Icon
                name={item.task
                  ? 'task'
                  : item.kind === 'mention'
                    ? 'bell'
                    : item.kind === 'reply'
                      ? 'thread'
                      : 'mail'}
                size={13}
              />{item.task
                ? 'Task comment'
                : item.kind === 'mention'
                  ? 'Mention'
                  : item.kind === 'reply'
                    ? 'Thread reply'
                    : 'Direct message'}</span
            ><span
              >{item.task
                ? `${item.space?.name ?? ''} · ${item.task.key} ${item.task.title}`
                : item.room.kind === 'dm'
                  ? item.message.author.name
                  : `${item.space?.name ?? ''} · #${item.room.name}`}<time
                >{formatTime(item.message._creationTime)}</time
              ></span
            >
          </div>
          <div class="inbox-card-body">
            <Avatar
              url={item.message.author.avatarUrl}
              name={item.message.author.name}
              color={item.message.author.color}
              size={38}
            />
            <div>
              <strong>{item.message.author.name}</strong><Markdown
                text={item.message.body}
              />{#if item.message.attachments.length}<span class="attachment-label"
                  ><Icon name="attach" size={13} />{item.message.attachments[0].name}</span
                >{/if}
            </div>
          </div>
          <div class="inbox-card-actions">
            <button
              class="text-button"
              id={`inbox-${i}`}
              onfocus={() => (selected = i)}
              onclick={() => jump(entry)}
              >{item.task ? 'Open task' : item.kind === 'reply' ? 'Open thread' : 'Open'}<Icon
                name="arrowRight"
                size={14}
              /></button
            ><button class="button small" onclick={() => finish(entry)}
              ><Icon name="check" size={14} />Done</button
            >
          </div>
        </article>{/if}{/each}
    {#if !filtered.length}<div class="empty-state">
        <h2>{filter === 'All' ? 'You’re all caught up' : 'Nothing here'}</h2>
        <p>
          {filter === 'All'
            ? hasWork()
              ? 'Mentions, thread replies, direct messages, your tasks and page mentions land here.'
              : 'Mentions, thread replies, direct messages and comments on your tasks land here.'
            : `No ${filter.toLowerCase()} to review.`}
        </p>
        <button class="button" onclick={() => open(isDemo ? 'design' : '')}>Back to rooms</button>
      </div>{/if}
  </div>
  {#if filtered.length}<div class="inbox-footer">
      <span><kbd>j</kbd><kbd>k</kbd> move · <kbd>e</kbd> done</span>
    </div>{/if}
</div>
