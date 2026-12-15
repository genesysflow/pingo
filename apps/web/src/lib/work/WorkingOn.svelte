<script lang="ts">
  // A member's tasks in progress, for the Members panel. Loads only when someone opens it.
  import { api, useQuery } from '../data';
  import { workUi } from './ui.svelte';
  let { space, user, name }: { space: string; user: string; name: string } = $props();
  const tasks = useQuery(api.tasks.workingOn, () => ({ space, user }));
</script>

<div class="working-on" role="group" aria-label={`${name} is working on`}>
  {#if tasks.data?.length}<span class="label">Working on</span>
    {#each tasks.data as t (t._id)}<button class="work-chip" onclick={() => (workUi.peek = t._id)}
        ><span class="work-chip-key">{t.key}</span><span class="work-chip-title">{t.title}</span></button
      >{/each}
  {:else if tasks.data}<span class="label muted">Nothing in progress</span>{/if}
</div>

<style>
  .working-on {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
    padding: 2px 12px 10px 52px;
  }
  .label {
    font-size: 12px;
    color: var(--muted);
  }
  .working-on :global(.work-chip) {
    margin: 0;
  }
</style>
