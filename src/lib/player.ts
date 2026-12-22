/**
 * Player action functions for the Crossfire web client.
 * Port of old/common/player.c — handles commands from client to server.
 */

import {
  COMMAND_MAX,
  InputState,
  LogLevel,
  SC_FIRERUN,
  SC_MOVETO,
  SC_NORMAL,
  type Player,
} from "./protocol";
import { REDACTED_PASSWORD } from "./constants";
import { CrossfireSocket, SockList } from "./newsocket";
import { useConfig } from "./init";
import { LOG } from "./misc";
import { directionName } from "./directions";
import { notifyUiNavCommandIssued } from "./ui_nav";

let csocket: CrossfireSocket | null = null;
let cpl: Player | null = null;

/** Last fire direction (or -1 if not firing). */
let dfire = -1;
/** Last run direction (or -1 if not running). */
let drun = -1;
/** Last command string sent (for dedup). */
let lastCommand = "";

// ── Key-repeat throttle (comc-ack based) ────────────────────────────────────

/**
 * The command string currently being throttled during key-repeat.
 * Reset to "" when the key is released or a different command is sent.
 */
let repeatPendingCmd = "";
/**
 * The ncom packet sequence number that was sent for the last repeat of
 * repeatPendingCmd.  We wait for the server to ack this via comc before
 * allowing another repeat of the same command.  -1 means "not yet sent".
 */
let repeatPendingSeq = -1;
/**
 * The most recent ncom packet sequence number acknowledged by the server
 * via a comc response.  -1 means no ack has been received yet.
 */
let lastNcomAcked = -1;
/**
 * The sequence number embedded in the most recently sent ncom packet.
 * Set inside sendCommand so recordRepeatSend() can read it.
 */
let lastNcomSeqSent = -1;

// ── Module wiring ────────────────────────────────────────────────────────────

/** Set the connection used to send commands. */
export function setSocket(sock: CrossfireSocket): void {
  csocket = sock;
}

/** Set the player state. */
export function setCpl(p: Player): void {
  cpl = p;
}

/**
 * Reset all player-command state so a fresh session or replay can start from a
 * deterministic baseline.
 */
export function resetPlayerCommandState(): void {
  csocket = null;
  cpl = null;
  dfire = -1;
  drun = -1;
  lastCommand = "";
  repeatPendingCmd = "";
  repeatPendingSeq = -1;
  lastNcomAcked = -1;
  lastNcomSeqSent = -1;
}

// ── Player initialization ────────────────────────────────────────────────────

/**
 * Initialise the player object with data received from the server.
 */
export function newPlayer(
  tag: number,
  name: string,
  weight: number,
  face: number,
): void {
  if (!cpl || !cpl.ob) {
    return;
  }
  cpl.ob.tag = tag;
  cpl.ob.nrof = 1;
  cpl.ob.dName = name;
  cpl.ob.weight = weight / 1000;
  cpl.ob.face = face;

  // Clear spell data on new player.
  cpl.spelldata = [];
}

// ── Simple commands ──────────────────────────────────────────────────────────

/** Ask the server what is at view position (x, y), relative to the player. */
export function lookAt(x: number, y: number): void {
  if (!csocket) {
    return;
  }
  csocket.sendString(`lookat ${x} ${y}`);
  notifyUiNavCommandIssued();
}

/** Apply (use, wear, open...) the item with tag `tag`. */
export function clientSendApply(tag: number): void {
  if (!csocket) {
    return;
  }
  csocket.sendString(`apply ${tag}`);
  notifyUiNavCommandIssued();
}

/** Examine the item with tag `tag`. */
export function clientSendExamine(tag: number): void {
  if (!csocket) {
    return;
  }
  csocket.sendString(`examine ${tag}`);
  notifyUiNavCommandIssued();
}

/**
 * Move `nrof` of item `tag` (0 = all) into location `loc`: a container's tag,
 * the player's tag for the inventory, or 0 for the ground.
 * @param stayInUiNav Keep UI navigation mode on, so several items can be moved in a row.
 */
export function clientSendMove(
  loc: number,
  tag: number,
  nrof: number,
  stayInUiNav = false,
): void {
  if (!csocket) {
    return;
  }
  csocket.sendString(`move ${loc} ${tag} ${nrof}`);
  if (!stayInUiNav) {
    notifyUiNavCommandIssued();
  }
}

// ── Fire / Run ───────────────────────────────────────────────────────────────

/** Fire in direction `dir`, unless already firing that way. */
export function fireDir(dir: number): void {
  if (cpl && cpl.inputState !== InputState.Playing) {
    return;
  }
  if (dir !== dfire) {
    if (sendCommand(`fire ${dir}`, cpl ? cpl.count : 0, SC_NORMAL)) {
      dfire = dir;
      if (cpl) {
        cpl.count = 0;
      }
    }
  } else {
    dfire &= 0xff;
  }
}

/** Mark firing as stopped; clearFire() sends the fire_stop. */
export function stopFire(): void {
  if (cpl && cpl.inputState !== InputState.Playing) {
    return;
  }
  dfire |= 0x100;
}

/** Actually send fire_stop if we were firing. */
export function clearFire(): void {
  if (dfire !== -1) {
    sendCommand("fire_stop", -1, SC_FIRERUN);
    dfire = -1;
  }
}

/** Run in direction `dir`, unless already running that way. */
export function runDir(dir: number): void {
  if (dir !== drun) {
    if (sendCommand(`run ${dir}`, -1, SC_NORMAL)) {
      drun = dir;
    }
  } else {
    drun &= 0xff;
  }
}

/** Send run_stop and mark running as stopped. */
export function stopRun(): void {
  sendCommand("run_stop", -1, SC_FIRERUN);
  drun |= 0x100;
}

/** Send run_stop if running, and forget the run direction. */
export function clearRun(): void {
  if (drun !== -1) {
    sendCommand("run_stop", -1, SC_FIRERUN);
    drun = -1;
  }
}

// ── Direction helpers ────────────────────────────────────────────────────────

/**
 * Send a directional walk command for the given direction.
 */
export function walkDir(dir: number): void {
  sendCommand(directionName(dir), -1, SC_MOVETO);
}

// ── Core command sending ─────────────────────────────────────────────────────

/**
 * Send a command to the server using the ncom protocol.
 * Returns 1 if the command was sent, 0 otherwise.
 */
export function sendCommand(
  command: string,
  repeat: number,
  mustSend: number,
): number {
  if (!csocket) {
    return 0;
  }

  if (cpl && cpl.inputState === InputState.ReplyOne) {
    LOG(
      LogLevel.Error,
      "player::sendCommand",
      `Won't send command '${command}' — in reply mode`,
    );
    if (cpl) {
      cpl.count = 0;
    }
    return 0;
  }

  // Commands sent that the server has not acknowledged (comc) yet.
  const commdiff =
    (csocket.commandSent - csocket.commandReceived + COMMAND_MAX) % COMMAND_MAX;

  // Drop duplicate commands when the command window is full.
  if (commdiff > useConfig.cWindow && !mustSend && command === lastCommand) {
    if (repeat !== -1 && cpl) {
      cpl.count = 0;
    }
    return 0;
  }

  // Track last command for keybinding and dedup purposes.
  lastCommand = command;

  csocket.commandSent = (csocket.commandSent + 1) % COMMAND_MAX;
  lastNcomSeqSent = csocket.commandSent;

  const sl = new SockList();
  sl.addString("ncom ");
  sl.addShort(csocket.commandSent);
  sl.addInt(repeat);
  sl.addString(command);
  csocket.send(sl);

  if (repeat !== -1 && cpl) {
    cpl.count = 0;
  }
  notifyUiNavCommandIssued();
  return 1;
}

// ── Reply ────────────────────────────────────────────────────────────────────

/**
 * Send a text reply to a server query.
 *
 * @param text   The reply.
 * @param secret True for a hidden-input query (a password): the reply is
 *               then left out of logs and recordings.
 */
export function sendReply(text: string, secret = false): void {
  csocket?.sendString(
    `reply ${text}`,
    secret ? `reply ${REDACTED_PASSWORD}` : undefined,
  );
}

/** Return the last command string sent via sendCommand (for keybinding use). */
export function getLastCommand(): string {
  return lastCommand;
}

/**
 * Set the last command string without sending it to the server.
 * Used by local `bind`/`gamepad_bind` commands to prime the bind dialogs.
 */
export function setLastCommand(cmd: string): void {
  lastCommand = cmd;
}

/** Return the sequence number of the most recently sent ncom packet. */
export function getLastNcomSeqSent(): number {
  return lastNcomSeqSent;
}

/**
 * Check whether a specific ncom sequence number has been acknowledged
 * by the server.  Returns true if the server has acked this sequence or
 * any later one (accounting for 256-wrap), or if seq is -1 (no-op).
 */
export function isNcomAcked(seq: number): boolean {
  if (seq === -1 || lastNcomAcked === -1) return seq === -1;
  // Modular distance: how many packets ahead is lastNcomAcked?
  // If it's 0..127 ahead, the seq has been acked.  If 128..255
  // ahead, lastNcomAcked is actually behind seq.
  const diff = (lastNcomAcked - seq + 256) % 256;
  return diff <= 127;
}

// ── Key-repeat throttle (comc-ack based) ────────────────────────────────────

/**
 * Record that the server has acknowledged a ncom packet.
 * Called by the `comc` command handler with the packet number from the server.
 */
export function notifyNcomAck(seq: number): void {
  lastNcomAcked = seq;
  if (csocket) csocket.commandReceived = seq;
}

/**
 * Check whether a key-repeat event for `cmd` should be forwarded.
 *
 * Returns true (and clears the pending sequence) when:
 *  - The command differs from the one currently being throttled (new key), or
 *  - The server has already acknowledged the previous ncom for this command.
 *
 * Returns false (drop) when the same command is still in-flight (no comc yet).
 */
export function checkRepeatThrottle(cmd: string): boolean {
  if (cmd !== repeatPendingCmd) {
    // Different command: allow and start tracking the new one.
    repeatPendingCmd = cmd;
    repeatPendingSeq = -1;
    return true;
  }
  // Same command: allow only if no ack is expected (first repeat) or the
  // previous ncom, or any later one, has already been acknowledged.
  if (isNcomAcked(repeatPendingSeq)) {
    return true;
  }
  return false; // still waiting for comc ack
}

/**
 * Record the ncom packet sequence number that was just sent for the current
 * repeat command.  Must be called immediately after a successful send so we
 * know which comc ack to wait for.
 */
export function recordRepeatSend(): void {
  repeatPendingSeq = lastNcomSeqSent;
}

/**
 * Reset the key-repeat throttle.  Call this when the player releases a key
 * so that immediately re-pressing the same key sends the command right away
 * without waiting for the comc ack.
 */
export function resetRepeatThrottle(): void {
  repeatPendingCmd = "";
  repeatPendingSeq = -1;
}
