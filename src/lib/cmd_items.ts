/**
 * cmd_items.ts — Item and spell command handlers.
 * Extracted from commands.ts.
 */

import {
  UPD_LOCATION,
  UPD_FLAGS,
  UPD_WEIGHT,
  UPD_FACE,
  UPD_NAME,
  UPD_ANIM,
  UPD_ANIMSPEED,
  UPD_NROF,
  UPD_SP_MANA,
  UPD_SP_GRACE,
  UPD_SP_DAMAGE,
  type Spell,
} from "./protocol.js";
import { BinaryReader } from "./binary_reader.js";
import { clearCharacterNotifications } from "./cmd_notifications.js";
import { playerStats, resetPlayerStats } from "./cmd_stats.js";
import {
  locateItem,
  removeItem,
  removeItemInventory,
  updateItem,
  registerPlayerTag,
} from "./item.js";
import { resetPlayerData, getCpl } from "./init.js";
import { newPlayer } from "./player.js";
import { LOG } from "./misc.js";
import { LogLevel } from "./protocol.js";
import { gameEvents } from "./events.js";
import {
  updateHotbarFacesFromSpell,
  updateHotbarSlotFromItem,
} from "./hotbar.js";

/** Known spells */
export const spells: Spell[] = [];

/** Handle `player`: a character has entered the game; set up the player object and reset per-character state. */
export function PlayerCmd(data: DataView, len: number): void {
  const reader = new BinaryReader(data, len);
  const tag = reader.readInt32();
  const weight = reader.readInt32();
  const face = reader.readInt32();
  const nameLen = reader.readUint8();
  const name = reader.readString(nameLen);
  if (reader.pos !== len) {
    LOG(
      LogLevel.Warning,
      "PlayerCmd",
      `lengths do not match (${reader.pos}!=${len})`,
    );
  }
  // Clear stale inventory and spell data from any previous session.
  const cpl = getCpl();
  if (cpl) {
    removeItemInventory(cpl.ob);
    removeItemInventory(cpl.below);
  }
  spells.length = 0;
  // Stats, quests and knowledge of a character played earlier on this
  // connection (e.g. after a bed to reality) must not carry over.
  resetPlayerStats();
  clearCharacterNotifications();
  resetPlayerData();
  newPlayer(tag, name, weight, face);
  registerPlayerTag(tag);
  LOG(LogLevel.Info, "PlayerCmd", `Player: ${name} tag=${tag}`);
  // Load the per-character settings.  This must happen before emitting
  // playerUpdate (and before any addspell / item2 packets that follow) so
  // that hotbar face/tag matching works regardless of loginmethod ordering.
  gameEvents.emit("characterLogin", name);
  gameEvents.emit("playerUpdate");
  gameEvents.emit("statsUpdate", playerStats);
  gameEvents.emit("questUpdate");
  gameEvents.emit("knowledgeUpdate");
}

/** Handle `item2`: add or update items in the inventory, a container or the ground. */
export function Item2Cmd(data: DataView, len: number): void {
  const reader = new BinaryReader(data, len);
  const location = reader.readInt32();
  let hotbarChanged = false;
  while (reader.remaining > 0) {
    const tag = reader.readInt32();
    const flags = reader.readInt32();
    const weight = reader.readInt32();
    const face = reader.readInt32();
    const nameLen = reader.readUint8();
    const name = reader.readString(nameLen);
    const anim = reader.readInt16();
    const animSpeed = reader.readUint8();
    const nrof = reader.readInt32();
    const type = reader.readInt16();
    updateItem(
      tag,
      location,
      name,
      weight,
      face,
      flags,
      anim,
      animSpeed,
      nrof,
      type,
    );
    // Only sync hotbar for player-inventory items; ground/map items cannot be
    // in hotbar slots and the extra work causes unnecessary UI churn.
    const playerTag = getCpl()?.ob?.tag;
    if (playerTag && location === playerTag) {
      const sName = locateItem(tag)?.sName ?? "";
      if (sName)
        hotbarChanged =
          updateHotbarSlotFromItem(sName, tag, face) || hotbarChanged;
    }
  }
  gameEvents.emit("playerUpdate");
  if (hotbarChanged) gameEvents.emit("hotbarUpdate");
}

/** Handle `upditem`: change the fields of one item that the UPD_* flags list. */
export function UpdateItemCmd(data: DataView, len: number): void {
  const reader = new BinaryReader(data, len);
  const updateFlags = reader.readUint8();
  const tag = reader.readInt32();
  const item = locateItem(tag);
  if (!item) return;

  let loc = item.env ? item.env.tag : 0;
  let weight = item.weight * 1000;
  let face = item.face;
  let flags = item.flagsval;
  let anim = item.animationId;
  let animspeed = item.animSpeed;
  let nrof = item.nrof;
  let name = "";

  if (updateFlags & UPD_LOCATION) {
    loc = reader.readInt32();
  }
  if (updateFlags & UPD_FLAGS) {
    flags = reader.readInt32();
  }
  if (updateFlags & UPD_WEIGHT) {
    weight = reader.readInt32();
  }
  if (updateFlags & UPD_FACE) {
    face = reader.readInt32();
  }
  if (updateFlags & UPD_NAME) {
    const nameLen = reader.readUint8();
    name = reader.readString(nameLen);
  }
  if (reader.pos > len) {
    LOG(
      LogLevel.Warning,
      "UpdateItemCmd",
      `Overread buffer: ${reader.pos} > ${len}`,
    );
    return;
  }
  if (updateFlags & UPD_ANIM) {
    anim = reader.readInt16();
  }
  if (updateFlags & UPD_ANIMSPEED) {
    animspeed = reader.readUint8();
  }
  if (updateFlags & UPD_NROF) {
    nrof = reader.readInt32();
  }

  updateItem(
    tag,
    loc,
    name,
    weight,
    face,
    flags,
    anim,
    animspeed,
    nrof,
    item.type,
  );
  gameEvents.emit("playerUpdate");
}

/** Handle `delitem`: remove items by tag. */
export function DeleteItemCmd(data: DataView, len: number): void {
  const reader = new BinaryReader(data, len);
  while (reader.remaining > 0) {
    const tag = reader.readInt32();
    const item = locateItem(tag);
    if (item) removeItem(item);
  }
  gameEvents.emit("playerUpdate");
}

/** Handle `delinv`: remove everything inside an item, or on the ground for tag 0. */
export function DeleteInventoryCmd(data: string): void {
  const tag = parseInt(data, 10);
  const item = locateItem(tag);
  if (item) {
    removeItemInventory(item);
  } else {
    LOG(LogLevel.Warning, "DeleteInventoryCmd", `Invalid tag: ${tag}`);
  }
  gameEvents.emit("playerUpdate");
}

/** The spellmon level the server agreed to: 2 adds usage and requirements. */
let spellmonLevel = 1;

/**
 * Record the server's answer to `setup spellmon`; the client asks for 1 and
 * then 2, so the last value accepted is the one in use.
 *
 * @param value The setup reply value ("1", "2" or "FALSE").
 */
export function setSpellmonLevel(value: string): void {
  if (value === "1" || value === "2") spellmonLevel = Number(value);
}

/** Handle `addspell`: add spells to the spell list. */
export function AddspellCmd(data: DataView, len: number): void {
  const reader = new BinaryReader(data, len);
  let hotbarChanged = false;
  while (reader.remaining > 0) {
    const tag = reader.readInt32();
    const spellLevel = reader.readInt16();
    const castingTime = reader.readInt16();
    const mana = reader.readInt16();
    const grace = reader.readInt16();
    const damage = reader.readInt16();
    const skill = reader.readUint8();
    const path = reader.readInt32();
    const face = reader.readInt32();
    const nameLen = reader.readUint8();
    const name = reader.readString(nameLen);
    const msgLen = reader.readInt16();
    const message = reader.readString(msgLen);

    // spellmon 2 extension fields, only sent when the server accepted it.
    // usage: 1 byte (SPELL_USAGE_*); requirements: 1-byte length + string
    let usage = 0;
    let requirements = "";
    if (spellmonLevel >= 2) {
      usage = reader.readUint8();
      const reqLen = reader.readUint8();
      requirements = reader.readString(reqLen);
    }

    const spell: Spell = {
      name,
      message,
      tag,
      level: spellLevel,
      time: castingTime,
      sp: mana,
      grace: grace,
      dam: damage,
      skillNumber: skill,
      skill: "",
      path,
      face,
      usage,
      requirements,
    };
    spells.push(spell);
    hotbarChanged = updateHotbarFacesFromSpell(name, face) || hotbarChanged;
  }
  gameEvents.emit("spellUpdate");
  if (hotbarChanged) gameEvents.emit("hotbarUpdate");
}

/** Handle `updspell`: change the mana, grace or damage of a known spell. */
export function UpdspellCmd(data: DataView, len: number): void {
  const reader = new BinaryReader(data, len);
  const flags = reader.readUint8();
  const tag = reader.readInt32();
  const spell = spells.find((s) => s.tag === tag);
  if (!spell) return;
  if (flags & UPD_SP_MANA) {
    spell.sp = reader.readInt16();
  }
  if (flags & UPD_SP_GRACE) {
    spell.grace = reader.readInt16();
  }
  if (flags & UPD_SP_DAMAGE) {
    spell.dam = reader.readInt16();
  }
  gameEvents.emit("spellUpdate");
}

/** Handle `delspell`: remove a spell from the spell list. */
export function DeleteSpellCmd(data: DataView, len: number): void {
  const reader = new BinaryReader(data, len);
  const tag = reader.readInt32();
  const idx = spells.findIndex((s) => s.tag === tag);
  if (idx >= 0) spells.splice(idx, 1);
  gameEvents.emit("spellUpdate");
}
