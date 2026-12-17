<script lang="ts">
  // Import from Outline: pick an export, see what will come over, then watch it land under one new page.
  import { bytesToJson } from '@rxferrix/client';
  import Modal from '../../components/Modal.svelte';
  import { formatBytes } from '../../logic/chat';
  import { api, errorMessage, uploadFile, useAction, useMutation, useQuery } from '../../data';
  import { pageSchema } from '../editor.svelte';
  import { ImportError, readExport, type ImportPlan } from './reader';
  import { TreeFailed, runImport, type ImportResult, type Progress } from './run';

  let { space, close, opened }: { space: string; close: () => void; opened: (page: string) => void } =
    $props();
  const createPages = useMutation(api.imports.pages),
    generateUploadUrl = useMutation(api.files.generateUploadUrl),
    grantUploads = useMutation(api.imports.uploadUrls),
    seedContent = useAction(api.imports.content),
    removePage = useMutation(api.pages.remove);
  const tree = useQuery(api.pages.tree, () => ({ space }));
  /** What `pages.tree` reads per space; the server refuses an import that would go over. */
  const MAX_PAGES = 1000;

  let plan = $state<ImportPlan | null>(null),
    fileName = $state(''),
    reading = $state(false),
    progress = $state<Progress | null>(null),
    result = $state<ImportResult | null>(null),
    error = $state('');
  const room = $derived(MAX_PAGES - (tree.data?.length ?? 0));
  const fits = $derived(!plan || plan.pages + 1 <= room);
  /** Inline below this; bigger documents go up as a file first (request bodies stop at 2 MiB as base64). */
  const INLINE_LIMIT = 1024 * 1024;

  async function pick(e: Event) {
    const file = (e.currentTarget as HTMLInputElement).files?.[0];
    if (!file) return;
    error = '';
    plan = null;
    reading = true;
    fileName = file.name;
    try {
      plan = readExport(file.name, new Uint8Array(await file.arrayBuffer()));
    } catch (err) {
      error = err instanceof ImportError ? err.message : 'That file couldn’t be read as an Outline export.';
    } finally {
      reading = false;
    }
  }
  async function start() {
    if (!plan) return;
    error = '';
    progress = { phase: 'pages', done: 0, total: plan.pages + 1 };
    try {
      result = await runImport(
        plan,
        'Imported from Outline',
        pageSchema(),
        {
          createPages: (items) => createPages({ space, items }),
          async seed(page, update) {
            if (update.length <= INLINE_LIMIT) {
              await seedContent({ page, update: bytesToJson(update) });
              return;
            }
            const url = await generateUploadUrl();
            const file = await uploadFile(url, new Blob([update as BlobPart]), {
              contentType: 'application/octet-stream',
            });
            await seedContent({ page, file });
          },
          async uploadUrls(count) {
            // A big export can outrun the per-minute limit on upload URLs: wait it out rather than lose files.
            for (let tries = 0; ; tries++) {
              try {
                return await grantUploads({ space, count });
              } catch (err) {
                if ((err as { code?: string })?.code !== 'rate_limited' || tries >= 2) throw err;
                await new Promise((r) => setTimeout(r, 61_000));
              }
            }
          },
          upload: (url, a) =>
            uploadFile(url, new Blob([a.data as BlobPart], { type: a.type }), {
              filename: a.name,
              contentType: a.type,
            }),
          url: (id) => `/s/${space}/p/${id}`,
          remove: (page) => removePage({ page }),
        },
        (p) => (progress = p),
      );
    } catch (err) {
      error =
        err instanceof TreeFailed
          ? `${errorMessage(err.reason)} ${err.cleaned ? 'Nothing was imported.' : 'Some empty pages were left under “Imported from Outline”: delete that page to clean up.'}`
          : errorMessage(err);
      progress = null;
    }
  }
  const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const assetBytes = $derived(plan ? [...plan.assets.values()].reduce((sum, a) => sum + a.size, 0) : 0);
  const losses = $derived.by(() => {
    const d = (result ?? plan)?.degraded;
    if (!d) return [];
    return [
      d.images &&
        `${plural(d.images, 'image')} not in the export, or in a heading, become “[Image]” placeholders`,
      d.attachments &&
        `${plural(d.attachments, 'attachment')} not in the export, or in a heading, become “[Attachment]” placeholders`,
      d.embeds && `${plural(d.embeds, 'embed')} become links`,
      d.mentions &&
        `${plural(d.mentions, 'mention')} of people keep their names without notifying Pingo members`,
      d.comments &&
        `${plural(d.comments, 'comment marker')} highlighted. Outline exports omit discussion messages.`,
      d.links && `${plural(d.links, 'link')} to Outline documents outside this export become plain text`,
    ].filter((x): x is string => !!x);
  });
</script>

<Modal title="Import from Outline" {close}>
  {#if result}
    <div class="import-done" role="status">
      <p>
        <strong>{plural(result.pages, 'page')}</strong> imported under “Imported from Outline”.
      </p>
      {#if losses.length}<ul class="import-notes">
          {#each losses as l (l)}<li>{l}</li>{/each}
        </ul>{/if}
      {#if result.files}<p>{plural(result.files, 'image and file', 'images and files')} uploaded.</p>{/if}
      {#if result.filesFailed.length}<div class="import-failed">
          <p>{plural(result.filesFailed.length, 'file')} couldn’t be uploaded and became placeholders:</p>
          <ul>
            {#each result.filesFailed as f, i (i)}<li><strong>{f.name}</strong>: {f.error}</li>{/each}
          </ul>
        </div>{/if}
      {#if result.plain}<p class="field-hint">
          {plural(result.plain, 'page')} didn’t convert cleanly and came over as plain text.
        </p>{/if}
      {#if result.failed.length}<div class="import-failed">
          <p>{plural(result.failed.length, 'page')} couldn’t be filled in:</p>
          <ul>
            {#each result.failed as f, i (i)}<li><strong>{f.title}</strong>: {f.error}</li>{/each}
          </ul>
        </div>{/if}
      <button
        class="button primary full"
        onclick={() => {
          opened(result!.root);
          close();
        }}>Open the imported pages</button
      >
    </div>
  {:else if progress}
    <div class="import-progress" role="status" aria-live="polite">
      <p>
        {progress.phase === 'pages'
          ? 'Creating pages'
          : progress.phase === 'files'
            ? 'Uploading images and files'
            : 'Writing content'}… {progress.done} of {progress.total}
      </p>
      <progress max={progress.total} value={progress.done} aria-label="Import progress"></progress>
      <p class="field-hint">Keep this window open until it finishes.</p>
    </div>
  {:else}
    <p class="import-intro">
      In Outline, open <strong>Settings → Export</strong> and export as <strong>JSON</strong> (keeps the most)
      or
      <strong>Markdown</strong>. Then choose the zip here. A single <code>.md</code> file works too.
    </p>
    <label class="field"
      >Outline export<input
        type="file"
        accept=".zip,.json,.md,.markdown,application/zip"
        onchange={pick}
        disabled={reading}
        data-autofocus
      /></label
    >
    {#if reading}<p class="field-hint" role="status">Reading {fileName}…</p>{/if}
    {#if plan}
      <div class="import-summary" role="status">
        <p>
          <strong>{plural(plan.pages, 'page')}</strong> from {plural(plan.roots.length, 'collection')} ({plan.format ===
          'json'
            ? 'JSON'
            : 'Markdown'} export).
        </p>
        <ul class="import-notes">
          <li>
            Everything goes under a new page, “Imported from Outline”, that everyone in this space can open.
          </li>
          {#if plan.assets.size}<li>
              {plural(plan.assets.size, 'image and file', 'images and files')} ({formatBytes(assetBytes)})
              come along. Like chat attachments, anyone with a file’s link can open it.
            </li>{/if}
          {#each losses as l (l)}<li>{l}</li>{/each}
          {#if plan.unused}<li>
              {plural(plan.unused, 'other file')} in the zip, used by no document, {plan.unused === 1
                ? 'stays'
                : 'stay'} behind.
            </li>{/if}
        </ul>
      </div>
      {#if fits}<button class="button primary full" onclick={start}
          >Import {plural(plan.pages, 'page')}</button
        >{:else}<p class="error" role="alert">
          A space holds up to {MAX_PAGES} pages and this one has room for {Math.max(0, room - 1)} more. Export fewer
          collections from Outline, or import into another space.
        </p>{/if}
    {/if}
  {/if}
  {#if error}<p class="error" role="alert">{error}</p>{/if}
</Modal>

<style>
  .import-intro {
    margin: 0 0 12px;
    color: var(--muted);
    line-height: 1.5;
  }
  .import-summary,
  .import-done,
  .import-progress {
    margin: 4px 0 14px;
  }
  .import-summary p,
  .import-done p,
  .import-progress p {
    margin: 0 0 8px;
  }
  .import-notes,
  .import-failed ul {
    margin: 0 0 12px;
    padding-left: 18px;
    color: var(--muted);
    line-height: 1.5;
  }
  .import-failed {
    color: var(--danger, var(--text));
  }
  progress {
    width: 100%;
    accent-color: var(--accent);
  }
</style>
