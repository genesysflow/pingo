<script lang="ts">
  import { onDestroy } from 'svelte';
  import { api, useQuery, useMutation, errorMessage } from '../data';
  import { createReadObserver } from '../logic/read-messages';
  import Icon from './Icon.svelte';
  import Message from './Message.svelte';
  import Composer from './Composer.svelte';
  let {
    root,
    space,
    close,
    match,
  }: { root: string; space: string; close: () => void; match?: string | null } = $props();
  function reveal(node: HTMLElement, active: boolean) {
    const update = (show: boolean) => {
      if (show) node.scrollIntoView({ block: 'nearest' });
    };
    update(active);
    return { update };
  }
  const thread = useQuery(api.messages.thread, () => ({ root }));
  const markSeen = useMutation(api.inbox.markRead);
  const reads = createReadObserver((messages) => markSeen({ messages }));
  onDestroy(() => reads.destroy());
</script>

<aside class="right-panel thread-panel" aria-label="Thread">
  <div class="panel-heading">
    <div>
      <Icon name="thread" />
      <h2>Thread</h2>
    </div>
    <button class="icon-button" onclick={close} aria-label="Close thread"><Icon name="close" /></button>
  </div>
  <div class="thread-messages">
    {#if thread.data}{#key root}<div
          class:match={match === root}
          use:reveal={match === root}
          use:reads.observe={thread.data.root._id}
        >
          <Message message={thread.data.root} narrow />
        </div>{/key}
      <div class="day-separator"><span>{thread.data.replies.length} replies</span></div>
      {#each thread.data.replies as message (message._id)}<div
          class:match={match === message._id}
          use:reveal={match === message._id}
          use:reads.observe={message._id}
        >
          <Message {message} narrow />
        </div>{/each}{:else if thread.error}<p class="error">{errorMessage(thread.error)}</p>{/if}
  </div>
  {#if thread.data}{#key root}<Composer
        room={thread.data.root.room}
        name="thread"
        {space}
        threadRoot={root}
      />{/key}{/if}
</aside>

<style>
  .match {
    background: var(--tint);
    box-shadow: inset 3px 0 var(--accent);
  }
</style>
