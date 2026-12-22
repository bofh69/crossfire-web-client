<script lang="ts">
  import { onMount } from "svelte";
  import PickupMenu from "./PickupMenu.svelte";
  import ConnectionMenu from "./menus/ConnectionMenu.svelte";
  import ConfigMenu from "./menus/ConfigMenu.svelte";
  import InfoMenu from "./menus/InfoMenu.svelte";
  import KeyboardMenu from "./menus/KeyboardMenu.svelte";
  import GamepadMenu from "./menus/GamepadMenu.svelte";
  import { gameEvents } from "../lib/events";
  import { getLatestPickupMode } from "../lib/commands";
  import { recordUiInteraction } from "../lib/websocket-recording";

  let activeMenu = $state<string | null>(null);
  let pickupMenu: PickupMenu | undefined = $state();
  let keyboardMenu: KeyboardMenu | undefined = $state();
  let gamepadMenu: GamepadMenu | undefined = $state();
  let configMenu: ConfigMenu | undefined = $state();
  let infoMenu: InfoMenu | undefined = $state();

  /** Milliseconds after the cursor leaves the menu-bar before the open dropdown closes. */
  const MENU_FADE_MS = 2000;

  let menuFading = $state(false);
  let menuFadeTimer: ReturnType<typeof setTimeout> | null = null;

  /** Persist the pickup mode so it survives menu close/reopen. */
  let currentPickupMode = $state(getLatestPickupMode());

  /** The currently readied range item (spell, skill, bow, etc.). */
  let currentRange = $state("");

  onMount(() => {
    const cleanups = [
      gameEvents.on("pickupUpdate", setPickupMode),
      gameEvents.on("statsUpdate", (stats) => {
        if (stats.range !== undefined) currentRange = stats.range;
      }),
    ];
    return () => {
      for (const unsub of cleanups) unsub();
    };
  });

  function setPickupMode(mode: number) {
    currentPickupMode = mode >>> 0;
    pickupMenu?.setPickupMode(currentPickupMode);
  }

  function toggleMenu(menu: string) {
    clearMenuFadeTimer();
    menuFading = false;
    activeMenu = activeMenu === menu ? null : menu;
  }

  function closeMenu() {
    clearMenuFadeTimer();
    menuFading = false;
    activeMenu = null;
  }

  function clearMenuFadeTimer() {
    if (menuFadeTimer !== null) {
      clearTimeout(menuFadeTimer);
      menuFadeTimer = null;
    }
  }

  function handleMenuBarMouseLeave() {
    if (activeMenu === null) return;
    menuFading = true;
    menuFadeTimer = setTimeout(() => {
      activeMenu = null;
      menuFading = false;
      menuFadeTimer = null;
    }, MENU_FADE_MS);
  }

  function handleMenuBarMouseEnter() {
    clearMenuFadeTimer();
    menuFading = false;
  }

  function handleMenuBarClick(e: MouseEvent) {
    e.stopPropagation();
    const target = e.target as Element | null;
    const button = target?.closest<HTMLButtonElement>("button");
    if (!button) return;
    if (!button.closest(".dropdown")) return;
    const menuItem = button.closest(".menu-item");
    const menuButton =
      menuItem?.querySelector<HTMLButtonElement>(":scope > .menu-button") ??
      null;
    const menuLabel = menuButton?.textContent?.trim() ?? "";
    const entryLabel = button.textContent?.trim() ?? "";
    if (!menuLabel || !entryLabel) return;
    recordUiInteraction("menuSelect", {
      menuLabel,
      menuId: menuButton?.dataset.uiNavId ?? "",
      entryLabel,
      entryId: button.dataset.uiNavId ?? "",
    });
  }

  $effect(() => {
    if (activeMenu === null) return;
    const rafId = requestAnimationFrame(() => {
      assignOpenDropdownUiNavAttrs();
    });
    return () => cancelAnimationFrame(rafId);
  });

  function assignOpenDropdownUiNavAttrs() {
    for (const menuButton of document.querySelectorAll<HTMLButtonElement>(
      ".menu-bar > .menu-item > .menu-button[data-ui-nav-id]",
    )) {
      const menuItem = menuButton.closest(".menu-item");
      const dropdown = menuItem?.querySelector<HTMLElement>(".dropdown");
      if (!dropdown) continue;
      const dropdownGroup = `${menuButton.dataset.uiNavId}-dropdown`;
      for (const dropdownButton of dropdown.querySelectorAll<HTMLButtonElement>(
        "button",
      )) {
        dropdownButton.dataset.uiNavGroup ||= dropdownGroup;
        dropdownButton.dataset.uiNavGroupPolicy ||= "vertical";
        dropdownButton.dataset.uiNavPanel ||= "menubar";
      }
    }
  }

  /** Returns true while the next key press is captured to (un)bind it. */
  export function isCapturingKey(): boolean {
    return keyboardMenu?.isCapturingKey() ?? false;
  }

  /** Returns true while any key-capture, confirm, or about dialog is showing. */
  export function isDialogActive(): boolean {
    return (
      (keyboardMenu?.isDialogActive() ?? false) ||
      (gamepadMenu?.isDialogActive() ?? false) ||
      (configMenu?.isDialogActive() ?? false) ||
      (infoMenu?.isDialogActive() ?? false)
    );
  }

  /**
   * Handles Escape: closes an open dialog first, otherwise an open dropdown.
   *
   * @returns True if something was closed.
   */
  export function handleEscape(): boolean {
    if (
      keyboardMenu?.cancelDialog() ||
      gamepadMenu?.cancelDialog() ||
      infoMenu?.cancelDialog()
    ) {
      return true;
    }
    if (activeMenu !== null) {
      closeMenu();
      return true;
    }
    return false;
  }

  /** Whether one of the menu-bar dropdowns is open. */
  export function hasOpenMenu(): boolean {
    return activeMenu !== null;
  }

  /** Close the open menu-bar dropdown, if any. */
  export function closeOpenMenu(): void {
    closeMenu();
  }
</script>

<svelte:window onclick={closeMenu} />

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="menu-bar"
  onclick={handleMenuBarClick}
  onmouseenter={handleMenuBarMouseEnter}
  onmouseleave={handleMenuBarMouseLeave}
>
  <ConnectionMenu
    fading={menuFading}
    isOpen={activeMenu === "file"}
    onToggle={() => toggleMenu("file")}
    onClose={closeMenu}
  />

  <div class="menu-item">
    <button
      class="menu-button"
      data-ui-nav-entry="menubar"
      data-ui-nav-group="menubar"
      data-ui-nav-group-policy="horizontal"
      data-ui-nav-id="ui-menu-pickup"
      data-ui-nav-panel="menubar"
      onclick={() => toggleMenu("pickup")}
      oncontextmenu={(e) => {
        e.preventDefault();
        toggleMenu("pickup");
      }}
    >
      Pickup
    </button>
    {#if activeMenu === "pickup"}
      <!-- svelte-ignore a11y_click_events_have_key_events -->
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        class="dropdown"
        data-ui-nav-scope="ui-menu-pickup"
        class:fading={menuFading}
        onclick={(e: MouseEvent) => e.stopPropagation()}
      >
        <PickupMenu bind:this={pickupMenu} initialMode={currentPickupMode} />
      </div>
    {/if}
  </div>

  <KeyboardMenu
    bind:this={keyboardMenu}
    fading={menuFading}
    isOpen={activeMenu === "keyboard"}
    onToggle={() => toggleMenu("keyboard")}
    onClose={closeMenu}
  />
  <GamepadMenu
    bind:this={gamepadMenu}
    fading={menuFading}
    isOpen={activeMenu === "gamepad"}
    onToggle={() => toggleMenu("gamepad")}
    onClose={closeMenu}
  />
  <ConfigMenu
    bind:this={configMenu}
    fading={menuFading}
    isOpen={activeMenu === "config"}
    onToggle={() => toggleMenu("config")}
    onClose={closeMenu}
  />
  <InfoMenu
    bind:this={infoMenu}
    fading={menuFading}
    isOpen={activeMenu === "help"}
    onToggle={() => toggleMenu("help")}
    onClose={closeMenu}
  />

  <div class="spacer"></div>
  {#if currentRange}
    <span class="range-label">{currentRange}</span>
  {/if}
  <span class="title">Crossfire</span>
</div>

<style>
  .menu-bar {
    display: flex;
    align-items: center;
    background: var(--bg-mid);
    border-bottom: 1px solid var(--border);
    height: 28px;
    padding: 0 0.25rem;
    font-size: 0.8rem;
    user-select: none;
  }

  .spacer {
    flex: 1;
  }

  .range-label {
    color: #a0b0c0;
    font-size: 0.75rem;
    padding-right: 0.75rem;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 200px;
  }

  .title {
    color: var(--accent);
    font-size: 0.75rem;
    padding-right: 0.5rem;
  }
</style>
