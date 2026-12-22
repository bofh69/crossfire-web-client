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
