// W0 spike: TipTap + Yjs over Pingo's /live socket. Not part of the app; see docs/WORK_PLAN.md §5.
// The editor is loaded lazily, the way the app would load it, so its chunk can be measured on its own.
export {};
const params = new URLSearchParams(location.search);
const page = params.get('page') ?? '';
const token = params.get('token') ?? '';
const name = params.get('name') ?? 'Guest';
const server = params.get('server') ?? location.origin.replace(/^http/, 'ws');
const status = document.getElementById('status')!;

const { startEditor } = await import('./editor');
const live = startEditor({
  element: document.getElementById('editor')!,
  url: `${server}/live`,
  page,
  token,
  user: { name, color: params.get('color') ?? '#f97316' },
  onStatus: (s) => {
    status.textContent = s;
  },
});
(window as unknown as { spike: typeof live }).spike = live;
