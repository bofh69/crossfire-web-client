/**
 * Keyboard handling for the Crossfire web client.
 *
 * Faithfully ported from old/gtk-v2/src/keys.c.  Provides:
 *  • Keybinding storage, lookup, insert, and removal
 *  • parse_key / parse_key_release equivalents for web KeyboardEvent
 *  • bind / unbind command implementations
 *  • Persistence via localStorage
 *
 * Modifier key mapping (old → new), preserving legacy C flag semantics:
 * KEYF_MOD_CTRL is the run bit and KEYF_MOD_ALT is the alt bit.
 *   Shift      → fire modifier (KEYF_MOD_SHIFT)
 *   Alt        → run modifier (KEYF_MOD_CTRL)
 *   Control    → alt modifier (KEYF_MOD_ALT)
 *   Meta       → meta modifier
 *   apostrophe → command mode
 */

import { InputState } from "./protocol";
import { charConfigKey, loadConfig, saveConfig } from "./storage";
import { appendCommand, formatCommands, splitCommands } from "./command_list";
import { extendedCommand, extendedCommands } from "./p_cmd";
import { gameEvents } from "./events";
import { getCpl } from "./init";
import {
  fireDir,
  runDir,
  clearFire,
  clearRun,
  checkRepeatThrottle,
  resetRepeatThrottle,
  recordRepeatSend,
} from "./player";
import { clear_move_to } from "./mapdata";
import { LOG } from "./misc";
import { LogLevel } from "./protocol";
import { directionFromCommand } from "./directions";
import { recordKeyInput } from "./websocket-recording";

// ──────────────────────────────────────────────────────────────────────────────
// Flag definitions (matching the C KEYF_* constants)
// ──────────────────────────────────────────────────────────────────────────────

/** Shift is held (fire). */
export const KEYF_MOD_SHIFT = 1 << 0;
/** Ctrl is held (run). */
export const KEYF_MOD_CTRL = 1 << 1;
/** Alt is held. */
export const KEYF_MOD_ALT = 1 << 2;
/** Meta is held. */
export const KEYF_MOD_META = 1 << 3;
/** All the modifier flags. */
export const KEYF_MOD_MASK =
  KEYF_MOD_SHIFT | KEYF_MOD_CTRL | KEYF_MOD_ALT | KEYF_MOD_META;
/** Match the key whatever modifiers are held. */
export const KEYF_ANY = 1 << 4;
/** Put the command in the command line to edit instead of running it. */
export const KEYF_EDIT = 1 << 5;

// ──────────────────────────────────────────────────────────────────────────────
// Keybinding structure
// ──────────────────────────────────────────────────────────────────────────────

/** A key binding: a key with its modifiers and the commands it runs. */
export interface KeyBind {
  keysym: string; // KeyboardEvent.key (lower-cased for letters)
  flags: number; // KEYF_* bitmask
  direction: number; // -1 for non-direction, 0-8 for direction
  command: string; // one or more commands, see command_list.ts
  global: boolean; // true = applies to all characters; false = current character only
}

// ──────────────────────────────────────────────────────────────────────────────
// Storage – two arrays: global and per-character
// ──────────────────────────────────────────────────────────────────────────────

/** Bindings shared across all characters. */
let globalBindings: KeyBind[] = [];
/** Bindings that apply only to the currently logged-in character. */
let charBindings: KeyBind[] = [];
/** The name of the currently logged-in character (empty = no character). */
let currentCharName = "";

/** Returns all bindings in lookup order: character-specific first, then global. */
function allBindings(): readonly KeyBind[] {
  return [...charBindings, ...globalBindings];
}

// ──────────────────────────────────────────────────────────────────────────────
// Lookup
// ──────────────────────────────────────────────────────────────────────────────

/**
 * Find a binding for the given keysym and modifier flags.
 *
 * If the binding has KEYF_ANY, modifiers are ignored.
 * If the caller passes KEYF_ANY in flags, any binding for that keysym matches.
 * Otherwise, the modifier bits (KEYF_MOD_MASK) must match exactly.
 */
function keybindFind(keysym: string, flags: number): KeyBind | null {
  for (const kb of allBindings()) {
    if (kb.keysym !== keysym) continue;
    if (kb.flags & KEYF_ANY || flags & KEYF_ANY) return kb;
    if ((kb.flags & KEYF_MOD_MASK) === (flags & KEYF_MOD_MASK)) return kb;
  }
  return null;
}

// ──────────────────────────────────────────────────────────────────────────────
// Insert / remove
// ──────────────────────────────────────────────────────────────────────────────

/** Return `arr` without the bindings that collide with keysym/flags. */
function withoutSame(arr: KeyBind[], keysym: string, flags: number): KeyBind[] {
  return arr.filter((kb) => {
    if (kb.keysym !== keysym) return true;
    if (kb.flags & KEYF_ANY || flags & KEYF_ANY) return false;
    if ((kb.flags & KEYF_MOD_MASK) === (flags & KEYF_MOD_MASK)) return false;
    return true;
  });
}

function keybindInsert(
  keysym: string,
  flags: number,
  command: string,
  isGlobal = false,
): void {
  // Replace a colliding binding only in the target list.  A character
  // binding overrides a global one through lookup order; removing the global
  // one here would lose it for every other character once saved.
  if (isGlobal) {
    globalBindings = withoutSame(globalBindings, keysym, flags);
  } else {
    charBindings = withoutSame(charBindings, keysym, flags);
  }

  const kb: KeyBind = {
    keysym,
    flags,
    direction: directionFromCommand(command),
    command,
    global: isGlobal,
  };
  if (isGlobal) {
    globalBindings.push(kb);
  } else {
    charBindings.push(kb);
  }
}

/**
 * Add a command after the commands of an existing binding, keeping its
 * keysym, flags and scope.
 */
function keybindAppend(kb: KeyBind, command: string): void {
  const combined = appendCommand(kb.command, command);
  const arr = kb.global ? globalBindings : charBindings;
  const idx = arr.indexOf(kb);
  if (idx < 0) return;
  arr[idx] = {
    ...kb,
    command: combined,
    direction: directionFromCommand(combined),
  };
}

function keybindRemove(kb: KeyBind): void {
  if (kb.global) {
    globalBindings = globalBindings.filter((b) => b !== kb);
  } else {
    charBindings = charBindings.filter((b) => b !== kb);
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Flag-string helpers (for display / persistence)
// ──────────────────────────────────────────────────────────────────────────────

/**
 * Convert a KEYF_* bitmask to the compact flag string used in def-keys.
 *
 * 'A' = any-modifier, 'N' = normal (no modifiers),
 * 'F' = fire (shift), 'R' = run (ctrl), 'E' = edit-mode.
 */
function flagsToString(f: number): string {
  let s = "";
  if (f & KEYF_ANY) s += "A";
  if ((f & KEYF_MOD_MASK) === 0) s += "N";
  if (f & KEYF_MOD_SHIFT) s += "F";
  if (f & KEYF_MOD_CTRL) s += "R";
  if (f & KEYF_MOD_ALT) s += "L";
  if (f & KEYF_MOD_META) s += "M";
  if (f & KEYF_EDIT) s += "E";
  return s;
}

/**
 * Parse a flag string back to KEYF_* bitmask.
 */
function parseFlags(s: string): number {
  let f = 0;
  for (const ch of s) {
    switch (ch) {
      case "A":
        f |= KEYF_ANY;
        break;
      case "N":
        break; // normal = no modifier bits
      case "F":
        f |= KEYF_MOD_SHIFT;
        break;
      case "R":
        f |= KEYF_MOD_CTRL;
        break;
      case "L":
        f |= KEYF_MOD_ALT;
        break;
      case "M":
        f |= KEYF_MOD_META;
        break;
      case "E":
        f |= KEYF_EDIT;
        break;
    }
  }
  return f;
}

// ──────────────────────────────────────────────────────────────────────────────
// Default bindings (from old/common/def-keys)
// ──────────────────────────────────────────────────────────────────────────────

function loadDefaultBindings(): void {
  const defs: [string, string, string][] = [
    // [keysym, flagString, command]
    // Basic keys
    ['"', "AE", "say "],
    ["Enter", "AE", "chat "],
    [";", "NE", "reply"],
    [",", "A", "take"],
    ["<", "F", "get all"],
    [".", "N", "stay fire"],
    ["?", "A", "help"],
    ["a", "N", "apply"],
    ["d", "N", "disarm"],
    // Each entry has one modifier combination: "N" adds no modifier bits,
    // so a combined "NR" would only bind the run (R) variant.
    ["e", "N", "examine"],
    ["e", "R", "examine"],
    ["m", "N", "use_skill meditation"],
    ["p", "N", "use_skill praying"],
    ["s", "F", "brace"],
    ["s", "N", "search"],
    ["t", "N", "ready_skill throwing"],
    ["Tab", "A", "ui_nav"],

    // Nethack-style (Normal)
    ["b", "N", "southwest"],
    ["h", "N", "west"],
    ["j", "N", "south"],
    ["k", "N", "north"],
    ["l", "N", "east"],
    ["n", "N", "southeast"],
    ["u", "N", "northeast"],
    ["y", "N", "northwest"],

    // Nethack-style (Run)
    ["b", "R", "southwest"],
    ["h", "R", "west"],
    ["j", "R", "south"],
    ["k", "R", "north"],
    ["l", "R", "east"],
    ["n", "R", "southeast"],
    ["u", "R", "northeast"],
    ["y", "R", "northwest"],

    // Nethack-style (Fire)
    ["b", "F", "southwest"],
    ["h", "F", "west"],
    ["j", "F", "south"],
    ["k", "F", "north"],
    ["l", "F", "east"],
    ["n", "F", "southeast"],
    ["u", "F", "northeast"],
    ["y", "F", "northwest"],

    // Arrow keys
    ["ArrowUp", "A", "north"],
    ["ArrowDown", "A", "south"],
    ["ArrowLeft", "A", "west"],
    ["ArrowRight", "A", "east"],

    // Nav cluster / numpad (numlock off)
    ["Home", "A", "northwest"],
    ["End", "A", "southwest"],
    ["PageUp", "A", "northeast"],
    ["PageDown", "A", "southeast"],
    ["Clear", "A", "stay"], // numpad 5 in nav mode (all platforms)

    // Action rotation.  "A" covers the main and numpad keys with or without
    // Shift; a later "N" or "F" entry for the same key would replace it.
    ["+", "A", "rotateshoottype"],
    ["-", "A", "rotateshoottype -"],
  ];

  for (const [keysym, flagStr, command] of defs) {
    keybindInsert(keysym, parseFlags(flagStr), command, true); // global = true for defaults
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Persistence (localStorage)
// ──────────────────────────────────────────────────────────────────────────────

interface SavedBinding {
  keysym: string;
  flags: string; // compact flag string
  command: string;
}

const STORAGE_KEY = "keybindings";
const CHAR_STORAGE_KEY_PREFIX = "keybindings_char";

function saveBindings(): void {
  const toSaved = (arr: KeyBind[]): SavedBinding[] =>
    arr.map((kb) => ({
      keysym: kb.keysym,
      flags: flagsToString(kb.flags),
      command: kb.command,
    }));

  saveConfig(STORAGE_KEY, toSaved(globalBindings));
  if (currentCharName) {
    saveConfig(
      charConfigKey(CHAR_STORAGE_KEY_PREFIX, currentCharName),
      toSaved(charBindings),
    );
  }
}

/** True if `v` is a saved binding with all its fields. */
function isSavedBinding(v: unknown): v is SavedBinding {
  if (!v || typeof v !== "object") return false;
  const b = v as Record<string, unknown>;
  return (
    typeof b.keysym === "string" &&
    typeof b.flags === "string" &&
    typeof b.command === "string"
  );
}

function loadGlobalBindings(): boolean {
  const data = loadConfig<SavedBinding[] | null>(STORAGE_KEY, null);
  if (!data || !Array.isArray(data)) return false;
  globalBindings = [];
  for (const entry of data) {
    if (!isSavedBinding(entry)) continue;
    keybindInsert(entry.keysym, parseFlags(entry.flags), entry.command, true);
  }
  repairSavedBindings();
  return true;
}

/** Config key holding the number of saved-binding repairs applied. */
const REPAIRS_STORAGE_KEY = "keybindings_repairs";

/**
 * Repair global bindings saved by older versions, once.  Repair 1: the
 * default "e" binding was saved for Ctrl+e only, so plain e did nothing.
 */
function repairSavedBindings(): void {
  if (loadConfig<number>(REPAIRS_STORAGE_KEY, 0) >= 1) return;
  const has = (pred: (kb: KeyBind) => boolean): boolean =>
    globalBindings.some((kb) => kb.keysym === "e" && pred(kb));
  if (
    has((kb) => kb.flags === KEYF_MOD_CTRL && kb.command === "examine") &&
    !has((kb) => (kb.flags & KEYF_MOD_MASK) === 0)
  ) {
    keybindInsert("e", 0, "examine", true);
    saveBindings();
  }
  saveConfig(REPAIRS_STORAGE_KEY, 1);
}

function loadCharBindingsForName(charName: string): void {
  const data = loadConfig<SavedBinding[] | null>(
    charConfigKey(CHAR_STORAGE_KEY_PREFIX, charName),
    null,
  );
  charBindings = [];
  if (!data || !Array.isArray(data)) return;
  for (const entry of data) {
    if (!isSavedBinding(entry)) continue;
    keybindInsert(entry.keysym, parseFlags(entry.flags), entry.command, false);
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Initialization
// ──────────────────────────────────────────────────────────────────────────────

/**
 * Initialise the keybinding system.  If saved bindings exist in
 * localStorage they are loaded; otherwise the hardcoded defaults are used.
 * Only global bindings are loaded here — character-specific bindings are
 * loaded when the character name is known (see setCurrentCharacter()).
 */
export function keybindingsInit(): void {
  globalBindings = [];
  charBindings = [];
  currentCharName = "";
  if (!loadGlobalBindings()) {
    loadDefaultBindings();
  }
  LOG(
    LogLevel.Debug,
    "keys::keybindingsInit",
    `Loaded ${globalBindings.length} global keybindings.`,
  );
}

/**
 * Called when a character logs in.  Loads character-specific bindings and
 * merges them with the global bindings already in memory.
 */
function setCurrentCharacter(charName: string): void {
  currentCharName = charName;
  loadCharBindingsForName(charName);
  LOG(
    LogLevel.Debug,
    "keys::setCurrentCharacter",
    `Loaded ${charBindings.length} char bindings for "${charName}".`,
  );
}

gameEvents.on("characterLogin", setCurrentCharacter);

// ──────────────────────────────────────────────────────────────────────────────
// Core event handling
// ──────────────────────────────────────────────────────────────────────────────

/** Normalise a KeyboardEvent.key to the keysym we use for lookups. */
function normaliseKey(key: string): string {
  // Single printable characters are lowered (like gdk_keyval_to_lower).
  if (key.length === 1) return key.toLowerCase();
  return key;
}

/**
 * Map of numpad e.code values to the navigation key values they should
 * produce when NumLock is off (matching standard Web KeyboardEvent values).
 */
const NUMPAD_NAV_KEYS: Readonly<Record<string, string>> = {
  Numpad0: "Insert",
  Numpad1: "End",
  Numpad2: "ArrowDown",
  Numpad3: "PageDown",
  Numpad4: "ArrowLeft",
  Numpad5: "Clear",
  Numpad6: "ArrowRight",
  Numpad7: "Home",
  Numpad8: "ArrowUp",
  Numpad9: "PageUp",
  NumpadDecimal: "Delete",
};

/**
 * Normalise a KeyboardEvent to the keysym we use for lookups.
 *
 * On macOS, numpad keys in navigation mode (NumLock off) may report digit
 * values for e.key instead of the expected navigation values (e.g. "7"
 * instead of "Home").  This function uses e.code to force the correct
 * navigation keysym whenever the key comes from the numpad and NumLock is
 * not active, ensuring consistent behaviour across platforms.
 */
function normaliseKeyEvent(e: KeyboardEvent): string {
  // e.location === 3 is DOM_KEY_LOCATION_NUMPAD.
  if (e.location === 3) {
    const navKey = NUMPAD_NAV_KEYS[e.code];
    if (navKey !== undefined) return navKey;
    console.log("Unknown key, e=", e);
  }
  return normaliseKey(e.key);
}

/** Show a message in the info panel. */
function drawInfo(message: string): void {
  gameEvents.emit("drawInfo", 0, message);
}

/** Focus the command input field and optionally pre-fill text. */
function focusCommandInput(prefill?: string): void {
  gameEvents.emit("focusCommandInput", prefill);
}

/**
 * Handle a keydown event while in Playing state.
 * Equivalent to the C parse_key() function.
 */
export function parseKey(e: KeyboardEvent): void {
  const cpl = getCpl();
  if (!cpl) return;

  const keysym = normaliseKeyEvent(e);

  // ── Command-mode key (apostrophe) ───────────────────────────────
  if (keysym === "'") {
    focusCommandInput();
    cpl.inputState = InputState.CommandMode;
    cpl.noEcho = false;
    return;
  }

  // ── Modifier keys: just set state, don't look up a binding ──────
  if (e.key === "Shift" || e.key === "ShiftLeft" || e.key === "ShiftRight") {
    cpl.fireOn = true;
    recordKeyInput("Shift", "down", "");
    return;
  }
  if (
    e.key === "Control" ||
    e.key === "ControlLeft" ||
    e.key === "ControlRight"
  ) {
    cpl.altOn = true;
    recordKeyInput("Control", "down", "");
    return;
  }
  if (e.key === "Alt" || e.key === "AltLeft" || e.key === "AltRight") {
    cpl.runOn = true;
    recordKeyInput("Alt", "down", "");
    return;
  }
  if (e.key === "Meta" || e.key === "MetaLeft" || e.key === "MetaRight") {
    cpl.metaOn = true;
    recordKeyInput("Meta", "down", "");
    return;
  }

  // ── Build modifier flags from current player state ──────────────
  let presentFlags = 0;
  if (cpl.runOn) presentFlags |= KEYF_MOD_CTRL;
  if (cpl.fireOn) presentFlags |= KEYF_MOD_SHIFT;
  if (cpl.altOn) presentFlags |= KEYF_MOD_ALT;
  if (cpl.metaOn) presentFlags |= KEYF_MOD_META;

  // ── Look up the keybinding ──────────────────────────────────────
  const kb = keybindFind(keysym, presentFlags);

  if (kb) {
    // Edit-mode binding: run all but the last command, then prefill the
    // command input with the last one and focus it.
    if (kb.flags & KEYF_EDIT) {
      const commands = splitCommands(kb.command);
      const last = commands.pop() ?? "";
      for (const command of commands) extendedCommand(command);
      cpl.inputState = InputState.CommandMode;
      focusCommandInput(last);
      return;
    }

    // Direction binding with fire/run modifier
    if (kb.direction >= 0) {
      // Any manual directional input cancels an active click-to-move.
      clear_move_to();
      if (cpl.fireOn) {
        recordKeyInput(keysym, "press", kb.command);
        fireDir(kb.direction);
        return;
      }
      if (cpl.runOn) {
        recordKeyInput(keysym, "press", kb.command);
        runDir(kb.direction);
        return;
      }
    }

    // Normal command — throttle key-repeat: only send if the previous
    // ncom for this command has been acknowledged by the server (comc).
    if (e.repeat && !checkRepeatThrottle(kb.command)) {
      return;
    }
    recordKeyInput(keysym, "press", kb.command);
    extendedCommands(kb.command);
    if (e.repeat) {
      recordRepeatSend();
    }
    return;
  }

  // ── Numeric count accumulation ──────────────────────────────────
  if (keysym >= "0" && keysym <= "9") {
    cpl.count = cpl.count * 10 + (keysym.charCodeAt(0) - 48);
    if (cpl.count > 10000000) cpl.count %= 10000000;
    return;
  }

  // ── Unbound key ─────────────────────────────────────────────────
  let prefix = "";
  if (cpl.fireOn) prefix += "fire+";
  if (cpl.runOn) prefix += "run+";
  if (cpl.altOn) prefix += "alt+";
  if (cpl.metaOn) prefix += "meta+";
  drawInfo(
    `Key ${prefix}${keysym} is not bound to any command. ` +
      `Use 'bind' to associate this keypress with a command.`,
  );
  cpl.count = 0;
}

/**
 * Handle a keyup event (any input state).
 * Equivalent to the C parse_key_release() function.
 */
export function parseKeyRelease(e: KeyboardEvent): void {
  const cpl = getCpl();
  if (!cpl) return;

  if (e.key === "Shift" || e.key === "ShiftLeft" || e.key === "ShiftRight") {
    cpl.fireOn = false;
    recordKeyInput("Shift", "up", "");
    clearFire();
    return;
  }
  if (
    e.key === "Control" ||
    e.key === "ControlLeft" ||
    e.key === "ControlRight"
  ) {
    cpl.altOn = false;
    recordKeyInput("Control", "up", "");
    return;
  }
  if (e.key === "Alt" || e.key === "AltLeft" || e.key === "AltRight") {
    cpl.runOn = false;
    recordKeyInput("Alt", "up", "");
    clearRun();
    return;
  }
  if (e.key === "Meta" || e.key === "MetaLeft" || e.key === "MetaRight") {
    cpl.metaOn = false;
    recordKeyInput("Meta", "up", "");
    return;
  }

  // If firing and a non-modifier key is released, stop firing
  // (same as old C behaviour).
  if (cpl.fireOn) {
    clearFire();
  }

  // A key was released: reset the repeat throttle so that immediately
  // re-pressing the same key sends the command without waiting for a
  // comc acknowledgement from the server.
  resetRepeatThrottle();
}

/**
 * Called when the browser window/tab loses focus.
 * Clears all modifier state so we don't get stuck fire/run.
 */
export function handleFocusLost(): void {
  const cpl = getCpl();
  if (!cpl) return;
  // Record the implicit releases so a replay doesn't keep the keys held.
  if (cpl.fireOn) {
    cpl.fireOn = false;
    recordKeyInput("Shift", "up", "");
    clearFire();
  }
  if (cpl.runOn) {
    cpl.runOn = false;
    recordKeyInput("Alt", "up", "");
    clearRun();
  }
  if (cpl.altOn) {
    cpl.altOn = false;
    recordKeyInput("Control", "up", "");
  }
  if (cpl.metaOn) {
    cpl.metaOn = false;
    recordKeyInput("Meta", "up", "");
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// bind / unbind command implementations
// ──────────────────────────────────────────────────────────────────────────────

// State used during the Configure_Keys phase.
let bindFlags = 0;
let bindCommand = "";
/** True when the caller explicitly set modifier flags via -n/-f/-r/-a/-m. */
let bindModifiersExplicit = false;

/**
 * Implements the `/bind` command.
 *
 * Usage: `bind [-einframg] <command>`
 *
 * After parsing flags, the client enters Configure_Keys state and waits
 * for the next keypress, which is then bound to the command.
 *
 * Flags:
 *   -e   enter edit mode (prefill command input)
 *   -i   bind for any modifier combination (KEYF_ANY)
 *   -n   bind for normal mode (no modifier keys held)
 *   -f   bind for fire mode (Shift held)
 *   -r   bind for run mode (Alt held)
 *   -a   bind for alt mode (Ctrl held)
 *   -m   bind for meta mode (Meta/Win key held)
 *   -g   (ignored in web client, kept for compat)
 *
 * Flags may be combined in a single argument (e.g. `-nf`) or given
 * separately (e.g. `-n -f`).  When any of -n/-f/-r/-a/-m are given the
 * modifier combination is fixed; otherwise the modifiers held at the time
 * the user presses the key determine the binding's modifier flags.
 */
export function bindKey(params: string): void {
  if (!params || params.trim().length === 0) {
    drawInfo(
      "Usage: bind [-einframg] <command>\n" +
        "  -e  enter edit mode when key is pressed\n" +
        "  -i  ignore modifiers (keybinding works no matter if Shift/Ctrl etc are held)\n" +
        "  -n  bind for normal mode (no modifier keys)\n" +
        "  -f  bind for fire mode (Shift held)\n" +
        "  -r  bind for run mode (Alt held)\n" +
        "  -a  bind for alt mode (Ctrl held)\n" +
        "  -m  bind for meta mode (Meta/Win key held)\n" +
        "Without -n/-f/-r/-a/-m, modifiers are read from the keyboard when you press the key.",
    );
    return;
  }

  let rest = params.trim();
  bindFlags = 0;
  bindModifiersExplicit = false;

  // Parse option flags.  Supports both combined ("-nfe") and separate
  // ("-n -f -e") styles, matching the original C client.
  while (rest.startsWith("-") && rest.length > 1) {
    const spaceIdx = rest.indexOf(" ");
    const flagChars =
      spaceIdx > 0 ? rest.substring(1, spaceIdx) : rest.substring(1);
    for (const ch of flagChars) {
      switch (ch) {
        case "e":
          bindFlags |= KEYF_EDIT;
          break;
        case "i":
          bindFlags |= KEYF_ANY;
          break;
        case "g":
          break; // global scope — ignored in web client
        case "n":
          // Normal mode: no extra modifier bits; just mark explicit.
          bindModifiersExplicit = true;
          break;
        case "f":
          bindFlags |= KEYF_MOD_SHIFT; // fire = Shift
          bindModifiersExplicit = true;
          break;
        case "r":
          bindFlags |= KEYF_MOD_CTRL; // run mode: Alt key → KEYF_MOD_CTRL (see key mapping)
          bindModifiersExplicit = true;
          break;
        case "a":
          bindFlags |= KEYF_MOD_ALT; // alt mode: Ctrl key → KEYF_MOD_ALT (see key mapping)
          bindModifiersExplicit = true;
          break;
        case "m":
          bindFlags |= KEYF_MOD_META;
          bindModifiersExplicit = true;
          break;
      }
    }
    rest = spaceIdx > 0 ? rest.substring(spaceIdx + 1).trimStart() : "";
  }

  if (rest.length === 0) {
    drawInfo("bind: no command specified.");
    return;
  }

  bindCommand = rest;
  const cpl = getCpl();
  if (cpl) {
    cpl.inputState = InputState.ConfigureKeys;
  }
  drawInfo(`Push key to bind to command: ${bindCommand}`);
}

/**
 * Called when a key is pressed while in Configure_Keys state.
 * Completes the bind operation.
 */
export function configureKeys(e: KeyboardEvent): void {
  const cpl = getCpl();
  if (!cpl) return;

  // Ignore pure modifier keys during configure
  if (["Shift", "Control", "Alt", "Meta"].includes(e.key)) return;

  const keysym = normaliseKeyEvent(e);

  // Add modifier flags based on what's currently held
  let flags = bindFlags;
  if (!(flags & KEYF_ANY) && !bindModifiersExplicit) {
    if (e.shiftKey) flags |= KEYF_MOD_SHIFT;
    if (e.altKey) flags |= KEYF_MOD_CTRL; // Alt = run modifier
    if (e.ctrlKey) flags |= KEYF_MOD_ALT; // Ctrl = alt modifier
    if (e.metaKey) flags |= KEYF_MOD_META;
  }

  keybindInsert(keysym, flags, bindCommand, false); // character-specific by default
  saveBindings();

  const flagStr = flagsToString(flags);
  drawInfo(
    `Bound key '${keysym}' [${flagStr}] to: ${bindCommand} (character binding)`,
  );

  cpl.inputState = InputState.Playing;
}

/**
 * Implements the `/unbind` command.
 *
 * With no arguments: lists all bindings with indices.
 * With a number: removes the binding at that index.
 * With a key name: removes all bindings for that key.
 */
export function unbindKey(params: string): void {
  const arg = params.trim();

  if (arg.length === 0) {
    // List all bindings
    drawInfo("Current keybindings (use 'unbind <number>' to remove):");
    const all = allBindings();
    for (let i = 0; i < all.length; i++) {
      const kb = all[i]!;
      const flagStr = flagsToString(kb.flags);
      const scope = kb.global ? "[global]" : "[char]";
      drawInfo(
        `  ${i}: ${scope} [${flagStr}] ${kb.keysym} → ${formatCommands(kb.command)}`,
      );
    }
    return;
  }

  const all = allBindings();
  const idx = parseInt(arg, 10);
  if (!isNaN(idx) && idx >= 0 && idx < all.length) {
    const kb = all[idx]!;
    drawInfo(
      `Removed binding ${idx}: ${kb.keysym} → ${formatCommands(kb.command)}`,
    );
    keybindRemove(kb);
    saveBindings();
    return;
  }

  // Try to remove by key name
  const normalised = normaliseKey(arg);
  const beforeG = globalBindings.length;
  const beforeC = charBindings.length;
  globalBindings = globalBindings.filter((kb) => kb.keysym !== normalised);
  charBindings = charBindings.filter((kb) => kb.keysym !== normalised);
  const removed =
    beforeG - globalBindings.length + (beforeC - charBindings.length);
  if (removed > 0) {
    drawInfo(`Removed ${removed} binding(s) for key '${normalised}'.`);
    saveBindings();
  } else {
    drawInfo(
      `No binding found for '${arg}'. Try 'unbind' with no options to list.`,
    );
  }
}

/**
 * Reset all keybindings to defaults (removes saved bindings).
 */
export function resetBindings(): void {
  globalBindings = [];
  charBindings = [];
  loadDefaultBindings();
  saveBindings();
  drawInfo("Key bindings reset to defaults.");
}

/** Return a read-only view of the current bindings (for debug/display).
 *  Character-specific bindings are listed first, then global bindings. */
export function getBindings(): readonly KeyBind[] {
  return allBindings();
}

/**
 * Convert a KEYF_* bitmask to a human-readable modifier description.
 * E.g. "Alt+Shift" for run+fire, "Any" for KEYF_ANY, "(none)" for normal.
 */
export function flagsToDisplayString(f: number): string {
  const parts: string[] = [];
  if (f & KEYF_ANY) parts.push("Any");
  if (f & KEYF_MOD_SHIFT) parts.push("Shift");
  if (f & KEYF_MOD_CTRL) parts.push("Alt"); // run = Alt key
  if (f & KEYF_MOD_ALT) parts.push("Ctrl"); // alt = Ctrl key
  if (f & KEYF_MOD_META) parts.push("Meta");
  if (f & KEYF_EDIT) parts.push("Edit");
  return parts.length > 0 ? parts.join("+") : "(none)";
}

// ──────────────────────────────────────────────────────────────────────────────
// Interactive bind / unbind helpers (used by the MenuBar key-binding dialog)
// ──────────────────────────────────────────────────────────────────────────────

/** Build a human-readable string from a keyboard event (e.g. "Ctrl+Shift+a"). */
export function keyEventToString(e: KeyboardEvent): string {
  const parts: string[] = [];
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  if (e.metaKey) parts.push("Meta");
  parts.push(e.key);
  return parts.join("+");
}

/** Build a KEYF_* bitmask from a keyboard event (modifiers only). */
export function keyEventToFlags(e: KeyboardEvent): number {
  let flags = 0;
  if (e.shiftKey) flags |= KEYF_MOD_SHIFT;
  if (e.altKey) flags |= KEYF_MOD_CTRL; // Alt = run modifier
  if (e.ctrlKey) flags |= KEYF_MOD_ALT; // Ctrl = alt modifier
  if (e.metaKey) flags |= KEYF_MOD_META;
  return flags;
}

/**
 * Look up an existing binding for a keyboard event.
 * Returns the matching KeyBind or null.
 */
export function findBindingForEvent(e: KeyboardEvent): KeyBind | null {
  const keysym = normaliseKeyEvent(e);
  const flags = keyEventToFlags(e);
  return keybindFind(keysym, flags);
}

/**
 * Bind a command to the key described by a keyboard event.
 * Replaces any existing binding for the same key+modifiers, or, when
 * `append` is true, adds the command after the existing binding's commands.
 * Persists to localStorage.
 */
export function bindCommandToEvent(
  e: KeyboardEvent,
  command: string,
  append = false,
): void {
  bindCommandWithFlags(e, command, 0, append);
}

/**
 * Bind a command to the key described by a keyboard event, merging in extra flags.
 * extraFlags should be KEYF_* bits to OR in (e.g. KEYF_ANY | KEYF_EDIT).
 * Replaces any existing binding for the same key+modifiers, or, when
 * `append` is true, adds the command after the existing binding's commands
 * (keeping that binding's flags and scope).
 * Persists to localStorage.
 */
export function bindCommandWithFlags(
  e: KeyboardEvent,
  command: string,
  extraFlags: number,
  append = false,
): void {
  const keysym = normaliseKeyEvent(e);
  const flags = keyEventToFlags(e) | extraFlags;
  const existing = append ? keybindFind(keysym, flags) : null;
  if (existing) {
    keybindAppend(existing, command);
  } else {
    keybindInsert(keysym, flags, command);
  }
  saveBindings();
}

/**
 * Look up an existing binding for a keyboard event, merging in extra flags.
 * Useful when KEYF_ANY is set by the caller so the lookup reflects the actual
 * binding that would be replaced.
 */
export function findBindingForEventWithFlags(
  e: KeyboardEvent,
  extraFlags: number,
): KeyBind | null {
  const keysym = normaliseKeyEvent(e);
  const flags = keyEventToFlags(e) | extraFlags;
  return keybindFind(keysym, flags);
}

/**
 * Remove the binding for the key described by a keyboard event.
 * Returns the removed binding, or null if nothing was bound.
 * Persists to localStorage.
 */
export function unbindEvent(e: KeyboardEvent): KeyBind | null {
  const keysym = normaliseKeyEvent(e);
  const flags = keyEventToFlags(e);
  const kb = keybindFind(keysym, flags);
  if (kb) {
    keybindRemove(kb);
    saveBindings();
  }
  return kb;
}

/**
 * Change the global/character scope of one or more bindings, then persist.
 *
 * Each entry in `changes` identifies a binding by its `keysym` + `flags`
 * (the same pair used for lookup) and the desired `newGlobal` value.
 *
 * If the binding cannot be found (e.g. it was already removed) the entry is
 * silently skipped.
 */
export function saveBindingScopes(
  changes: Array<{ keysym: string; flags: number; newGlobal: boolean }>,
): void {
  for (const { keysym, flags, newGlobal } of changes) {
    const kb = keybindFind(keysym, flags);
    if (!kb || kb.global === newGlobal) continue;

    // Remove from current list, re-insert into the target list.
    keybindRemove(kb);
    const newKb: KeyBind = { ...kb, global: newGlobal };
    if (newGlobal) {
      globalBindings = withoutSame(globalBindings, kb.keysym, kb.flags);
      globalBindings.push(newKb);
    } else {
      charBindings = withoutSame(charBindings, kb.keysym, kb.flags);
      charBindings.push(newKb);
    }
  }
  saveBindings();
}
