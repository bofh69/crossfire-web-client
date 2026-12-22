<script lang="ts">
  import type { DependencyInfo } from "../lib/dependency_info";

  interface Props {
    onClose: () => void;
  }
  let { onClose }: Props = $props();

  /** Loaded when the dialog opens; the license texts are not small. */
  const dependencies = import("virtual:dependencies");
</script>

{#snippet dependencyRow(dep: DependencyInfo)}
  <li>
    <a href={dep.homepage} target="_blank" rel="noopener noreferrer">
      {dep.name}
    </a>
    {dep.version}
    {#if dep.repository && dep.repository !== dep.homepage}
      (<a href={dep.repository} target="_blank" rel="noopener noreferrer">
        source
      </a>)
    {/if}
    — {dep.license || "unknown license"}
    {#if dep.licenseText}
      <details>
        <summary>License text</summary>
        <pre class="license-text">{dep.licenseText}</pre>
      </details>
    {/if}
  </li>
{/snippet}

<div class="dialog-overlay">
  <div class="dialog dialog-wide about-dialog">
    <p class="dialog-title">About Crossfire Web Client</p>
    <p>
      A web-based client for <a
        href="http://crossfire.real-time.com/"
        target="_blank"
        rel="noopener noreferrer"
      >
        Crossfire
      </a>, the cooperative multi-player graphical RPG and adventure game.
    </p>
    <p>
      This client is based on the original
      <a
        href="http://crossfire.real-time.com/"
        target="_blank"
        rel="noopener noreferrer"
      >
        Crossfire GTK client
      </a>
      and reimplemented for the browser.
    </p>
    <p>
      Source code is available on
      <a
        href="https://github.com/bofh69/crossfire-web-client"
        target="_blank"
        rel="noopener noreferrer"
      >
        GitHub
      </a>.
    </p>
    <p class="dialog-credits">
      Built with
      <a href="https://svelte.dev/" target="_blank" rel="noopener noreferrer">
        Svelte
      </a>,
      <a href="https://vite.dev/" target="_blank" rel="noopener noreferrer">
        Vite
      </a>, and
      <a
        href="https://www.typescriptlang.org/"
        target="_blank"
        rel="noopener noreferrer"
      >
        TypeScript
      </a>.
    </p>
    <p>
      The font used is Modern Antiqua. Copyright (c) 2011, wmk69, (wmk69@o2.pl),
      with Reserved Font Names 'ModernAntiqua' and 'Modern Antiqua'.
    </p>
    <p>
      Other bundled fonts used by the client include Caveat, Fira Code, Fira
      Mono, Noto Sans Runic, and Uncial Antiqua.
    </p>
    <p>
      These fonts are distributed via Fontsource and licensed under the SIL Open
      Font License, Version 1.1.
    </p>
    <p>
      This license is available with a FAQ at:
      <a href="http://scripts.sil.org/OFL">OFL</a>.
    </p>
    <p>
      Gamepad button images are from
      <a
        href="https://kenney.nl/assets/input-prompts"
        target="_blank"
        rel="noopener noreferrer"
      >
        Input Prompts
      </a>
      by Kenney (<a
        href="https://www.kenney.nl/"
        target="_blank"
        rel="noopener noreferrer"
      >
        www.kenney.nl
      </a>), licensed under
      <a
        href="https://creativecommons.org/publicdomain/zero/1.0/"
        target="_blank"
        rel="noopener noreferrer"
      >
        CC0
      </a>.
    </p>
    <p class="dialog-title about-section">Open-source software</p>
    {#await dependencies}
      <p>Loading the list of dependencies…</p>
    {:then deps}
      <p>These packages are part of the client:</p>
      <ul class="dependency-list">
        {#each deps.bundled as dep (dep.name)}
          {@render dependencyRow(dep)}
        {/each}
      </ul>
      <details>
        <summary>Tools used to build and test the client</summary>
        <ul class="dependency-list">
          {#each deps.buildTools as dep (dep.name)}
            {@render dependencyRow(dep)}
          {/each}
        </ul>
      </details>
    {:catch}
      <p class="dialog-warn">The list of dependencies could not be loaded.</p>
    {/await}
    <div class="dialog-buttons">
      <button onclick={onClose}>Close</button>
    </div>
  </div>
</div>

<style>
  .about-dialog {
    max-height: 90vh;
    overflow-y: auto;
    box-sizing: border-box;
  }

  .about-section {
    margin-top: 1.2rem !important;
  }

  .dependency-list {
    margin: 0.4rem 0;
    padding-left: 1.2rem;
  }

  .dependency-list li {
    margin: 0.2rem 0;
  }

  details {
    margin: 0.3rem 0;
  }

  summary {
    cursor: pointer;
    color: var(--text-dim);
  }

  .license-text {
    max-height: 12rem;
    overflow: auto;
    padding: 0.5rem;
    background: var(--bg);
    border: 1px solid var(--border-light);
    font-size: 0.75rem;
    white-space: pre-wrap;
  }
</style>
