<script lang="ts">
  import { tick } from "svelte";
  import {
    getMusicVolume,
    getSfxVolume,
    setMusicVolume,
    setSfxVolume,
  } from "../../lib/sound";
  import { reloadPage } from "../../lib/disconnect";
  import { gameEvents } from "../../lib/events";
  import { useConfig, wantConfig, saveCurrentConfig } from "../../lib/init";
  import { exportConfigBackup, importConfigBackup } from "../../lib/storage";
  import {
    clientIsConnected,
    persistFacesetForNextConnection,
    getConfiguredFacesetForCurrentServer,
  } from "../../lib/client";
  import {
    getAvailableFacesets,
    getCurrentFaceset,
    hasFacesetInfo,
  } from "../../lib/image";
  import {
    getConfiguredNdiColors,
    getDefaultNdiColor,
    getInfoPanelBackgroundColor,
    INFO_PANEL_BACKGROUND_DEFAULT,
    NDI_COLOR_DEFINITIONS,
    setInfoPanelColors,
  } from "../../lib/markup";
  import type { FaceSet } from "../../lib/protocol";
  import { MSG_TYPE_CLIENT, MSG_TYPE_CLIENT_NOTICE } from "../../lib/protocol";
  import { isUiNavEnabled } from "../../lib/ui_nav";

  interface Props {
    fading: boolean;
    isOpen: boolean;
    onToggle: () => void;
    onClose: () => void;
  }
  let { fading, isOpen, onToggle, onClose }: Props = $props();

  let musicVolume = $state(getMusicVolume());
  let sfxVolume = $state(getSfxVolume());
  let confirmClickApply = $state(useConfig.confirmClickApply);
  let fogGrayscale = $state(useConfig.fogGrayscale);
  let hideEmptyHotbar = $state(useConfig.hideEmptyHotbar);
  let darknessInterpolation = $state(useConfig.darknessInterpolation);
  let showColorsDialog = $state(false);
  let editableBackgroundColor = $state(INFO_PANEL_BACKGROUND_DEFAULT);
  let editableNdiColors = $state<Record<number, string>>({});
  let selectedColorTarget = $state("background");
  let selectedColorInput: HTMLInputElement | undefined = $state();
  let restoreFileInput: HTMLInputElement | undefined = $state();
  let showRestoreConfirmDialog = $state(false);
  let pendingRestoreData: unknown = $state(null);
  let availableFacesets = $state<FaceSet[]>([]);
  let selectedFaceset = $state("0");

  function updateMusicVolume(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const volume = Number(input.value);
    setMusicVolume(volume);
    musicVolume = getMusicVolume();
  }

  function updateSfxVolume(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const volume = Number(input.value);
    setSfxVolume(volume);
    sfxVolume = getSfxVolume();
  }

  /**
   * Close the menu after a setting was changed, unless the UI is navigated
   * with keyboard or gamepad: then the menu stays open with the focus on the
   * entry, so more settings can be changed.
   */
  function closeAfterSettingChange() {
    if (!isUiNavEnabled()) onClose();
  }

  function toggleConfirmClickApply() {
    confirmClickApply = !confirmClickApply;
    useConfig.confirmClickApply = confirmClickApply;
    wantConfig.confirmClickApply = confirmClickApply;
    saveCurrentConfig();
    closeAfterSettingChange();
  }

  function toggleHideEmptyHotbar() {
    hideEmptyHotbar = !hideEmptyHotbar;
    useConfig.hideEmptyHotbar = hideEmptyHotbar;
    wantConfig.hideEmptyHotbar = hideEmptyHotbar;
    saveCurrentConfig();
    // The game layout shows or hides the hotbar on hotbar updates.
    gameEvents.emit("hotbarUpdate");
    closeAfterSettingChange();
  }

  function toggleFogGrayscale() {
    fogGrayscale = !fogGrayscale;
    useConfig.fogGrayscale = fogGrayscale;
    wantConfig.fogGrayscale = fogGrayscale;
    saveCurrentConfig();
    closeAfterSettingChange();
  }

  function toggleDarknessInterpolation() {
    darknessInterpolation = !darknessInterpolation;
    useConfig.darknessInterpolation = darknessInterpolation;
    wantConfig.darknessInterpolation = darknessInterpolation;
    saveCurrentConfig();
    closeAfterSettingChange();
  }

  function handleZoomIn() {
    gameEvents.emit("zoomIn");
  }

  function handleZoomOut() {
    gameEvents.emit("zoomOut");
  }

  function handleZoomReset() {
    gameEvents.emit("zoomReset");
    closeAfterSettingChange();
  }

  function facesetLabel(faceset: FaceSet): string {
    if (faceset.fullname) return faceset.fullname;
    if (faceset.comment) return faceset.comment;
    if (faceset.prefix) return faceset.prefix;
    return `Faceset ${faceset.setnum}`;
  }

  function refreshFacesets() {
    const facesets = getAvailableFacesets();
    let preferredFaceset =
      getConfiguredFacesetForCurrentServer() ?? getCurrentFaceset();
    const availableSetnums = new Set(facesets.map((f) => f.setnum));
    if (facesets.length > 0 && !availableSetnums.has(preferredFaceset)) {
      preferredFaceset = facesets[0]!.setnum;
    }
    availableFacesets = facesets;
    selectedFaceset = String(preferredFaceset);
  }

  function changeFaceset(event: Event) {
    const nextFaceset = Number(
      (event.currentTarget as HTMLSelectElement).value,
    );
    if (!Number.isFinite(nextFaceset)) return;
    selectedFaceset = String(nextFaceset);
    if (persistFacesetForNextConnection(nextFaceset)) {
      const chosen = availableFacesets.find((f) => f.setnum === nextFaceset);
      const label = chosen ? facesetLabel(chosen) : String(nextFaceset);
      gameEvents.emit(
        "drawExtInfo",
        0,
        MSG_TYPE_CLIENT,
        MSG_TYPE_CLIENT_NOTICE,
        `Faceset set to "${label}". The change will take effect on the next connection.`,
      );
    }
  }

  function backupConfig() {
    const backup = exportConfigBackup();
    const blob = new Blob([JSON.stringify(backup, null, 2)], {
      type: "application/json",
    });
    const formattedDateTime = new Date()
      .toISOString()
      .substring(0, 19)
      .replace(/:/g, "-");
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `crossfire-config-backup-v${backup.version}-${formattedDateTime}.json`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    onClose();
  }

  function restoreConfig() {
    restoreFileInput?.click();
    onClose();
  }

  async function handleRestoreFileSelected(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;

    try {
      const text = await file.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        throw new Error(
          "The selected file is not a valid JSON configuration backup.",
        );
      }
      pendingRestoreData = parsed;
      showRestoreConfirmDialog = true;
    } catch (error) {
      showRestoreError(error);
    } finally {
      input.value = "";
    }
  }

  function confirmRestoreConfig() {
    if (pendingRestoreData === null || pendingRestoreData === undefined) {
      showRestoreConfirmDialog = false;
      return;
    }
    try {
      importConfigBackup(pendingRestoreData);
      reloadPage();
    } catch (error) {
      showRestoreError(error);
      pendingRestoreData = null;
      showRestoreConfirmDialog = false;
    }
  }

  function showRestoreError(error: unknown) {
    const message =
      error instanceof Error ? error.message : "Unknown restore error.";
    alert(`Failed to restore configuration: ${message}`);
  }

  function cancelRestoreConfig() {
    pendingRestoreData = null;
    showRestoreConfirmDialog = false;
  }

  async function openColorsDialog() {
    editableBackgroundColor = getInfoPanelBackgroundColor();
    editableNdiColors = getConfiguredNdiColors();
    selectedColorTarget = "background";
    showColorsDialog = true;
    await tick();
    selectedColorInput?.focus();
    onClose();
  }

  function closeColorsDialog() {
    showColorsDialog = false;
  }

  function handleDialogKeydown(event: KeyboardEvent) {
    if (
      (showColorsDialog || showRestoreConfirmDialog) &&
      event.key === "Escape"
    ) {
      event.preventDefault();
      event.stopPropagation();
      if (showColorsDialog) closeColorsDialog();
      if (showRestoreConfirmDialog) cancelRestoreConfig();
    }
  }

  function saveColors() {
    setInfoPanelColors(editableBackgroundColor, editableNdiColors);
    showColorsDialog = false;
  }

  function resetAllEditableColorsToDefaults() {
    const next: Record<number, string> = {};
    for (const def of NDI_COLOR_DEFINITIONS) {
      next[def.id] = def.defaultColor;
    }
    editableNdiColors = next;
    editableBackgroundColor = INFO_PANEL_BACKGROUND_DEFAULT;
  }

  function resetEditableBackgroundToDefault() {
    editableBackgroundColor = INFO_PANEL_BACKGROUND_DEFAULT;
  }

  function resetEditableColorToDefault(ndi: number) {
    editableNdiColors = {
      ...editableNdiColors,
      [ndi]: getDefaultNdiColor(ndi),
    };
  }

  function getSelectedNdiId(): number | null {
    if (!selectedColorTarget.startsWith("ndi:")) return null;
    return Number(selectedColorTarget.substring(4));
  }

  function getSelectedColorValue(): string {
    const selectedNdiId = getSelectedNdiId();
    if (selectedNdiId === null) return editableBackgroundColor;
    return (
      editableNdiColors[selectedNdiId] ?? getDefaultNdiColor(selectedNdiId)
    );
  }

  function getSelectedColorName(): string {
    const selectedNdiId = getSelectedNdiId();
    if (selectedNdiId === null) return "BACKGROUND";
    const def = NDI_COLOR_DEFINITIONS.find(
      (entry) => entry.id === selectedNdiId,
    );
    return def?.name ?? "UNKNOWN";
  }

  function getSelectedExampleTextColor(): string {
    const selectedNdiId = getSelectedNdiId();
    if (selectedNdiId === null) return "#e0e0e0";
    return (
      editableNdiColors[selectedNdiId] ?? getDefaultNdiColor(selectedNdiId)
    );
  }

  function updateSelectedColor(event: Event) {
    const value = (event.currentTarget as HTMLInputElement).value;
    const selectedNdiId = getSelectedNdiId();
    if (selectedNdiId === null) {
      editableBackgroundColor = value;
      return;
    }
    editableNdiColors = {
      ...editableNdiColors,
      [selectedNdiId]: value,
    };
  }

  function resetSelectedColorToDefault() {
    const selectedNdiId = getSelectedNdiId();
    if (selectedNdiId === null) {
      resetEditableBackgroundToDefault();
      return;
    }
    resetEditableColorToDefault(selectedNdiId);
  }

  /** Returns true while the colors configuration dialog is open. */
  export function isDialogActive(): boolean {
    return showColorsDialog || showRestoreConfirmDialog;
  }

  $effect(() => {
    if (isOpen) refreshFacesets();
  });

  $effect(() => {
    const unsub = gameEvents.on("facesetInfoUpdated", refreshFacesets);
    return unsub;
  });

  $effect(() => {
    const unsub = gameEvents.on("disconnect", refreshFacesets);
    return unsub;
  });
</script>

<svelte:window onkeydown={handleDialogKeydown} />

<div class="menu-item">
  <button
    class="menu-button"
    data-ui-nav-group="menubar"
    data-ui-nav-group-policy="horizontal"
    data-ui-nav-id="ui-menu-config"
    data-ui-nav-panel="menubar"
    onclick={onToggle}
    oncontextmenu={(e) => {
      e.preventDefault();
      onToggle();
    }}
  >
    Config
  </button>
  {#if isOpen}
    <div class={["dropdown", { fading }]} data-ui-nav-scope="ui-menu-config">
      <div class="slider-row">
        <label for="music-volume">Music</label>
        <input
          id="music-volume"
          type="range"
          data-ui-nav-id="ui-menu-config-music-volume"
          data-ui-nav-panel="menubar"
          min="0"
          max="100"
          step="1"
          value={musicVolume}
          oninput={updateMusicVolume}
          onclick={(e) => e.stopPropagation()}
        />
        <span>{musicVolume}%</span>
      </div>
      <div class="slider-row">
        <label for="sfx-volume">Sound Effects</label>
        <input
          id="sfx-volume"
          type="range"
          data-ui-nav-id="ui-menu-config-sfx-volume"
          data-ui-nav-panel="menubar"
          min="0"
          max="100"
          step="1"
          value={sfxVolume}
          oninput={updateSfxVolume}
          onclick={(e) => e.stopPropagation()}
        />
        <span>{sfxVolume}%</span>
      </div>
      <div class="separator"></div>
      <button
        data-ui-nav-id="ui-menu-config-colors"
        data-ui-nav-panel="menubar"
        onclick={openColorsDialog}
        oncontextmenu={(e) => {
          e.preventDefault();
          openColorsDialog();
        }}
      >
        Colors
      </button>
      <div class="separator"></div>
      <button
        data-ui-nav-id="ui-menu-config-fog"
        data-ui-nav-panel="menubar"
        onclick={toggleFogGrayscale}
        oncontextmenu={(e) => {
          e.preventDefault();
          toggleFogGrayscale();
        }}
      >
        {fogGrayscale
          ? "Disable Desaturated Fog of War"
          : "Enable Desaturated Fog of War"}
      </button>
      <button
        data-ui-nav-id="ui-menu-config-darkness"
        data-ui-nav-panel="menubar"
        onclick={toggleDarknessInterpolation}
        oncontextmenu={(e) => {
          e.preventDefault();
          toggleDarknessInterpolation();
        }}
      >
        {darknessInterpolation
          ? "Disable Darkness Interpolation"
          : "Enable Darkness Interpolation"}
      </button>
      <div class="separator"></div>
      <button
        data-ui-nav-id="ui-menu-config-confirm-click-apply"
        data-ui-nav-panel="menubar"
        title="When on, an item clicked in the inventory or ground list is only applied by a second click"
        onclick={toggleConfirmClickApply}
        oncontextmenu={(e) => {
          e.preventDefault();
          toggleConfirmClickApply();
        }}
      >
        {confirmClickApply
          ? "Apply Items With One Click"
          : "Click Items Twice to Apply"}
      </button>
      <button
        data-ui-nav-id="ui-menu-config-hide-empty-hotbar"
        data-ui-nav-panel="menubar"
        title="Whether the F1–F12 hotbar is shown before anything is added to it"
        onclick={toggleHideEmptyHotbar}
        oncontextmenu={(e) => {
          e.preventDefault();
          toggleHideEmptyHotbar();
        }}
      >
        {hideEmptyHotbar ? "Always Show Hotbar" : "Hide Hotbar While Empty"}
      </button>
      <div class="separator"></div>
      <button
        data-ui-nav-id="ui-menu-config-zoom-in"
        data-ui-nav-panel="menubar"
        onclick={handleZoomIn}
        oncontextmenu={(e) => {
          e.preventDefault();
          handleZoomIn();
        }}
      >
        Zoom In
      </button>
      <button
        data-ui-nav-id="ui-menu-config-zoom-out"
        data-ui-nav-panel="menubar"
        onclick={handleZoomOut}
        oncontextmenu={(e) => {
          e.preventDefault();
          handleZoomOut();
        }}
      >
        Zoom Out
      </button>
      <button
        data-ui-nav-id="ui-menu-config-zoom-reset"
        data-ui-nav-panel="menubar"
        title="Size the map tiles to fit the window again (Ctrl+wheel over the map also zooms)"
        onclick={handleZoomReset}
        oncontextmenu={(e) => {
          e.preventDefault();
          handleZoomReset();
        }}
      >
        Automatic Zoom
      </button>
      <div class="separator"></div>
      {#if clientIsConnected() && hasFacesetInfo() && availableFacesets.length > 0}
        <div class="faceset-row">
          <label for="faceset-select">Faceset</label>
          <select
            id="faceset-select"
            data-ui-nav-id="ui-menu-config-faceset"
            data-ui-nav-panel="menubar"
            value={selectedFaceset}
            onchange={changeFaceset}
          >
            {#each availableFacesets as faceset}
              <option value={String(faceset.setnum)} title={faceset.comment}>
                {facesetLabel(faceset)}
              </option>
            {/each}
          </select>
        </div>
        <div class="separator"></div>
      {/if}
      <button
        data-ui-nav-id="ui-menu-config-backup"
        data-ui-nav-panel="menubar"
        onclick={backupConfig}
        oncontextmenu={(e) => {
          e.preventDefault();
          backupConfig();
        }}
      >
        Backup Config…
      </button>
      <button
        data-ui-nav-id="ui-menu-config-restore"
        data-ui-nav-panel="menubar"
        onclick={restoreConfig}
        oncontextmenu={(e) => {
          e.preventDefault();
          restoreConfig();
        }}
      >
        Restore Config…
      </button>
    </div>
  {/if}
</div>

<input
  type="file"
  accept="application/json,.json"
  bind:this={restoreFileInput}
  onchange={handleRestoreFileSelected}
  style="display: none"
/>

{#if showColorsDialog}
  <div class="dialog-overlay">
    <div class="dialog dialog-widest colors-dialog">
      <p class="dialog-title">InfoPanel Colors</p>

      <div class="color-editor">
        <label class="editor-label" for="color-target">Color</label>
        <select id="color-target" bind:value={selectedColorTarget}>
          <option value="background">Background</option>
          {#each NDI_COLOR_DEFINITIONS as def}
            <option value={`ndi:${def.id}`}>{def.name}</option>
          {/each}
        </select>
        <input
          type="color"
          value={getSelectedColorValue()}
          oninput={updateSelectedColor}
          bind:this={selectedColorInput}
        />
        <button onclick={resetSelectedColorToDefault}>Default</button>
      </div>

      <div class="preview-area" style:background={editableBackgroundColor}>
        <p class="selected-preview-label">
          Selected color: <strong>{getSelectedColorName()}</strong>
        </p>
        <p
          class="selected-preview-text"
          style:color={getSelectedExampleTextColor()}
        >
          The quick brown fox jumps over the lazy dragon.
        </p>
        {#each NDI_COLOR_DEFINITIONS as def}
          <div class="preview-line">
            <span
              class="preview-name"
              style:color={editableNdiColors[def.id] ?? def.defaultColor}
            >
              {def.name}
            </span>
            <span style:color={editableNdiColors[def.id] ?? def.defaultColor}>
              The quick brown fox jumps over the lazy dragon.
            </span>
          </div>
        {/each}
      </div>

      <div class="dialog-buttons">
        <button onclick={resetAllEditableColorsToDefaults}>
          Reset All to Defaults
        </button>
        <button onclick={saveColors} class="btn-primary">Save</button>
        <button onclick={closeColorsDialog}>Cancel</button>
      </div>
    </div>
  </div>
{/if}

{#if showRestoreConfirmDialog}
  <div class="dialog-overlay">
    <div class="dialog">
      <p class="dialog-title">Restore Config</p>
      <p class="dialog-prompt">
        Replace all saved configuration with the selected backup file?
      </p>
      <div class="dialog-buttons">
        <button class="btn-primary" onclick={confirmRestoreConfig}>
          Restore
        </button>
        <button onclick={cancelRestoreConfig}>Cancel</button>
      </div>
    </div>
  </div>
{/if}

<style>
  .separator {
    height: 1px;
    background: var(--border-mid);
    margin: 0.25rem 0;
  }

  .slider-row {
    display: grid;
    grid-template-columns: 1fr minmax(90px, 120px) 4ch;
    align-items: center;
    gap: 0.4rem;
    padding: 0.25rem 0.5rem;
    color: var(--text);
    font-size: 0.75rem;
    white-space: nowrap;
  }

  .slider-row label {
    cursor: default;
  }

  .slider-row input {
    width: 100%;
  }

  .slider-row span {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }

  .faceset-row {
    display: grid;
    grid-template-columns: 1fr;
    gap: 0.2rem;
    padding: 0.25rem 0.5rem;
    color: var(--text);
    font-size: 0.75rem;
  }

  .faceset-row label {
    cursor: default;
  }

  .faceset-row select {
    width: 100%;
    min-width: 14rem;
    padding: 0.2rem 0.35rem;
    border: 1px solid var(--border-light);
    border-radius: 3px;
    background: var(--bg-lighter);
    color: var(--text);
    font-family: var(--mono);
    font-size: 0.75rem;
  }

  .colors-dialog {
    max-width: min(760px, 95vw);
  }

  .color-editor {
    display: grid;
    grid-template-columns: auto minmax(170px, 1fr) auto auto;
    gap: 0.5rem;
    align-items: center;
    margin: 0.5rem 0 0.8rem;
    border: 1px solid var(--border-mid);
    border-radius: 3px;
    padding: 0.5rem;
    background: var(--bg-panel);
  }

  .editor-label {
    font-family: var(--mono);
    font-size: 0.78rem;
    color: var(--text);
  }

  .color-editor select {
    padding: 0.35rem 0.5rem;
    border: 1px solid var(--border-light);
    border-radius: 3px;
    background: var(--bg-lighter);
    color: var(--text);
    font-family: var(--mono);
    font-size: 0.78rem;
  }

  .color-editor input[type="color"] {
    width: 44px;
    height: 24px;
    padding: 0;
    border: 1px solid var(--border-mid);
    border-radius: 3px;
    background: transparent;
    cursor: pointer;
  }

  .color-editor button {
    padding: 0.2rem 0.5rem;
    border: 1px solid var(--border-light);
    border-radius: 3px;
    background: var(--border);
    color: var(--text);
    cursor: pointer;
    font-size: 0.75rem;
  }

  .color-editor button:hover {
    background: var(--border-mid);
  }

  .preview-area {
    border: 1px solid var(--border-mid);
    border-radius: 3px;
    padding: 0.6rem;
    font-family: var(--mono);
    font-size: 0.78rem;
    min-height: 180px;
  }

  .preview-line {
    display: flex;
    gap: 0.75rem;
    padding: 0.1rem 0;
    line-height: 1.35;
  }

  .preview-name {
    min-width: 112px;
    font-weight: bold;
  }

  .selected-preview-label {
    margin: 0 0 0.35rem;
    color: var(--text);
    font-size: 0.75rem;
  }

  .selected-preview-text {
    margin: 0 0 0.6rem;
    font-weight: bold;
  }
</style>
