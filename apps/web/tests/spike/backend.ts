// W0 spikes: start, kill and call the real server binary (built with `--features work-spike`).
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../../../..');

export class Backend {
  proc: ChildProcess | undefined;
  dir = '';
  constructor(
    readonly port: string,
    readonly env: Record<string, string> = {},
  ) {}
  get api() {
    return `http://127.0.0.1:${this.port}`;
  }
  get ws() {
    return `ws://127.0.0.1:${this.port}`;
  }
  async start() {
    if (!this.dir) this.dir = await mkdtemp(join(tmpdir(), 'pingo-spike-'));
    // --codegen-out keeps --dev from regenerating the app's checked-in client code.
    this.proc = spawn(
      resolve(root, 'target/debug/pingo-server'),
      [
        'serve',
        '--dev',
        '--http',
        `127.0.0.1:${this.port}`,
        '--dir',
        join(this.dir, 'data'),
        '--codegen-out',
        join(this.dir, 'gen'),
      ],
      {
        cwd: root,
        env: { ...process.env, PINGO_UDP_PORT: '0', RUST_LOG: 'warn', ...this.env },
        stdio: 'ignore',
      },
    );
    for (let i = 0; i < 200; i++) {
      try {
        if ((await fetch(`${this.api}/api/health`)).ok) return;
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('backend did not start');
  }
  kill() {
    this.proc?.kill('SIGKILL');
  }
  /** Graceful stop (SIGTERM), resolved once the process has exited. */
  async stop() {
    const proc = this.proc;
    if (!proc || proc.exitCode !== null) return;
    const exited = new Promise((r) => proc.once('exit', r));
    proc.kill('SIGTERM');
    await exited;
  }
  async dispose() {
    this.kill();
    if (this.dir) await rm(this.dir, { recursive: true, force: true });
  }
  async call(kind: 'query' | 'mutation', path: string, args: object, auth: string) {
    const r = await fetch(`${this.api}/api/${kind}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${auth}` },
      body: JSON.stringify({ path, args }),
    });
    const body = await r.json();
    if (body.status !== 'success') throw new Error(`${path}: ${JSON.stringify(body)}`);
    return body.value;
  }
  async signup(name: string): Promise<string> {
    const r = await fetch(`${this.api}/api/auth/signup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: `${name}-${Date.now()}@example.com`,
        password: 'correct-horse-pingo',
        name,
      }),
    });
    return (await r.json()).accessToken;
  }
}
