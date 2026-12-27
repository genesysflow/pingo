<script lang="ts">
  // One live subscription per board column: a move reruns only the two columns
  // it touches. Renders nothing; the board gets each result through `onData`.
  import { untrack } from 'svelte';
  import { api, useQuery, type ColumnCards } from '../data';
  import { reuseCards } from './cards';

  let {
    board,
    status,
    limit,
    onData,
  }: { board: string; status: string; limit: number; onData: (data: ColumnCards | undefined) => void } =
    $props();
  const column = useQuery(api.tasks.column, () => ({ board, status, limit }), { keepPreviousData: true });
  let last: ColumnCards | undefined;
  $effect(() => {
    const next = column.data;
    last = next && reuseCards(last, next);
    untrack(() => onData(last));
  });
</script>
