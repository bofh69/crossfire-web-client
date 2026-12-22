<script lang="ts">
  import { onMount } from "svelte";
  import {
    isGamepadConnected,
    setButtonCommand,
    removeButtonCommand,
    resetGamepadBindings,
    startAxisConfig,
    cancelAxisConfig,
    acceptAxisConfig,
    getAxisTestDirection,
    startButtonConfig,
    cancelButtonConfig,
    getButtonCommand,
    getButtonMappings,
    getControllerFamily,
    getStickConfig,
    saveGamepadButtonScopes,
    getActiveProfileName,
    type AxisConfigTarget,
    type AxisConfigStep,
    type ButtonMapping,
  } from "../../lib/gamepad";
  import { formatCommands } from "../../lib/command_list";
  import { buttonLabel, type ButtonId } from "../../lib/gamepad_buttons";
  import GamepadButtonGlyph from "../GamepadButtonGlyph.svelte";
  import { getLastCommand } from "../../lib/player";
  import { gameEvents } from "../../lib/events";
  import { directionName } from "../../lib/directions";

  type DialogMode =
    | "idle"
    | "gp-show-bindings"
    | "gp-axis-config"
    | "gp-button-capture"
    | "gp-button-confirm"
    | "bind-cmd-gp-input"
    | "bind-cmd-gp-capture"
    | "bind-cmd-gp-confirm";

  interface Props {
    fading: boolean;
    isOpen: boolean;
    onToggle: () => void;
    onClose: () => void;
  }
  let { fading, isOpen, onToggle, onClose }: Props = $props();

  let dialogMode = $state<DialogMode>("idle");
  let dialogCommand = $state("");
  /** Add the command after the button's current commands instead of replacing them. */
  let dialogAppend = $state(false);
  let gpAxisTarget = $state<AxisConfigTarget>("walk");
  let gpAxisStep = $state<AxisConfigStep>("move-north");
  let gpAxisTestDir = $state(0);
  let gpAxisTestTimer: ReturnType<typeof setInterval> | null = null;
  let gpCapturedButton = $state<ButtonId | null>(null);
  let gpButtonExistingCmd = $state<string | null>(null);

  let gpMappingsSnapshot = $state<readonly ButtonMapping[]>([]);
  let pendingGpScopes = $state(new Map<ButtonId, boolean>());

  onMount(() => {
    return gameEvents.on("openGamepadBind", startGamepadButtonBind);
  });

  /** Whether one of the gamepad menu's dialogs is shown. */
  export function isDialogActive(): boolean {
    return dialogMode !== "idle";
  }

  // ── Show gamepad bindings ─────────────────────────────────────────

  function showGamepadBindings() {
    dialogMode = "gp-show-bindings";
    onClose();
  }

  function isGpGlobalPending(mapping: ButtonMapping): boolean {
    return pendingGpScopes.has(mapping.button)
      ? pendingGpScopes.get(mapping.button)!
      : (mapping.global ?? false);
  }

  function toggleGpScope(mapping: ButtonMapping) {
    const current = isGpGlobalPending(mapping);
    const newMap = new Map(pendingGpScopes);
    const originalGlobal = mapping.global ?? false;
    if (current === originalGlobal) {
      newMap.set(mapping.button, !current);
    } else {
      newMap.delete(mapping.button);
    }
    pendingGpScopes = newMap;
  }

  function closeGamepadBindings() {
    pendingGpScopes = new Map();
    dialogMode = "idle";
  }

  function saveGpButtonScopes() {
    const changes: Array<{ button: ButtonId; newGlobal: boolean }> = [];
    for (const [button, newGlobal] of pendingGpScopes) {
      changes.push({ button, newGlobal });
    }
    saveGamepadButtonScopes(changes);
    const saved = new Map(pendingGpScopes);
    pendingGpScopes = new Map();
    gpMappingsSnapshot = gpMappingsSnapshot.map((m) =>
      saved.has(m.button) ? { ...m, global: saved.get(m.button)! } : m,
    );
  }

  function handleRemoveGamepadButton(button: ButtonId) {
    removeButtonCommand(button);
    gpMappingsSnapshot = getButtonMappings();
  }

  // ── Gamepad axis config ───────────────────────────────────────────

  function startGamepadAxisConfig(target: AxisConfigTarget) {
    gpAxisTarget = target;
    gpAxisStep = "move-north";
    dialogMode = "gp-axis-config";
    onClose();
    startAxisConfig(
      target,
      (step) => {
        gpAxisStep = step;
        if (step === "testing") {
          gpAxisTestDir = 0;
          gpAxisTestTimer = setInterval(() => {
            gpAxisTestDir = getAxisTestDirection();
          }, 100);
        }
      },
      (_axes) => {
        stopAxisTestTimer();
        dialogMode = "idle";
      },
    );
  }

  function stopAxisTestTimer() {
    if (gpAxisTestTimer !== null) {
      clearInterval(gpAxisTestTimer);
      gpAxisTestTimer = null;
    }
  }

  function cancelGamepadAxisConfig() {
    stopAxisTestTimer();
    cancelAxisConfig();
    dialogMode = "idle";
  }

  function handleAcceptAxisConfig() {
    stopAxisTestTimer();
    acceptAxisConfig();
    // The onDone callback will set dialogMode = 'idle'.
  }

  // ── Bind last command to gamepad button ───────────────────────────

  /**
   * Start binding the last command to a gamepad button.
   *
   * @param append Pre-check the "add after current commands" option.
   */
  export function startGamepadButtonBind(append = false) {
    const cmd = getLastCommand();
    if (!cmd) {
      onClose();
      return;
    }
    dialogCommand = cmd;
    dialogAppend = append;
    dialogMode = "gp-button-capture";
    onClose();
    startButtonConfig((button) => {
      gpCapturedButton = button;
      gpButtonExistingCmd = getButtonCommand(button);
      dialogMode = "gp-button-confirm";
    });
  }

  /** Label for the confirm button of the bind dialogs. */
  function bindButtonLabel(): string {
    if (!gpButtonExistingCmd) return "Bind";
    return dialogAppend ? "Add" : "Overwrite";
  }

  function cancelGamepadButtonCapture() {
    cancelButtonConfig();
    dialogMode = "idle";
  }

  function confirmGamepadButtonBind() {
    if (gpCapturedButton !== null && dialogCommand) {
      setButtonCommand(gpCapturedButton, dialogCommand, dialogAppend);
    }
    dialogMode = "idle";
  }

  function cancelGamepadButtonBind() {
    dialogMode = "idle";
  }

  // ── Bind entered command to gamepad button ────────────────────────

  function startBindCmdGp() {
    dialogCommand = "";
    dialogAppend = false;
    dialogMode = "bind-cmd-gp-input";
    onClose();
  }

  function beginBindCmdGpCapture() {
    dialogMode = "bind-cmd-gp-capture";
    startButtonConfig((button) => {
      gpCapturedButton = button;
      gpButtonExistingCmd = getButtonCommand(button);
      dialogMode = "bind-cmd-gp-confirm";
    });
  }

  function confirmBindCmdGp() {
    if (gpCapturedButton !== null && dialogCommand) {
      setButtonCommand(gpCapturedButton, dialogCommand, dialogAppend);
    }
    dialogMode = "idle";
  }

  function cancelBindCmdGpConfirm() {
    dialogMode = "bind-cmd-gp-input";
  }

  function cancelBindCmdGpCapture() {
    cancelButtonConfig();
    dialogMode = "bind-cmd-gp-input";
  }

  function cancelBindCmdGp() {
    dialogMode = "idle";
  }

  /** Cancel handler for each dialog mode that Escape may close. */
  const DIALOG_CANCELLERS: Partial<Record<DialogMode, () => void>> = {
    "bind-cmd-gp-capture": () => cancelBindCmdGpCapture(),
    "bind-cmd-gp-confirm": () => cancelBindCmdGpConfirm(),
    "bind-cmd-gp-input": () => cancelBindCmdGp(),
    "gp-axis-config": () => cancelGamepadAxisConfig(),
    "gp-button-capture": () => cancelGamepadButtonCapture(),
    "gp-button-confirm": () => cancelGamepadButtonBind(),
    "gp-show-bindings": () => closeGamepadBindings(),
  };

  /**
   * Closes the open dialog (Escape key).
   *
   * @returns True if a dialog was closed.
   */
  export function cancelDialog(): boolean {
    const cancel = DIALOG_CANCELLERS[dialogMode];
    if (!cancel) return false;
    cancel();
    return true;
  }

  function handleResetGamepad() {
    resetGamepadBindings();
    onClose();
  }

  // Refresh snapshot when the bindings dialog opens
  $effect(() => {
    if (dialogMode === "gp-show-bindings") {
      gpMappingsSnapshot = getButtonMappings();
      pendingGpScopes = new Map();
    }
  });
</script>

{#snippet existingBinding()}
  {#if gpButtonExistingCmd}
    <p class="dialog-warn">
      Already bound to: <strong>{formatCommands(gpButtonExistingCmd)}</strong>
    </p>
    <label class="dialog-checkbox-label">
      <input type="checkbox" bind:checked={dialogAppend} />
      Add after current commands
    </label>
    {#if !dialogAppend}
      <p>Overwrite?</p>
    {/if}
  {/if}
{/snippet}

<div class="menu-item">
  <button
    class="menu-button"
    data-ui-nav-group="menubar"
    data-ui-nav-group-policy="horizontal"
    data-ui-nav-id="ui-menu-gamepad"
    data-ui-nav-panel="menubar"
    onclick={onToggle}
    oncontextmenu={(e) => {
      e.preventDefault();
      onToggle();
    }}
  >
    Gamepad
  </button>
  {#if isOpen}
    <div class={["dropdown", { fading }]} data-ui-nav-scope="ui-menu-gamepad">
      {#if isGamepadConnected()}
        <button
          data-ui-nav-id="ui-menu-gamepad-bind-last"
          data-ui-nav-panel="menubar"
          onclick={() => startGamepadButtonBind()}
          oncontextmenu={(e) => {
            e.preventDefault();
            startGamepadButtonBind();
          }}
        >
          Bind last command to button…
        </button>
        <button
          data-ui-nav-id="ui-menu-gamepad-bind-command"
          data-ui-nav-panel="menubar"
          onclick={startBindCmdGp}
          oncontextmenu={(e) => {
            e.preventDefault();
            startBindCmdGp();
          }}
        >
          Bind command to button…
        </button>
        <button
          data-ui-nav-id="ui-menu-gamepad-config-walk"
          data-ui-nav-panel="menubar"
          onclick={() => startGamepadAxisConfig("walk")}
          oncontextmenu={(e) => {
            e.preventDefault();
            startGamepadAxisConfig("walk");
          }}
        >
          Configure walk/run stick…
        </button>
        <button
          data-ui-nav-id="ui-menu-gamepad-config-fire"
          data-ui-nav-panel="menubar"
          onclick={() => startGamepadAxisConfig("fire")}
          oncontextmenu={(e) => {
            e.preventDefault();
            startGamepadAxisConfig("fire");
          }}
        >
          Configure fire stick…
        </button>
        <button
          data-ui-nav-id="ui-menu-gamepad-reset"
          data-ui-nav-panel="menubar"
          onclick={handleResetGamepad}
          oncontextmenu={(e) => {
            e.preventDefault();
            handleResetGamepad();
          }}
        >
          Reset to defaults
        </button>
        <button
          data-ui-nav-id="ui-menu-gamepad-show"
          data-ui-nav-panel="menubar"
          onclick={showGamepadBindings}
          oncontextmenu={(e) => {
            e.preventDefault();
            showGamepadBindings();
          }}
        >
          Show gamepad bindings
        </button>
      {:else}
        <button disabled>No gamepad connected</button>
      {/if}
    </div>
  {/if}
</div>

{#if dialogMode === "gp-show-bindings"}
  <div class="dialog-overlay">
    <div class="dialog dialog-widest">
      <p class="dialog-title">Gamepad Bindings — {getActiveProfileName()}</p>
      {#if getStickConfig()}
        {const sticks = $derived(getStickConfig())}
        <p>Walk/Run stick: axes {sticks?.walk.axisX}, {sticks?.walk.axisY}</p>
        <p>Fire stick: axes {sticks?.fire.axisX}, {sticks?.fire.axisY}</p>
      {/if}
      <div class="bindings-table-wrapper">
        <table class="bindings-table">
          <thead>
            <tr>
              <th>Button</th>
              <th>Command</th>
              <th
                title="When checked the binding applies to all characters; unchecked = this character only"
              >
                Global
              </th>
              <th>Delete</th>
            </tr>
          </thead>
          <tbody>
            {#each gpMappingsSnapshot as mapping}
              <tr>
                <td>
                  <GamepadButtonGlyph
                    button={mapping.button}
                    family={getControllerFamily()}
                    withLabel
                  />
                </td>
                <td class="command-cell">{formatCommands(mapping.command)}</td>
                <td>
                  <input
                    type="checkbox"
                    checked={isGpGlobalPending(mapping)}
                    onchange={() => toggleGpScope(mapping)}
                    title={isGpGlobalPending(mapping)
                      ? "Global (all characters)"
                      : "This character only"}
                  />
                </td>
                <td>
                  <button
                    class="btn-small btn-danger"
                    onclick={() => {
                      if (
                        confirm(
                          `Remove binding for button ${buttonLabel(mapping.button, getControllerFamily())} (${formatCommands(mapping.command)})?`,
                        )
                      ) {
                        handleRemoveGamepadButton(mapping.button);
                      }
                    }}
                  >
                    ✕
                  </button>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
      <div class="dialog-buttons">
        {#if pendingGpScopes.size > 0}
          <button class="btn-primary" onclick={saveGpButtonScopes}>
            Save scope changes
          </button>
        {/if}
        <button onclick={closeGamepadBindings}>Close</button>
      </div>
    </div>
  </div>
{:else if dialogMode === "gp-axis-config"}
  <div class="dialog-overlay">
    <div class="dialog">
      <p class="dialog-title">
        Configure {gpAxisTarget === "walk" ? "Walk/Run" : "Fire"} Stick
      </p>
      {#if gpAxisStep === "move-north"}
        <p class="dialog-prompt">Push the stick <strong>north</strong> (up)…</p>
      {:else if gpAxisStep === "move-east"}
        <p class="dialog-prompt">
          Push the stick <strong>east</strong> (right)…
        </p>
      {:else if gpAxisStep === "move-south"}
        <p class="dialog-prompt">
          Push the stick <strong>south</strong> (down)…
        </p>
      {:else if gpAxisStep === "move-west"}
        <p class="dialog-prompt">
          Push the stick <strong>west</strong> (left)…
        </p>
      {:else if gpAxisStep === "testing"}
        <p>Move the stick to test. Current direction:</p>
        <p class="axis-test-direction">
          {gpAxisTestDir > 0 ? directionName(gpAxisTestDir) : "(center)"}
        </p>
        <div class="dialog-buttons">
          <button class="btn-primary" onclick={handleAcceptAxisConfig}>
            Accept
          </button>
          <button onclick={cancelGamepadAxisConfig}>Abort</button>
        </div>
      {/if}
      {#if gpAxisStep !== "testing"}
        <div class="dialog-buttons">
          <button onclick={cancelGamepadAxisConfig}>Cancel</button>
        </div>
      {/if}
    </div>
  </div>
{:else if dialogMode === "gp-button-capture"}
  <div class="dialog-overlay">
    <div class="dialog">
      <p class="dialog-title">Bind Gamepad Button</p>
      <p>Command: <strong>{dialogCommand}</strong></p>
      <p class="dialog-prompt">Press the gamepad button you want to bind…</p>
      <div class="dialog-buttons">
        <button onclick={cancelGamepadButtonCapture}>Cancel</button>
      </div>
    </div>
  </div>
{:else if dialogMode === "gp-button-confirm"}
  <div class="dialog-overlay">
    <div class="dialog">
      <p class="dialog-title">Bind Gamepad Button</p>
      <p>
        Button:
        {#if gpCapturedButton !== null}
          <GamepadButtonGlyph
            button={gpCapturedButton}
            family={getControllerFamily()}
            withLabel
          />
        {/if}
      </p>
      <p>Command: <strong>{dialogCommand}</strong></p>
      {@render existingBinding()}
      <div class="dialog-buttons">
        <button class="btn-primary" onclick={confirmGamepadButtonBind}>
          {bindButtonLabel()}
        </button>
        <button onclick={cancelGamepadButtonBind}>Cancel</button>
      </div>
    </div>
  </div>
{:else if dialogMode === "bind-cmd-gp-input"}
  <div class="dialog-overlay">
    <div class="dialog">
      <p class="dialog-title">Bind command to gamepad button</p>
      <label class="dialog-field-label" for="bind-cmd-gp-input">Command:</label>
      <!-- svelte-ignore a11y_autofocus -->
      <input
        id="bind-cmd-gp-input"
        class="dialog-input"
        type="text"
        bind:value={dialogCommand}
        autofocus
      />
      <div class="dialog-buttons">
        <button
          class="btn-primary"
          disabled={!dialogCommand}
          onclick={beginBindCmdGpCapture}
        >
          Capture Button…
        </button>
        <button onclick={cancelBindCmdGp}>Cancel</button>
      </div>
    </div>
  </div>
{:else if dialogMode === "bind-cmd-gp-capture"}
  <div class="dialog-overlay">
    <div class="dialog">
      <p class="dialog-title">Bind command to gamepad button</p>
      <p>Command: <strong>{dialogCommand}</strong></p>
      <p class="dialog-prompt">Press the gamepad button you want to bind…</p>
      <div class="dialog-buttons">
        <button onclick={cancelBindCmdGpCapture}>Cancel</button>
      </div>
    </div>
  </div>
{:else if dialogMode === "bind-cmd-gp-confirm"}
  <div class="dialog-overlay">
    <div class="dialog">
      <p class="dialog-title">Bind command to gamepad button</p>
      <p>
        Button:
        {#if gpCapturedButton !== null}
          <GamepadButtonGlyph
            button={gpCapturedButton}
            family={getControllerFamily()}
            withLabel
          />
        {/if}
      </p>
      <p>Command: <strong>{dialogCommand}</strong></p>
      {@render existingBinding()}
      <div class="dialog-buttons">
        <button class="btn-primary" onclick={confirmBindCmdGp}>
          {bindButtonLabel()}
        </button>
        <button onclick={cancelBindCmdGpConfirm}>Cancel</button>
      </div>
    </div>
  </div>
{/if}
