<script lang="ts">
  import { onMount, untrack, tick } from 'svelte';
  import { api, errorMessage, useMutation, useQuery } from '../data';
  import type { Plain } from '../data/api';
  import type { CallInfo, RoomInfo } from '../rxferrix/dataModel';
  import Icon from '../components/Icon.svelte';
  import Modal from '../components/Modal.svelte';
  import { workNav } from './ui.svelte';

  type Call = Plain<CallInfo>;
  type View = 'Day' | 'Week' | 'Month';
  let { room, focus }: { room: Plain<RoomInfo>; focus?: { id: string; start: number } } = $props();
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const time = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
  const date = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
  const monthName = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' });
  const pad = (n: number) => String(n).padStart(2, '0');
  const dayKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const clock = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const end = (c: Call) => c.start + c.minutes * 60000;
  // Step by local dates so a daylight saving transition doesn't shift the next column.
  const shift = (d: Date, days: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + days);
  const first = (d: Date, offset = 0) => new Date(d.getFullYear(), d.getMonth() + offset, 1);
  const monday = (d: Date) => shift(d, -((d.getDay() + 6) % 7));
  const minutesOf = (d: Date) => d.getHours() * 60 + d.getMinutes();
  const slotDate = (d: Date, slot: number) =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, slot * 30);
  const hourHeight = 68;
  const hourLabel = new Intl.DateTimeFormat(undefined, { hour: 'numeric', timeZone: 'UTC' });
  const hourLabels = Array.from({ length: 23 }, (_, i) => hourLabel.format((i + 1) * 3600000));
  const colors = ['#487cde', '#9061cc', '#20977f', '#d47d29', '#d35480'];
  function color(c: Call) {
    return colors[
      Array.from(c.title).reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) >>> 0, 0) % colors.length
    ];
  }
  let now = $state(Date.now());
  const initial = untrack(() => new Date(focus?.start ?? Date.now()));
  let cursor = $state(shift(initial, 0));
  let view = $state<View>(window.matchMedia('(max-width: 700px)').matches ? 'Day' : 'Week');
  let timeline = $state<HTMLDivElement>();
  const today = $derived(dayKey(new Date(now)));
  const start = $derived(
    view === 'Month' ? monday(first(cursor)) : view === 'Week' ? monday(cursor) : cursor,
  );
  const count = $derived(
    view === 'Month'
      ? ((first(cursor).getDay() + 6) % 7) + shift(first(cursor, 1), -1).getDate() > 35
        ? 42
        : 35
      : view === 'Week'
        ? 7
        : 1,
  );
  const days = $derived(Array.from({ length: count }, (_, i) => shift(start, i)));
  const heading = $derived.by(() => {
    if (view === 'Day') return date.format(cursor) + ', ' + cursor.getFullYear();
    const last = days[days.length - 1];
    if (view === 'Month' || start.getMonth() === last.getMonth()) return monthName.format(cursor);
    return new Intl.DateTimeFormat(undefined, { month: 'short', year: 'numeric' }).formatRange(start, last);
  });
  const calls = useQuery(api.calendar.list, () => ({
    room: room._id,
    from: +start,
    until: +shift(start, count),
  }));
  const save = useMutation(api.calendar.save),
    cancel = useMutation(api.calendar.cancel);
  const canSchedule = $derived(!!(room.myPerms & 2));
  function onDay(d: Date) {
    const tomorrow = +shift(d, 1);
    return (calls.data ?? []).filter((c) => c.start < tomorrow && end(c) > +d);
  }
  function position(c: Call, d: Date) {
    const top = c.start < +d ? 0 : minutesOf(new Date(c.start));
    const bottom = end(c) >= +shift(d, 1) ? 1440 : minutesOf(new Date(end(c)));
    return {
      top: (top * hourHeight) / 60,
      height: Math.max(6, ((bottom > top ? bottom - top : c.minutes) * hourHeight) / 60 - 2),
    };
  }
  async function scrollToTime(at?: Date) {
    await tick();
    if (!timeline) return;
    timeline.scrollTop = at
      ? (minutesOf(at) * hourHeight) / 60 - timeline.clientHeight / 3
      : 8 * hourHeight - 12;
  }
  onMount(() => {
    void scrollToTime(focus || view === 'Day' ? initial : undefined);
    const timer = setInterval(() => (now = Date.now()), 15000);
    return () => clearInterval(timer);
  });
  function changeView(next: View, d = cursor) {
    cursor = d;
    view = next;
    void scrollToTime();
  }
  function move(by: number) {
    cursor = view === 'Month' ? first(cursor, by) : shift(cursor, by * count);
  }
  let drag = $state<{ day: Date; first: number; last: number; pointer: number } | null>(null);
  function stepSlot(e: KeyboardEvent) {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    const slot = e.currentTarget as HTMLButtonElement;
    const adjacent = e.key === 'ArrowUp' ? slot.previousElementSibling : slot.nextElementSibling;
    if (adjacent instanceof HTMLButtonElement && adjacent.classList.contains('slot') && !adjacent.disabled) {
      e.preventDefault();
      adjacent.focus();
    }
  }
  function begin(e: PointerEvent, d: Date, slot: number) {
    if (e.button !== 0 || e.pointerType === 'touch') return;
    const column = (e.currentTarget as HTMLElement).parentElement!;
    column.setPointerCapture(e.pointerId);
    drag = { day: d, first: slot, last: slot, pointer: e.pointerId };
  }
  function extend(e: PointerEvent) {
    if (!drag || drag.pointer !== e.pointerId) return;
    const y = e.clientY - (e.currentTarget as HTMLElement).getBoundingClientRect().top;
    const slot = Math.floor((y * 2) / hourHeight);
    drag.last = Math.min(47, drag.first + 15, Math.max(0, drag.first - 15, slot));
  }
  function finish(e: PointerEvent) {
    if (!drag || drag.pointer !== e.pointerId) return;
    const { day, first, last } = drag;
    drag = null;
    book(day, Math.min(first, last), Math.max(first, last) + 1);
  }
  function book(d: Date, slot: number, until = slot + 1) {
    const when = slotDate(d, slot);
    const duration = (+slotDate(d, until) - +when) / 60000;
    if (+when <= Date.now() || minutesOf(when) !== slot * 30 || duration <= 0 || duration > 480) return;
    open(undefined, false, when, duration);
  }
  let detailId = $state<string | null>(null);
  const detail = $derived(calls.data?.find((c) => c._id === detailId));
  function describe(c: Call) {
    return (
      c.title + ' · ' + date.format(c.start) + ' · ' + time.format(c.start) + ' – ' + time.format(end(c))
    );
  }
  let mode = $state<'form' | 'cancel' | null>(null);
  let target = $state<Call | undefined>();
  let title = $state(''),
    day = $state(''),
    at = $state(''),
    minutes = $state(30);
  let busy = $state(false),
    error = $state('');
  function open(c?: Call, remove = false, slot?: Date, length = 30) {
    detailId = null;
    target = c;
    error = '';
    mode = remove ? 'cancel' : 'form';
    const soon = new Date((Math.floor(Date.now() / 900000) + 1) * 900000);
    const chosen = cursor;
    const when =
      slot ??
      (c
        ? new Date(c.start)
        : +chosen > +soon
          ? new Date(chosen.getFullYear(), chosen.getMonth(), chosen.getDate(), 9)
          : soon);
    title = c?.title ?? '';
    day = dayKey(when);
    at = clock(when);
    minutes = c?.minutes ?? length;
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
        cursor = shift(when, 0);
        void scrollToTime(when);
      }
      mode = null;
    } catch (e) {
      error = errorMessage(e);
    } finally {
      busy = false;
    }
  }
</script>

<section class="calendar" aria-label="Room calendar" style:--hour={hourHeight + 'px'}>
  <header>
    <div class="navigation">
      <button
        class="button soft small"
        onclick={() => {
          cursor = shift(new Date(), 0);
          void scrollToTime(new Date());
        }}>Today</button
      >
      <button class="icon-button prev" aria-label={'Previous ' + view.toLowerCase()} onclick={() => move(-1)}
        ><Icon name="right" /></button
      >
      <button class="icon-button" aria-label={'Next ' + view.toLowerCase()} onclick={() => move(1)}
        ><Icon name="right" /></button
      >
      <h2 aria-live="polite">{heading}</h2>
    </div>
    <div class="tools">
      <div class="switch" role="group" aria-label="Calendar view">
        {#each ['Day', 'Week', 'Month'] as choice}
          <button aria-pressed={choice === view} onclick={() => changeView(choice as View)}>{choice}</button>
        {/each}
      </div>
      {#if canSchedule}<button class="button primary small" onclick={() => open()}
          ><Icon name="plus" size={15} />Schedule call</button
        >{/if}
    </div>
  </header>
  {#if calls.error}<p role="alert" class="error">{errorMessage(calls.error)}</p>{/if}
  {#if view === 'Month'}
    <div class="month" style:--weeks={count / 7}>
      {#each days.slice(0, 7) as d}<div class="weekday">{weekday.format(d)}</div>{/each}
      {#each days as d (+d)}
        {@const events = onDay(d)}
        <div class="cell" class:outside={d.getMonth() !== cursor.getMonth()}>
          <button
            class="number"
            aria-label={'Show ' + date.format(d)}
            aria-current={dayKey(d) === today ? 'date' : undefined}
            onclick={() => changeView('Day', d)}>{d.getDate()}</button
          >
          {#each events.slice(0, 3) as c (c._id)}
            <button
              class="chip"
              style:--tone={color(c)}
              title={describe(c)}
              aria-label={describe(c)}
              onclick={() => (detailId = c._id)}
              ><span>{c.start < +d ? '↳' : time.format(c.start)}</span> {c.title}</button
            >
          {/each}
          {#if events.length > 3}<button class="more" onclick={() => changeView('Day', d)}
              >+{events.length - 3} more</button
            >{/if}
          <button
            class="cell-space"
            tabindex="-1"
            aria-label={'Open ' + date.format(d)}
            onclick={() => {
              if (canSchedule && +shift(d, 1) > now) {
                cursor = d;
                open();
              } else changeView('Day', d);
            }}
          ></button>
        </div>
      {/each}
    </div>
  {:else}
    <div class="timeline" bind:this={timeline} style:--cols={count} class:week={view === 'Week'}>
      <div class="strip">
        <span class="zone" title={zone}
          >{new Intl.DateTimeFormat('en', { timeZoneName: 'shortOffset' })
            .formatToParts(cursor)
            .find((p) => p.type === 'timeZoneName')?.value}</span
        >
        {#each days as d}
          <button
            class="day-head"
            aria-label={'Show ' + date.format(d)}
            aria-current={dayKey(d) === today ? 'date' : undefined}
            onclick={() => changeView('Day', d)}
          >
            <span class="weekday">{weekday.format(d)}</span><span class="number">{d.getDate()}</span>
          </button>
        {/each}
      </div>
      <div class="hours">
        <div class="ruler">
          {#each hourLabels as label, i}<span style:top={(i + 1) * hourHeight + 'px'}>{label}</span>{/each}
        </div>
        {#each days as d (+d)}
          {@const active = dayKey(d) === today}
          <div
            class="column"
            class:weekend={d.getDay() === 0 || d.getDay() === 6}
            role="group"
            aria-label={date.format(d)}
            onpointermove={extend}
            onpointerup={finish}
            onlostpointercapture={() => (drag = null)}
          >
            {#each Array(48) as _, i}
              {@const when = slotDate(d, i)}
              <button
                class="slot"
                disabled={!canSchedule || +when <= now || minutesOf(when) !== i * 30}
                tabindex={i === (active ? Math.max(18, Math.floor(minutesOf(new Date(now)) / 30) + 1) : 18)
                  ? 0
                  : -1}
                onkeydown={stepSlot}
                aria-label={'Schedule ' + date.format(d) + ' ' + time.format(when)}
                onpointerdown={(e) => begin(e, d, i)}
                onclick={() => book(d, i)}
              ></button>
            {/each}
            {#if drag && +drag.day === +d}
              <div
                class="selection"
                style:top={(Math.min(drag.first, drag.last) * hourHeight) / 2 + 'px'}
                style:height={((Math.abs(drag.last - drag.first) + 1) * hourHeight) / 2 + 'px'}
              >
                {time.format(slotDate(d, Math.min(drag.first, drag.last)))} – {time.format(
                  slotDate(d, Math.max(drag.first, drag.last) + 1),
                )}
              </div>
            {/if}
            {#each onDay(d) as c (c._id)}
              {@const box = position(c, d)}
              <button
                class="event"
                class:match={focus?.id === c._id}
                class:compact={box.height < 43}
                class:ended={end(c) <= now}
                style:--tone={color(c)}
                style:top={box.top + 'px'}
                style:height={box.height + 'px'}
                title={describe(c)}
                aria-label={describe(c)}
                onclick={() => (detailId = c._id)}
              >
                <strong>{c.title}</strong>
                {#if box.height >= 43 || view === 'Day'}<span
                    >{time.format(c.start)} – {time.format(end(c))}</span
                  >{/if}
                {#if box.height >= 80}<span>{c.organizer}</span>{/if}
              </button>
            {/each}
            {#if active}<div
                class="now"
                style:top={(minutesOf(new Date(now)) * hourHeight) / 60 + 'px'}
              ></div>{/if}
          </div>
        {/each}
      </div>
    </div>
  {/if}
  <footer>
    <span>{zone}</span><span
      >{calls.isLoading
        ? 'Loading…'
        : (calls.data?.length ?? 0) + ' ' + (calls.data?.length === 1 ? 'call' : 'calls')}</span
    >
  </footer>
</section>
{#if detail}
  {@const c = detail}
  <Modal title={c.title} close={() => (detailId = null)}>
    <p>
      {date.format(c.start)} · {time.format(c.start)} – {dayKey(new Date(c.start)) !==
      dayKey(new Date(end(c)))
        ? date.format(end(c))
        : ''}
      {time.format(end(c))} · {zone}
    </p>
    <p class="muted">{c.minutes} min · #{room.name} · Organized by {c.organizer}</p>
    <div class="inline-actions">
      {#if end(c) <= now}<span>Ended</span>
      {:else if c.start <= now + 300000}<button
          class="button primary"
          onclick={() => {
            detailId = null;
            workNav.join(room);
          }}>Join call</button
        >
      {:else}<p class="muted">Join from {time.format(c.start - 300000)}.</p>{/if}
      {#if c.canEdit && c.start > now}
        <button class="button soft" onclick={() => open(c)}>Edit</button>
        <button class="button" onclick={() => open(c, true)}>Cancel call</button>
      {/if}
    </div>
  </Modal>
{/if}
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
  .calendar {
    flex: 1;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    container-type: inline-size;
    background: var(--surface);
  }
  header,
  .navigation,
  .tools,
  .switch,
  footer {
    display: flex;
    align-items: center;
  }
  header {
    padding: 16px 20px;
    gap: 12px;
    flex-wrap: wrap;
    justify-content: space-between;
    border-bottom: 1px solid var(--border);
  }
  .navigation {
    gap: 3px;
  }
  .navigation .button {
    margin-right: 7px;
  }
  .prev {
    transform: rotate(180deg);
  }
  h2 {
    font-size: 19px;
    letter-spacing: -0.03em;
    margin-left: 8px;
  }
  .tools {
    gap: 14px;
  }
  .switch {
    padding: 3px;
    background: var(--raised);
    border-radius: 9px;
  }
  .switch button {
    font-size: 13px;
    font-weight: 550;
    padding: 5px 13px;
    border-radius: 6px;
    color: var(--muted);
  }
  .switch button:hover {
    color: var(--text);
  }
  .switch button[aria-pressed='true'] {
    background: var(--surface);
    color: var(--text);
    box-shadow: 0 1px 3px #0002;
  }
  .timeline,
  .month {
    flex: 1;
    overflow: auto;
    min-height: 0;
    overscroll-behavior: contain;
  }
  .timeline {
    --gutter: 68px;
    --day-width: 0px;
  }
  .timeline.week {
    --day-width: 93px;
  }
  .strip,
  .hours {
    display: grid;
    grid-template-columns: var(--gutter) repeat(var(--cols), minmax(0, 1fr));
    min-width: calc(var(--gutter) + var(--cols) * var(--day-width));
  }
  .strip {
    position: sticky;
    top: 0;
    z-index: 5;
    background: var(--surface);
    border-bottom: 1px solid var(--border);
  }
  .zone {
    position: sticky;
    left: 0;
    background: var(--surface);
    font-size: 11px;
    color: var(--muted);
    align-self: end;
    text-align: center;
    padding: 0 0 9px;
  }
  .day-head {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 3px;
    padding: 8px 0;
  }
  .weekday {
    font-size: 11px;
    font-weight: 650;
    letter-spacing: 0.07em;
    color: var(--muted);
    text-transform: uppercase;
    text-align: center;
  }
  .number {
    display: grid;
    place-items: center;
    min-width: 30px;
    height: 30px;
    border-radius: 50%;
    font-weight: 550;
    font-size: 15px;
  }
  .day-head .number {
    font-size: 19px;
    width: 34px;
    height: 34px;
  }
  .day-head:hover .number,
  .number:hover {
    background: var(--hover);
  }
  .day-head[aria-current] .weekday {
    color: var(--accent-text);
  }
  .day-head[aria-current] .number,
  .number[aria-current] {
    background: var(--accent);
    color: var(--on-accent);
  }
  .ruler,
  .column {
    position: relative;
    height: calc(24 * var(--hour));
  }
  .ruler {
    position: sticky;
    left: 0;
    z-index: 4;
    background: var(--surface);
  }
  .ruler span {
    position: absolute;
    right: 10px;
    transform: translateY(-50%);
    white-space: nowrap;
    color: var(--muted);
    font-size: 11.5px;
    font-variant-numeric: tabular-nums;
  }
  .column {
    border-left: 1px solid var(--border);
    user-select: none;
  }
  .weekend {
    background: color-mix(in srgb, var(--raised) 42%, transparent);
  }
  .slot {
    scroll-margin-top: 75px;
    display: block;
    width: 100%;
    height: calc(var(--hour) / 2);
    border-bottom: 1px dashed color-mix(in srgb, var(--border) 60%, transparent);
    border-radius: 0;
  }
  .slot:nth-child(even) {
    border-bottom: 1px solid var(--border);
  }
  .slot:enabled:hover {
    background: var(--tint);
    cursor: crosshair;
  }
  .slot:disabled {
    opacity: 1;
    cursor: default;
  }
  .selection,
  .event,
  .chip {
    background: color-mix(in srgb, var(--tone) 16%, var(--surface));
    border-left: 3px solid var(--tone);
    border-radius: 5px;
    color: color-mix(in srgb, var(--tone) 54%, var(--text));
    font-size: 12px;
    text-align: left;
    overflow: hidden;
  }
  .selection,
  .event {
    position: absolute;
    left: 2px;
    right: 3px;
    display: flex;
    flex-direction: column;
    align-items: stretch;
    padding: 5px 7px;
    line-height: 1.35;
    gap: 2px;
  }
  .selection {
    --tone: var(--accent);
    z-index: 3;
    pointer-events: none;
  }
  .event strong,
  .event span,
  .chip {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .event strong {
    font-weight: 650;
    font-size: 13px;
  }
  .event span {
    font-size: 11.5px;
  }
  .event.compact {
    line-height: 1;
    padding: 0 5px;
    flex-direction: row;
    align-items: center;
    gap: 7px;
  }
  .ended {
    opacity: 0.72;
  }
  .event:hover,
  .chip:hover,
  .match {
    outline: 2px solid var(--tone);
    outline-offset: -2px;
  }
  .now {
    position: absolute;
    left: 0;
    right: 0;
    height: 2px;
    background: var(--danger);
    pointer-events: none;
  }
  .now::before {
    content: '';
    position: absolute;
    left: -4px;
    top: -3px;
    background: inherit;
    width: 8px;
    height: 8px;
    border-radius: 50%;
  }
  .month {
    display: grid;
    grid-template-columns: repeat(7, minmax(0, 1fr));
    grid-template-rows: 34px repeat(var(--weeks), minmax(132px, 1fr));
  }
  .month .weekday {
    position: sticky;
    top: 0;
    background: var(--surface);
    z-index: 1;
    padding: 9px 0;
    border-bottom: 1px solid var(--border);
  }
  .cell {
    display: flex;
    flex-direction: column;
    gap: 2px;
    align-items: center;
    position: relative;
    border-right: 1px solid var(--border);
    border-bottom: 1px solid var(--border);
    padding: 4px;
    isolation: isolate;
  }
  .outside {
    background: var(--page);
    color: var(--faint);
  }
  .cell-space {
    position: absolute;
    inset: 0;
    z-index: -1;
  }
  .cell-space:hover {
    background: var(--hover);
  }
  .chip {
    width: 100%;
    padding: 2px 4px;
    flex-shrink: 0;
    font-weight: 600;
  }
  .chip span {
    margin-right: 3px;
    font-weight: 450;
  }
  .more {
    font-size: 11px;
    color: var(--accent-text);
  }
  footer {
    justify-content: space-between;
    padding: 6px 16px;
    font-size: 12px;
    color: var(--muted);
    border-top: 1px solid var(--border);
  }
  p {
    font-size: 13px;
    line-height: 1.65;
    overflow-wrap: anywhere;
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
  .inline-actions p {
    flex: 1;
  }
  @container (max-width:730px) {
    header {
      padding: 10px 12px;
      gap: 8px;
    }
    .tools,
    .navigation {
      width: 100%;
    }
    .tools {
      justify-content: space-between;
      gap: 4px;
    }
    .switch button {
      padding: 6px 9px;
    }
    h2 {
      font-size: 16px;
      margin-left: 4px;
    }
    .timeline {
      --gutter: 54px;
    }
    .month {
      grid-template-rows: 30px repeat(var(--weeks), minmax(125px, 1fr));
    }
    .cell {
      padding: 2px;
    }
    .chip span {
      display: none;
    }
    .chip {
      font-size: 11px;
      padding: 2px;
    }
  }
</style>
