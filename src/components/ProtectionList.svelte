<script lang="ts">
  import { onMount } from "svelte";
  import { playerStats } from "../lib/commands";
  import type { Stats } from "../lib/protocol";
  import { gameEvents } from "../lib/events";

  // Names for each resistance slot, matching the server's CS_STAT_RESIST_START
  // index order (index 0 = physical/armor, 1 = magic, …, 17 = blind).
  const RESIST_NAMES: string[] = [
    "Physical",
    "Magic",
    "Fire",
    "Electric",
    "Cold",
    "Confusion",
    "Acid",
    "Drain",
    "Ghost Hit",
    "Poison",
    "Slow",
    "Paralysis",
    "Turn Undead",
    "Fear",
    "Deplete",
    "Death",
    "Holy Word",
    "Blind",
  ];

  interface ProtectionEntry {
    index: number;
    name: string;
    value: number;
  }

  let protections: ProtectionEntry[] = $state([]);

  function updateProtections(stats: Stats) {
    const entries: ProtectionEntry[] = [];
    for (let i = 0; i < RESIST_NAMES.length; i++) {
      entries.push({
        index: i,
        name: RESIST_NAMES[i]!,
        value: stats.resists[i] ?? 0,
      });
    }
    protections = entries;
  }

  // Initialize with whatever data has already arrived before this component mounted.
  onMount(() => {
    updateProtections(playerStats);
    const unsub = gameEvents.on("statsUpdate", () =>
      updateProtections(playerStats),
    );
    return unsub;
  });
</script>

<div class="protection-list">
  <h3
    data-ui-nav-entry="protections"
    data-ui-nav-id="ui-panel-protections"
    data-ui-nav-panel="protections"
  >
    Protections
  </h3>
  <div class="protections-scroll">
    <table>
      <thead>
        <tr>
          <th>Protection</th>
          <th>%</th>
        </tr>
      </thead>
      <tbody>
        {#each protections as prot (prot.index)}
          <tr
            data-ui-nav-id={`ui-protection-${prot.index}`}
            data-ui-nav-group="protection-list"
            data-ui-nav-group-policy="vertical"
            data-ui-nav-panel="protections"
          >
            <td class="prot-name">{prot.name}</td>
            <td
              class={[
                "prot-value",
                { positive: prot.value > 0, negative: prot.value < 0 },
              ]}
            >
              {prot.value > 0 ? "+" : ""}{prot.value}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
</div>

<style>
  .protection-list {
    background: var(--bg-panel);
    border: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    height: 100%;
    overflow: hidden;
  }

  h3 {
    margin: 0;
    padding: 0.4rem 0.5rem;
    color: var(--text-warm);
    font-size: 0.8rem;
    background: var(--bg-mid);
  }

  .protections-scroll {
    flex: 1;
    overflow-y: auto;
  }

  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.75rem;
  }

  thead th {
    position: sticky;
    top: 0;
    background: var(--bg-mid);
    color: #999;
    text-align: left;
    padding: 0.3rem 0.4rem;
    border-bottom: 1px solid var(--border);
    font-weight: normal;
  }

  tr {
    color: var(--text);
  }

  tr:hover {
    background: var(--bg-lighter);
  }

  td {
    padding: 0.25rem 0.4rem;
  }

  .prot-name {
    color: #aaccff;
  }

  .prot-value {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }

  .positive {
    color: #88ff88;
  }

  .negative {
    color: var(--danger-text);
  }
</style>
