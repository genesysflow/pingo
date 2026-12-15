// W0 co-editing spike (docs/WORK_PLAN.md §8): two Chromium editors and one WebKitGTK 4.1 editor (Tauri's Linux
// engine) co-edit a page over /live. The server is killed with SIGKILL mid-session, everyone keeps typing,
// the server restarts on the same data, and no edit may be lost.
import { expect, test, type Page } from '@playwright/test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../../../..');
const port = process.env.PINGO_SPIKE_PORT ?? '8099';
const api = `http://127.0.0.1:${port}`;
const wsServer = `ws://127.0.0.1:${port}`;
let dir = '';
let backend: ChildProcess | undefined;

async function startBackend() {
  backend = spawn(
    resolve(root, 'target/debug/pingo-server'),
    [
      'serve',
      '--dev',
      '--http',
      `127.0.0.1:${port}`,
      '--dir',
      join(dir, 'data'),
      '--codegen-out',
      join(dir, 'gen'),
    ],
    { cwd: root, env: { ...process.env, PINGO_UDP_PORT: '0', RUST_LOG: 'warn' }, stdio: 'ignore' },
  );
  for (let i = 0; i < 200; i++) {
    try {
      if ((await fetch(`${api}/api/health`)).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('backend did not start');
}

async function call(kind: 'query' | 'mutation', path: string, args: object, auth: string) {
  const r = await fetch(`${api}/api/${kind}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${auth}` },
    body: JSON.stringify({ path, args }),
  });
  const body = await r.json();
  if (body.status !== 'success') throw new Error(`${path}: ${JSON.stringify(body)}`);
  return body.value;
}

/** A headless WebKitGTK peer (tests/spike/webkitgtk-peer.py) under GTK's Broadway backend: no window shows. */
class WebKitPeer {
  private broadway: ChildProcess;
  private proc: ChildProcess;
  private waiting = new Map<number, (v: { value?: unknown; error?: string }) => void>();
  private next = 1;
  ready: Promise<void>;
  constructor(url: string) {
    const display = ':' + (40 + Math.floor(Math.random() * 50));
    this.broadway = spawn('broadwayd', [display], { stdio: 'ignore' });
    this.proc = spawn('/usr/bin/python3', [resolve(import.meta.dirname, 'webkitgtk-peer.py'), url], {
      env: { ...process.env, GDK_BACKEND: 'broadway', BROADWAY_DISPLAY: display },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let readyResolve!: () => void;
    this.ready = new Promise((r) => (readyResolve = r));
    createInterface({ input: this.proc.stdout! }).on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.id === 0) readyResolve();
      this.waiting.get(msg.id)?.(msg);
      this.waiting.delete(msg.id);
    });
  }
  async eval<T>(js: string): Promise<T> {
    await this.ready;
    const id = this.next++;
    const reply = await new Promise<{ value?: unknown; error?: string }>((r) => {
      this.waiting.set(id, r);
      this.proc.stdin!.write(js.replace(/\n/g, ' ') + '\n');
    });
    if (reply.error) throw new Error(reply.error);
    return reply.value as T;
  }
  close() {
    this.proc.kill('SIGKILL');
    this.broadway.kill('SIGKILL');
  }
}

const hasWebKitGtk =
  existsSync('/usr/bin/broadwayd') &&
  spawnSync('/usr/bin/python3', ['-c', "import gi; gi.require_version('WebKit2','4.1')"]).status === 0;

type Editor = {
  text: () => Promise<string>;
  type: (s: string) => Promise<void>;
  connected: () => Promise<boolean>;
  setToken: (t: string) => Promise<void>;
};

function chromiumEditor(page: Page): Editor {
  return {
    text: () => page.evaluate(() => (window as any).spike?.text() ?? ''),
    // Real key events through ProseMirror's input handling.
    type: async (s) => {
      // TipTap's focus() lands a frame later; typing before that loses the first keys to <body>.
      await page.evaluate(() => (window as any).spike.editor.commands.focus('end'));
      await page.waitForFunction(() => (window as any).spike.editor.isFocused);
      await page.keyboard.type(s, { delay: 5 });
    },
    connected: () => page.evaluate(() => !!(window as any).spike?.connected()),
    setToken: (t) => page.evaluate((t) => (window as any).spike.setToken(t), t),
  };
}

function webkitEditor(peer: WebKitPeer): Editor {
  return {
    text: async () => (await peer.eval<string | null>('window.spike?.text()')) ?? '',
    // Editor commands: WebKitGTK has no Playwright-style keyboard here, but this still runs ProseMirror,
    // y-prosemirror and the WebSocket inside the real engine.
    type: async (s) => {
      await peer.eval(`window.spike.editor.chain().focus('end').insertContent(${JSON.stringify(s)}).run()`);
    },
    connected: async () => !!(await peer.eval<boolean | null>('window.spike?.connected()')),
    setToken: async (t) => void (await peer.eval(`window.spike.setToken(${JSON.stringify(t)})`)),
  };
}

test.beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pingo-spike-'));
  await startBackend();
});

test.afterAll(async () => {
  backend?.kill('SIGKILL');
  await rm(dir, { recursive: true, force: true });
});

test('three editors converge, survive SIGKILL of the server, and reload from storage', async ({
  browser,
  baseURL,
}) => {
  const signup = await fetch(`${api}/api/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: `spike-${Date.now()}@example.com`,
      password: 'correct-horse-pingo',
      name: 'Spike',
    }),
  });
  const auth = (await signup.json()).accessToken as string;
  const space = await call('mutation', 'spaces:create', { name: 'Spike' }, auth);
  const pageId = await call('mutation', 'spike_docs:create', { space, title: 'Spec' }, auth);
  const token = () => call('mutation', 'spike_docs:connect', { page: pageId }, auth) as Promise<string>;
  const url = async (name: string) =>
    `${baseURL}/spike/docs.html?server=${encodeURIComponent(wsServer)}&page=${pageId}&name=${name}&token=${await token()}`;

  const pa = await (await browser.newContext()).newPage();
  const pb = await (await browser.newContext()).newPage();
  await pa.goto(await url('Ann'));
  await pb.goto(await url('Bob'));
  const editors: Record<string, Editor> = { ann: chromiumEditor(pa), bob: chromiumEditor(pb) };
  let peer: WebKitPeer | undefined;
  if (hasWebKitGtk) {
    peer = new WebKitPeer(await url('Wes'));
    editors.wes = webkitEditor(peer);
  } else {
    test.info().annotations.push({ type: 'skipped-engine', description: 'WebKitGTK peer unavailable' });
  }
  const all = Object.values(editors);
  const allConnected = async (want: boolean) =>
    expect
      .poll(async () => (await Promise.all(all.map((e) => e.connected()))).every((c) => c === want))
      .toBe(true);
  const converged = async (parts: string[]) => {
    try {
      await expect
        .poll(async () => {
          const texts = await Promise.all(all.map((e) => e.text()));
          return texts.every((t) => t === texts[0]) && parts.every((p) => texts[0].includes(p));
        })
        .toBe(true);
    } catch (e) {
      const names = Object.keys(editors);
      const texts = await Promise.all(all.map((e) => e.text()));
      console.log('not converged:', JSON.stringify(Object.fromEntries(names.map((n, i) => [n, texts[i]]))));
      throw e;
    }
  };

  await allConnected(true);
  await editors.ann.type('alpha one. ');
  await editors.bob.type('bravo one. ');
  if (editors.wes) await editors.wes.type('webkit one. ');
  const online = ['alpha one.', 'bravo one.', ...(editors.wes ? ['webkit one.'] : [])];
  await converged(online);

  // Remote-edit latency, Chromium → Chromium and Chromium → WebKitGTK.
  const samples: number[] = [];
  const wkSamples: number[] = [];
  for (let i = 0; i < 8; i++) {
    const mark = ` m${i}x`;
    const t0 = Date.now();
    await editors.ann.type(mark);
    await expect.poll(() => editors.bob.text(), { intervals: [5] }).toContain(mark.trim());
    samples.push(Date.now() - t0);
    if (editors.wes) {
      await expect.poll(() => editors.wes.text(), { intervals: [5] }).toContain(mark.trim());
      wkSamples.push(Date.now() - t0);
    }
  }
  const median = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  console.log(
    `latency median ms: chromium→chromium ${median(samples)}, chromium→webkitgtk ${wkSamples.length ? median(wkSamples) : 'n/a'}`,
  );

  // Crash: SIGKILL, so the hub gets no chance to flush.
  const tokens = await Promise.all(all.map(() => token()));
  backend!.kill('SIGKILL');
  await allConnected(false);
  await editors.ann.type('alpha offline. ');
  if (editors.wes) await editors.wes.type('webkit offline. ');
  // Live tokens last 60 s; the provider reads params on every reconnect, so refresh them first.
  await Promise.all(all.map((e, i) => e.setToken(tokens[i])));
  await startBackend();
  await allConnected(true);
  const everything = [...online, 'alpha offline.', ...(editors.wes ? ['webkit offline.'] : [])];
  await converged(everything);
  await editors.bob.type('bravo after. ');
  await converged([...everything, 'bravo after.']);
  const final = await editors.ann.text();

  // Everyone leaves; the last-disconnect flush must make the page loadable from storage alone.
  await pa.context().close();
  await pb.context().close();
  peer?.close();
  await new Promise((r) => setTimeout(r, 1500));
  const pc = await (await browser.newContext()).newPage();
  await pc.goto(await url('Cat'));
  const fresh = chromiumEditor(pc);
  await expect.poll(() => fresh.text()).toBe(final);

  const hits = await call('query', 'spike_docs:search', { space, text: 'bravo' }, auth);
  expect(hits.length).toBe(1);
  console.log(`final text (${final.length} chars) reloaded from storage; search hit: ${hits[0].title}`);
});
