import { beforeEach, describe, expect, test, vi } from "vitest";

/** Make a minimal `localStorage` backed by a Map. */
function fakeLocalStorage() {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => [...store.keys()][index] ?? null,
    removeItem: (key: string) => void store.delete(key),
    setItem: (key: string, value: string) => void store.set(key, value),
  };
}

describe("key binding scopes", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal("localStorage", fakeLocalStorage());
  });

  test("a character binding does not remove the global binding", async () => {
    const storage = await import("../src/lib/storage");
    const keys = await import("../src/lib/keys");
    const { gameEvents } = await import("../src/lib/events");

    storage.saveConfig("keybindings", [
      { keysym: "a", flags: "N", command: "global-a" },
    ]);
    storage.saveConfig(storage.charConfigKey("keybindings_char", "alice"), [
      { keysym: "a", flags: "N", command: "char-a" },
    ]);

    keys.keybindingsInit();
    gameEvents.emit("characterLogin", "alice");

    const commands = keys.getBindings().map((kb) => kb.command);
    expect(commands).toContain("char-a");
    expect(commands).toContain("global-a");

    // Any save writes the global list back; it must still hold global-a.
    keys.saveBindingScopes([]);
    const saved = storage.loadConfig<Array<{ command: string }>>(
      "keybindings",
      [],
    );
    expect(saved.map((b) => b.command)).toContain("global-a");
  });
});

describe("markup colours", () => {
  test("accepts hex with or without # and colour names", async () => {
    const { markupColor, parseMarkup } = await import("../src/lib/markup");
    expect(markupColor("ff5500")).toBe("#ff5500");
    expect(markupColor("#ff5500")).toBe("#ff5500");
    expect(markupColor("#f50")).toBe("#f50");
    expect(markupColor("Blue")).toBe("blue");
    expect(markupColor("red;x")).toBeNull();

    const spans = parseMarkup("[color=#00ff00]green[/color]", "#000000");
    expect(spans.find((s) => s.text === "green")?.color).toBe("#00ff00");
  });
});

describe("replay log parsing", () => {
  test("keeps KEY and UI lines next to the entries they came with", async () => {
    const { parseReplayLogFile } = await import("../src/lib/replay");
    const text = [
      '1\tUI\t{"action":"x"}',
      '2\tMARK\t"start"',
      "3\tKEY\t{}",
      '4\tMARK\t"end"',
      '5\tUI\t{"action":"y"}',
    ].join("\n");
    const parsed = parseReplayLogFile(text);
    expect(parsed.entries).toHaveLength(2);
    expect(parsed.entries[0]!.precedingLines).toEqual([
      '1\tUI\t{"action":"x"}',
    ]);
    expect(parsed.entries[1]!.precedingLines).toEqual(["3\tKEY\t{}"]);
    expect(parsed.trailingLines).toEqual(['5\tUI\t{"action":"y"}']);
  });
});

describe("default key bindings", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal("localStorage", fakeLocalStorage());
  });

  test("plain e examines and + / - rotate with any modifier", async () => {
    const keys = await import("../src/lib/keys");
    keys.keybindingsInit();
    const bindings = keys.getBindings();
    const find = (keysym: string, flags: number) =>
      bindings.find((kb) => kb.keysym === keysym && kb.flags === flags);
    expect(find("e", 0)?.command).toBe("examine");
    expect(find("e", keys.KEYF_MOD_CTRL)?.command).toBe("examine");
    expect(find("+", keys.KEYF_ANY)?.command).toBe("rotateshoottype");
    expect(find("-", keys.KEYF_ANY)?.command).toBe("rotateshoottype -");
  });
});

describe("config storage", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  test("falls back to memory when localStorage is blocked", async () => {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("blocked", "SecurityError");
      },
    });
    try {
      const storage = await import("../src/lib/storage");
      expect(storage.loadConfig("x", 1)).toBe(1);
      storage.saveConfig("x", 2);
      expect(storage.loadConfig("x", 1)).toBe(2);
    } finally {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });
});

describe("items", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  /** Set up the player, an open chest (10) holding 11, and a rock (12). */
  async function setup() {
    const items = await import("../src/lib/item");
    const { F_OPEN } = await import("../src/lib/protocol");
    const player = items.playerItem();
    const map = items.mapItem();
    items.registerPlayerTag(1);
    const cpl = { container: null, ob: player, below: map };
    items.setCpl(cpl as unknown as Parameters<typeof items.setCpl>[0]);
    const chest = (flags: number) =>
      items.updateItem(10, 0, "chest\0chests", 1000, 1, flags, 0, 0, 1, 0);
    const rock = () =>
      items.updateItem(12, 0, "rock\0rocks", 1000, 1, 0, 0, 0, 1, 0);
    chest(F_OPEN);
    items.updateItem(11, 10, "sword\0swords", 1000, 1, 0, 0, 0, 1, 0);
    rock();
    const tags = (env: { inv: unknown }) => {
      const out: number[] = [];
      for (let i = env.inv as { tag: number; next: unknown } | null; i;) {
        out.push(i.tag);
        i = i.next as typeof i;
      }
      return out;
    };
    return { items, player, map, cpl, chest, rock, tags, F_OPEN };
  }

  test("an open ground container survives a look refresh", async () => {
    const { items, map, chest, rock, tags, F_OPEN } = await setup();
    items.removeItemInventory(map); // delinv 0
    chest(F_OPEN);
    rock();
    expect(tags(map)).toEqual([10, 12]);
  });

  test("dropping an open container keeps the inventory", async () => {
    const { items, player, map, cpl, tags, F_OPEN } = await setup();
    const quiver = (loc: number, flags: number) =>
      items.updateItem(20, loc, "quiver\0quivers", 1000, 1, flags, 0, 0, 1, 0);
    items.removeItemInventory(player);
    quiver(1, F_OPEN);
    items.updateItem(21, 1, "apple\0apples", 100, 1, 0, 0, 0, 1, 0);
    items.updateItem(22, 20, "arrow\0arrows", 10, 9, 0, 0, 0, 1, 0);
    const open = items.locateItem(20);
    expect(cpl.container).toBe(open);
    // Drop: the server deletes it from the inventory and lists it on the
    // ground; then it closes.
    items.removeItem(open);
    quiver(0, F_OPEN);
    expect(tags(player)).toEqual([21]);
    expect(tags(map)).toContain(20);
    quiver(0, 0);
    expect(cpl.container).toBeNull();
  });

  test("moving an open container keeps its object", async () => {
    const { items, player, map, cpl, tags, F_OPEN } = await setup();
    items.updateItem(21, 1, "apple\0apples", 100, 1, 0, 0, 0, 1, 0);
    const open = items.locateItem(10);
    items.updateItem(10, 1, "chest\0chests", 1000, 1, F_OPEN, 0, 0, 1, 0);
    expect(items.locateItem(10)).toBe(open);
    expect(tags(map)).not.toContain(10);
    expect(tags(player)).toEqual([21, 10]);
    expect(cpl.container).toBe(open);
  });

  test("upditem without a name keeps the player's name", async () => {
    const { items, player } = await setup();
    items.updateItem(1, 0, "Pathor\0Pathor", 0, 1, 0, 0, 0, 1, 0);
    items.updateItem(1, 0, "", 5000, 1, 0, 0, 0, 1, 0);
    expect(player.dName).toBe("Pathor");
  });
});

describe("move-to destination", () => {
  test("follows a shift of the virtual map", async () => {
    vi.resetModules();
    const moveto = await import("../src/lib/mapdata_moveto");
    moveto.setMoveToCallbacks({
      plMpos: () => ({ px: 50, py: 50 }),
      stopRun: () => {},
      walkDir: () => {},
      runDir: () => {},
    });
    moveto.set_move_to(3, -2);
    moveto.shift_move_to(64, -64);
    expect([moveto.moveToX, moveto.moveToY]).toEqual([117, -16]);
  });
});

describe("chat markup text", () => {
  test("keeps text in brackets that is not a tag", async () => {
    const { parseMarkup } = await import("../src/lib/markup");
    const text = (s: string) =>
      parseMarkup(s, "#000000")
        .map((span) => span.text)
        .join("");
    expect(text("I need [3] potions")).toBe("I need [3] potions");
    expect(text("a[b")).toBe("a[b");
    expect(text("[b]bold[/b] plain")).toBe("bold plain");
  });
});

describe("password redaction", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  test("passwords are sent but not recorded", async () => {
    const recorded: string[] = [];
    vi.doMock("../src/lib/websocket-recording", () => ({
      recordIncomingWebSocketPayload: () => {},
      recordOutgoingWebSocketPayload: (payload: Uint8Array) =>
        recorded.push(new TextDecoder().decode(payload)),
    }));
    try {
      const { CrossfireSocket } = await import("../src/lib/newsocket");
      const { sendReply, setSocket } = await import("../src/lib/player");
      const sent: string[] = [];
      const socket = new CrossfireSocket("ws://test");
      // Stand in for an open WebSocket.
      Object.assign(socket, {
        ws: {
          readyState: WebSocket.OPEN,
          send: (data: Uint8Array) => sent.push(new TextDecoder().decode(data)),
        },
      });
      setSocket(socket);

      sendReply("hunter2", true);
      sendReply("yes");

      expect(sent).toEqual(["reply hunter2", "reply yes"]);
      expect(recorded).toEqual(["reply ********", "reply yes"]);
    } finally {
      vi.doUnmock("../src/lib/websocket-recording");
    }
  });
});

describe("login fields", () => {
  test("names and passwords over 255 bytes are refused", async () => {
    const { checkLoginFieldLengths } = await import("../src/lib/client");
    expect(checkLoginFieldLengths("bob", "x".repeat(255))).toBe("");
    expect(checkLoginFieldLengths("bob", "x".repeat(256))).not.toBe("");
    // Bytes, not characters: "å" is two bytes in UTF-8.
    expect(checkLoginFieldLengths("å".repeat(128))).not.toBe("");
  });
});

describe("spell list", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  /** An addspell entry without the spellmon 2 fields. */
  function spellBytes(tag: number, name: string): number[] {
    const out: number[] = [];
    const int = (v: number, n: number) => {
      for (let i = n - 1; i >= 0; i--) out.push((v >> (8 * i)) & 0xff);
    };
    int(tag, 4);
    for (let i = 0; i < 5; i++) int(1, 2); // level, time, mana, grace, damage
    int(0, 1); // skill
    int(0, 4); // path
    int(0, 4); // face
    int(name.length, 1);
    for (const c of name) out.push(c.charCodeAt(0));
    int(0, 2); // message length
    return out;
  }

  test("spells parse when the server refused spellmon 2", async () => {
    const items = await import("../src/lib/cmd_items");
    items.setSpellmonLevel("1");
    items.setSpellmonLevel("FALSE");
    const bytes = new Uint8Array([
      ...spellBytes(7, "light"),
      ...spellBytes(8, "heal"),
    ]);
    items.AddspellCmd(new DataView(bytes.buffer), bytes.length);
    expect(items.spells.map((s) => [s.tag, s.name])).toEqual([
      [7, "light"],
      [8, "heal"],
    ]);
  });
});

describe("command window", () => {
  test("only comc acks count as received commands", async () => {
    vi.resetModules();
    const player = await import("../src/lib/player");
    const socket = { commandSent: 5, commandReceived: 0 };
    player.setSocket(
      socket as unknown as Parameters<typeof player.setSocket>[0],
    );
    player.notifyNcomAck(4);
    expect(socket.commandReceived).toBe(4);
  });
});

describe("saved settings", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal("localStorage", fakeLocalStorage());
  });

  test("a failed backup restore keeps the old settings", async () => {
    const storage = await import("../src/lib/storage");
    storage.saveConfig("a", 1);
    const store = localStorage as unknown as {
      setItem: (k: string, v: string) => void;
    };
    const setItem = store.setItem;
    let writes = 0;
    store.setItem = (k, v) => {
      if (++writes === 2) throw new DOMException("full", "QuotaExceededError");
      setItem(k, v);
    };
    const backup = storage.exportConfigBackup();
    backup.values = { b: 2, c: 3 };
    expect(() => storage.importConfigBackup(backup)).toThrow();
    store.setItem = setItem;
    expect(storage.loadConfig("a", 0)).toBe(1);
    expect(storage.loadConfig("b", 0)).toBe(0);
  });

  test("broken bindings are skipped and Ctrl+e examine gets plain e", async () => {
    const storage = await import("../src/lib/storage");
    storage.saveConfig("keybindings", [
      { keysym: "e", flags: "R", command: "examine" },
      { keysym: "x", command: "no flags" },
      null,
    ]);
    const keys = await import("../src/lib/keys");
    keys.keybindingsInit();
    const bindings = keys.getBindings();
    expect(bindings.map((kb) => kb.command)).not.toContain("no flags");
    expect(
      bindings.find((kb) => kb.keysym === "e" && kb.flags === 0)?.command,
    ).toBe("examine");
  });
});

describe("replay logs", () => {
  test("a KEY or UI line with U+2028 still loads", async () => {
    const { parseReplayLogFile } = await import("../src/lib/replay");
    const text = [
      `10\tKEY\t${JSON.stringify({ key: "a b", event: "press" })}`,
      `20\tUI\t${JSON.stringify({ action: "click", target: "x y" })}`,
      `30\tMARK\t${JSON.stringify("mark")}`,
    ].join("\n");
    const result = parseReplayLogFile(text);
    expect(result.marks.map((m) => m.label)).toEqual(["mark"]);
    expect(result.entries[0]!.precedingLines).toHaveLength(2);
  });
});
