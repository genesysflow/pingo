<script lang="ts">
  // Settings → GitHub: connect the server's GitHub App to this space, and name the space's environments
  // (docs/WORK_PLAN.md, "GitHub"). Connecting goes through GitHub's sign-in, so only installations the admin's
  // own GitHub account can reach are offered.
  import { api, errorMessage, useMutation, useQuery, type EnvRule } from '../data';
  import Icon from './Icon.svelte';

  let { space }: { space: string } = $props();
  const status = useQuery(api.github.status, () => ({ space }));
  const authorize = useMutation(api.github.authorize),
    link = useMutation(api.github.link),
    unlink = useMutation(api.github.unlink),
    setEnvs = useMutation(api.github.setEnvs);
  let error = $state(''),
    saved = $state(false),
    envs = $state<EnvRule[]>([]),
    loadedEnvs = '[]';
  const g = $derived(status.data);
  // Take the server's list unless the form has edits of its own.
  $effect(() => {
    const server = JSON.stringify(g?.envs ?? []);
    if (server !== loadedEnvs && JSON.stringify(envs) === loadedEnvs) envs = (g?.envs ?? []).map((e) => ({ ...e }));
    loadedEnvs = server;
  });
  function run(p: Promise<unknown>) {
    error = '';
    p.catch((e) => (error = errorMessage(e)));
  }
  async function connect() {
    try {
      const url = await authorize({ space });
      if (url) location.href = url;
    } catch (e) {
      error = errorMessage(e);
    }
  }
  async function saveEnvs() {
    error = '';
    try {
      await setEnvs({
        space,
        envs: envs.map((e) => ({ name: e.name, branch: e.branch?.trim() || undefined })),
      });
      saved = true;
      setTimeout(() => (saved = false), 1500);
    } catch (e) {
      error = errorMessage(e);
    }
  }
</script>

{#if g}<div class="github-settings">
    <p class="settings-description">
      Name a task's key (like <code>FW-12</code>) in a branch or pull request title, and the task shows the pull
      request, moves when it opens and merges, and shows which environment it reached.
    </p>
    {#if !g.configured}<p class="settings-description">
        This server's GitHub App isn't set up yet. Whoever runs the server can follow “GitHub” in
        docs/SELF_HOSTING.md.
      </p>{:else}
      <h3>Connected accounts</h3>
      {#each g.installs as i (i.installation)}<div class="install-row">
          <Icon name="github" size={15} /><strong>{i.account}</strong>
          {#if g.canManage}<button
              class="button small"
              onclick={() => run(unlink({ space, installation: i.installation }))}>Disconnect</button
            >{/if}
        </div>{:else}<p class="muted tiny">No GitHub account is connected to this space.</p>{/each}
      {#if g.canManage}
        {#if g.returned && g.choices.length}<p class="settings-description">Pick what to connect:</p>
          {#each g.choices as c (c.installation)}<div class="install-row">
              <Icon name="github" size={15} /><strong>{c.account}</strong><button
                class="button small primary"
                onclick={() => run(link({ space, installation: c.installation }))}>Connect</button
              >
            </div>{/each}{:else if g.returned}<p class="settings-description">
            Your GitHub account can't reach another installation of the app. Install it first, then connect
            again.
          </p>{/if}
        <div class="inline-actions">
          {#if g.installUrl}<a class="button" href={g.installUrl} target="_blank" rel="noreferrer"
              ><Icon name="external" size={14} />Install on GitHub</a
            >{/if}<button class="button primary" onclick={connect}
            ><Icon name="github" size={14} />Connect GitHub</button
          >
        </div>
        <p class="muted tiny">
          Install the app on your organization or account first; connecting signs you in with GitHub to check
          you can reach it.
        </p>{/if}

      <h3>Environments</h3>
      <p class="settings-description">
        In promotion order. With a branch, a push to it counts as deploying it; otherwise a successful GitHub
        deployment to an environment of that name does.
      </p>
      {#each envs as env, i}<div class="env-row">
          <input
            aria-label="Environment name"
            placeholder="Staging"
            maxlength="40"
            bind:value={env.name}
            disabled={!g.canManage}
          /><input
            aria-label={`Branch for ${env.name || 'this environment'}`}
            placeholder="Branch (optional)"
            bind:value={env.branch}
            disabled={!g.canManage}
          />{#if g.canManage}<button
              class="icon-button"
              aria-label={`Remove ${env.name || 'environment'}`}
              onclick={() => (envs = envs.filter((_, j) => j !== i))}><Icon name="close" size={14} /></button
            >{/if}
        </div>{:else}<p class="muted tiny">No environments yet.</p>{/each}
      {#if g.canManage}<div class="inline-actions">
          <button
            class="button small"
            disabled={envs.length >= 10}
            onclick={() => (envs = [...envs, { name: '', branch: '' }])}><Icon name="plus" size={13} />Add environment</button
          ><button class="button small primary" onclick={saveEnvs}>{saved ? 'Saved' : 'Save environments'}</button>
        </div>{/if}
    {/if}
    {#if error}<p class="error" role="alert">{error}</p>{/if}
  </div>{/if}

<style>
  .install-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 0;
    font-size: 14px;
  }
  .install-row strong {
    flex: 1;
  }
  .env-row {
    display: grid;
    grid-template-columns: 1fr 1fr auto;
    gap: 8px;
    align-items: center;
    margin: 6px 0;
  }
  .env-row input {
    min-width: 0;
    font-size: 14px;
  }
  .inline-actions {
    display: flex;
    gap: 8px;
    margin: 10px 0 6px;
  }
  code {
    font-family: var(--font-mono);
    font-size: 12.5px;
  }
</style>
