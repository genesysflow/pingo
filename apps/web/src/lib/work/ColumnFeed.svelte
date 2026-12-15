<script lang="ts">
  // One live subscription per board column (docs/WORK_PLAN.md §4.1): a move reruns only the two columns
  // it touches. Renders nothing; the board reads the result through `data`.
  import { api, useQuery, type ColumnCards } from '../data';

  let { board, status, data = $bindable() }: { board: string; status: string; data?: ColumnCards } = $props();
  const column = useQuery(api.tasks.column, () => ({ board, status }));
  $effect(() => {
    data = column.data;
  });
</script>
