<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { api, errorMessage, useMutation, useQuery } from '../data';
  import type { Plain } from '../data/api';
  import type { CallInfo, RoomInfo } from '../rxferrix/dataModel';
  import Icon from '../components/Icon.svelte';
  import Modal from '../components/Modal.svelte';
  import { workNav } from './ui.svelte';

  type Call = Plain<CallInfo>;
  let { room, focus }: { room: Plain<RoomInfo>; focus?: { id: string; start: number } } = $props();
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const time = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
  const date = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const pad = (n: number) => String(n).padStart(2, '0');
  const dayKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const clock = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const end = (c: Call) => c.start + c.minutes * 60000;
  // Calendar days can be shorter or longer than 24 hours at a daylight saving transition.
  const shift = (d: Date, days: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + days);
  const first = (d: Date, offset = 0) => new Date(d.getFullYear(), d.getMonth() + offset, 1);
  let now = $state(Date.now());
  onMount(() => {
    const timer = setInterval(() => (now = Date.now()), 15000);
    return () => clearInterval(timer);
  });
  const initial = untrack(() => (focus ? new Date(focus.start) : null));
  let month = $state(first(initial ?? new Date()));
  let selected = $state<Date | null>(initial && shift(initial, 0));
  function reveal(node: HTMLElement, id: string) {
    if (id === focus?.id) node.scrollIntoView({ block: 'nearest' });
  }
  const today = $derived(dayKey(new Date(now)));
  const next = $derived(first(month, 1));
  const calls = useQuery(api.calendar.list, () => ({ room: room._id, from: +month, until: +next }));
  const save = useMutation(api.calendar.save),
    cancel = useMutation(api.calendar.cancel);
  const days = $derived(Array.from({ length: shift(next, -1).getDate() }, (_, i) => shift(month, i)));
  function onDay(d: Date) {
    const tomorrow = +shift(d, 1);
    return (calls.data ?? []).filter((c) => c.start < tomorrow && end(c) > +d);
  }
  const agenda = $derived(selected ? onDay(selected) : (calls.data ?? []));
  function navigate(d: Date) {
    month = first(d);
    selected = null;
  }

  let mode = $state<'form' | 'cancel' | null>(null);
  let target = $state<Call | undefined>();
  let title = $state(''),
    day = $state(''),
    at = $state(''),
    minutes = $state(30);
  let busy = $state(false),
    error = $state('');
  function open(c?: Call, remove = false) {
    target = c;
    error = '';
    mode = remove ? 'cancel' : 'form';
    const soon = new Date((Math.floor(Date.now() / 900000) + 1) * 900000);
    const chosen = selected ?? month;
    const when = c
      ? new Date(c.start)
      : +chosen > +soon
        ? new Date(chosen.getFullYear(), chosen.getMonth(), chosen.getDate(), 9)
        : soon;
    title = c?.title ?? '';
    day = dayKey(when);
    at = clock(when);
    minutes = c?.minutes ?? 30;
  }
  function close() {
    if (!busy) mode = null;
  }
  async function submit(e: SubmitEvent) {
    e.preventDefault();
    if (busy) return;
    busy = true;
    error = '';
    try {
      if (mode === 'cancel' && target) await cancel({ call: target._id });
      else {
        const when = new Date(day + 'T' + at);
        if (!Number.isFinite(+when) || clock(when) !== at || dayKey(when) !== day || +when <= Date.now())
          throw new Error('Choose a valid future time in ' + zone + '.');
        await save({ room: room._id, call: target?._id, title: title.trim(), start: +when, minutes });
        month = first(when);
        selected = shift(when, 0);
      }
      mode = null;
    } catch (e) {
      error = errorMessage(e);
    } finally {
      busy = false;
    }
  }
</script>

<section class="calendar" aria-label="Room calendar">
  <header>
    <div>
      <h2>Calls in #{room.name}</h2>
      <p class="muted">Local time · {zone}</p>
    </div>
    {#if room.myPerms & 2}<button class="button primary small" onclick={() => open()}
        ><Icon name="plus" size={15} />Schedule call</button
      >{/if}
  </header>
  <div class="layout">
    <div class="month">
      <div class="bar">
        <h3>{month.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}</h3>
        <button
          class="button small soft"
          onclick={() => {
            navigate(new Date());
            selected = shift(new Date(), 0);
          }}>Today</button
        >
        <button
          class="icon-button prev"
          aria-label="Previous month"
          onclick={() => navigate(first(month, -1))}><Icon name="right" /></button
        >
        <button class="icon-button" aria-label="Next month" onclick={() => navigate(next)}
          ><Icon name="right" /></button
        >
      </div>
      <div class="grid">
        {#each ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as label}<span>{label}</span>{/each}
        {#each days as d, i}
          {@const events = onDay(d)}
          <button
            style:grid-column-start={i === 0 ? ((d.getDay() + 6) % 7) + 1 : undefined}
            aria-label={date.format(d) + ', ' + events.length + (events.length === 1 ? ' call' : ' calls')}
            aria-current={dayKey(d) === today ? 'date' : undefined}
            aria-pressed={selected?.getTime() === +d}
            onclick={() => (selected = selected?.getTime() === +d ? null : d)}
          >
            {d.getDate()}{#if events.length}<i></i>{/if}
          </button>
        {/each}
      </div>
    </div>
    <div class="agenda">
      <div class="bar">
        <h3>{selected ? date.format(selected) : 'Calls this month'}</h3>
        {#if selected}<button class="button small soft" onclick={() => (selected = null)}>Show month</button
          >{/if}
      </div>
      {#if calls.error}<p role="alert" class="error">{errorMessage(calls.error)}</p>
      {:else if !calls.data}<p class="muted">Loading calls…</p>
      {:else}
        {#each agenda as c (c._id)}
          {@const ended = end(c) <= now}
          <article class:match={focus?.id === c._id} use:reveal={c._id}>
            <div class="when">
              {date.format(c.start)} · {time.format(c.start)} – {dayKey(new Date(c.start)) !==
              dayKey(new Date(end(c)))
                ? date.format(end(c))
                : ''}
              {time.format(end(c))}
            </div>
            <h4>{c.title}</h4>
            <p class="muted">
              Organized by {c.organizer} · {c.minutes} min{ended
                ? ' · Ended'
                : c.start <= now
                  ? ' · In progress'
                  : ''}
            </p>
            <div class="actions">
              {#if !ended && c.start <= now + 5 * 60000}<button
                  class="button small primary"
                  onclick={() => workNav.join(room)}>Join call</button
                >{/if}
              {#if c.canEdit && c.start > now}
                <button class="button small soft" onclick={() => open(c)}>Edit</button>
                <button class="button small" onclick={() => open(c, true)}>Cancel call</button>
              {/if}
            </div>
          </article>
        {:else}
          <p class="muted empty">No calls scheduled {selected ? 'for this day' : 'this month'}.</p>
        {/each}
      {/if}
    </div>
  </div>
</section>
{#if mode}
  <Modal title={mode === 'cancel' ? 'Cancel call?' : target ? 'Edit call' : 'Schedule call'} {close}>
    <form onsubmit={submit}>
      {#if mode === 'cancel'}
        <p>Remove “{target?.title}” from the calendar for everyone in #{room.name}?</p>
      {:else}
        <p class="muted">Visible to everyone in #{room.name} · {zone}</p>
        <label class="field"
          >Call title<input required maxlength="120" bind:value={title} placeholder="Team check-in" /></label
        >
        <div class="dates">
          <label class="field"
            >Date<input type="date" min={today} max="9999-12-31" required bind:value={day} /></label
          >
          <label class="field">Start time<input type="time" required bind:value={at} /></label>
        </div>
        <label class="field"
          >Duration (minutes)<input type="number" min="5" max="480" required bind:value={minutes} /></label
        >
        <p class="muted">Join the room call from the calendar starting 5 minutes early.</p>
      {/if}
      {#if error}<p class="error" role="alert">{error}</p>{/if}
      <div class="inline-actions">
        <button
          class="button"
          class:primary={mode === 'form'}
          class:danger={mode === 'cancel'}
          disabled={busy || (mode === 'form' && !title.trim())}
          >{mode === 'cancel' ? 'Cancel call' : target ? 'Save changes' : 'Schedule call'}</button
        >
        <button class="button soft" type="button" disabled={busy} onclick={close}
          >{mode === 'cancel' ? 'Keep call' : 'Dismiss'}</button
        >
      </div>
    </form>
  </Modal>
{/if}

<style>
  .match {
    box-shadow: inset 3px 0 var(--accent);
    background: var(--tint);
    padding-inline: 12px;
  }
  .calendar {
    flex: 1;
    min-width: 0;
    overflow: auto;
    padding: clamp(14px, 3vw, 36px);
    container-type: inline-size;
  }
  header,
  .bar,
  .actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  header,
  .layout {
    max-width: 980px;
    margin: 0 auto;
  }
  header {
    justify-content: space-between;
    margin-bottom: 24px;
  }
  h2 {
    font-size: 20px;
    overflow-wrap: anywhere;
  }
  h3 {
    flex: 1;
    font-size: 15px;
  }
  p {
    font-size: 13px;
    line-height: 1.6;
    overflow-wrap: anywhere;
  }
  .layout {
    display: grid;
    grid-template-columns: minmax(320px, 1fr) 1fr;
    gap: 28px;
    align-items: start;
  }
  .month {
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 16px;
  }
  .bar {
    min-height: 34px;
    margin-bottom: 12px;
  }
  .prev {
    transform: rotate(180deg);
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(7, 1fr);
    text-align: center;
    gap: 3px;
  }
  .grid span {
    font-size: 12px;
    color: var(--muted);
    padding: 8px 0;
  }
  .grid button {
    height: clamp(38px, 6cqw, 56px);
    position: relative;
    font-size: 14px;
    border-radius: 9px;
  }
  .grid button:hover {
    background: var(--hover);
  }
  .grid button[aria-current] {
    box-shadow: inset 0 0 0 1px var(--accent);
  }
  .grid button[aria-pressed='true'] {
    background: var(--tint);
    color: var(--accent-text);
    font-weight: 700;
  }
  i {
    position: absolute;
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--accent);
    bottom: 4px;
    left: calc(50% - 2.5px);
  }
  .agenda {
    min-width: 0;
  }
  article,
  .empty {
    border-top: 1px solid var(--border);
    padding: 16px 0;
  }
  .when {
    font-size: 13px;
    color: var(--accent-text);
    font-weight: 550;
  }
  h4 {
    font-size: 16px;
    margin: 5px 0;
    overflow-wrap: anywhere;
  }
  .actions:not(:empty) {
    margin-top: 12px;
  }
  .dates {
    display: grid;
    grid-template-columns: 1.2fr 1fr;
    gap: 12px;
  }
  .dates label {
    margin: 0;
    min-width: 0;
  }
  .inline-actions {
    margin: 20px 0 0;
  }
  @container (max-width:680px) {
    .layout {
      grid-template-columns: 1fr;
      gap: 18px;
    }
    .month {
      padding: 10px;
    }
  }
</style>
