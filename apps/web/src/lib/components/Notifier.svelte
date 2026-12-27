<script lang="ts">
  import { invoke } from '@tauri-apps/api/core';
  import { api, useQuery, useAuth, type InboxItem, type NoticeView } from '../data';
  import { nativeDesktop } from '../desktop/bridge';
  import { hasWork } from '../server.svelte';
  // Alerts for new inbox items (mentions, thread replies, DMs) and notices (assigned, due soon, unblocked, page
  // mentions) while Pingo is in the background, following the Notifications settings and Do not disturb. The
  // inbox is already the server's filter for what deserves attention.
  const auth = useAuth();
  const inbox = useQuery(api.inbox.list, () => (auth.isAuthenticated ? {} : 'skip'));
  const notices = useQuery(api.notices.list, () =>
    auth.isAuthenticated && hasWork() ? { includeUnblocked: true } : 'skip',
  );
  const me = useQuery(api.profiles.me, () => (auth.isAuthenticated ? {} : 'skip'));
  let seen: Set<string> | undefined;
  /** A repeated notice keeps its id and moves `at`, and deserves a new alert. */
  let seenNotices: Set<string> | undefined;
  const noticeKey = (n: NoticeView) => `${n._id}:${n.at}`;
  function noticeText(n: NoticeView) {
    const who = n.actor?.name ?? 'Someone';
    const task = n.task ? `${n.task.key} ${n.task.title}` : '';
    return n.kind === 'assigned'
      ? { title: `${who} assigned you a task`, body: task }
      : n.kind === 'dueSoon'
        ? { title: 'A task is due soon', body: task }
        : n.kind === 'unblocked'
          ? { title: 'A task is no longer blocked', body: task }
          : { title: `${who} mentioned you in a page`, body: n.page?.title || 'Untitled' };
  }
  let audio: AudioContext | undefined;
  function title(item: InboxItem) {
    const who = item.message.author.name;
    return item.kind === 'dm'
      ? `${who} sent a message`
      : item.kind === 'reply'
        ? `${who} replied in a thread`
        : `${who} mentioned you`;
  }
  function chime() {
    try {
      audio ??= new AudioContext();
      const now = audio.currentTime;
      for (const [i, freq] of [880, 1320].entries()) {
        const osc = audio.createOscillator(),
          gain = audio.createGain();
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0, now + i * 0.09);
        gain.gain.linearRampToValueAtTime(0.08, now + i * 0.09 + 0.01);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.09 + 0.25);
        osc.connect(gain).connect(audio.destination);
        osc.start(now + i * 0.09);
        osc.stop(now + i * 0.09 + 0.3);
      }
    } catch {
      /* Autoplay policy can block audio until the first interaction. */
    }
  }
  function show(title: string, body: string, tag: string) {
    if (nativeDesktop) void invoke('desktop_notify', { title, body }).catch(console.error);
    else if ('Notification' in window && Notification.permission === 'granted')
      new Notification(title, { body, tag, icon: '/pingo.svg' });
  }
  const alert = (item: InboxItem) => show(title(item), item.message.body.slice(0, 4096), item._id);
  const background = () => !(document.hasFocus() && document.visibilityState === 'visible');
  function announce(count: number, each: () => void) {
    // Do not disturb holds every alert; the items still wait in Catch up.
    if (!count || me.data?.status === 'dnd') return;
    if (localStorage.getItem('pingo-notify-desktop') !== 'false') each();
    if (localStorage.getItem('pingo-notify-sounds') === 'true') chime();
  }
  $effect(() => {
    if (!auth.isAuthenticated) {
      seen = undefined;
      return;
    }
    const items = inbox.data;
    if (!items) return;
    const previous = seen;
    seen = new Set(items.map((i) => i._id));
    if (!previous || !background()) return;
    const fresh = items.filter((i) => !previous.has(i._id) && !i.done);
    announce(fresh.length, () => fresh.forEach(alert));
  });
  $effect(() => {
    if (!auth.isAuthenticated) {
      seenNotices = undefined;
      return;
    }
    const list = notices.data;
    if (!list) return;
    const previous = seenNotices;
    seenNotices = new Set(list.map(noticeKey));
    if (!previous || !background()) return;
    const fresh = list.filter((n) => !previous.has(noticeKey(n)) && !n.done);
    announce(fresh.length, () =>
      fresh.forEach((n) => {
        const { title, body } = noticeText(n);
        show(title, body, n._id);
      }),
    );
  });
</script>
