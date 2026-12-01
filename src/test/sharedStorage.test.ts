import { describe, expect, it } from "vite-plus/test";
import { createSharedStore } from "./sharedStorage";

const KEY = "workspace";

describe("createSharedStore (the test double itself)", () => {
  function twoTabs() {
    const shared = createSharedStore(KEY);
    return { shared, writer: shared.createTab(), reader: shared.createTab() };
  }

  it("queues an event for the other tabs only, never for the writer", () => {
    const { shared, writer, reader } = twoTabs();

    writer.storage.setItem(KEY, "v1");

    expect(reader.pendingEvents).toEqual([{ key: KEY, oldValue: null, newValue: "v1" }]);
    expect(writer.pendingEvents).toEqual([]);
    expect(shared.read(KEY)).toBe("v1");
  });

  it("fires nothing when the value written is the one already stored, but still counts the write", () => {
    const { shared, writer, reader } = twoTabs();
    writer.storage.setItem(KEY, "v1");
    reader.deliverEvents();

    writer.storage.setItem(KEY, "v1");

    expect(reader.pendingEvents).toEqual([]);
    expect(writer.writes).toEqual(["v1", "v1"]);
    expect(shared.allWrites).toEqual(["v1", "v1"]);
  });

  it("fires newValue null when the key is removed, and nothing when it was absent", () => {
    const { writer, reader } = twoTabs();
    writer.storage.removeItem(KEY);
    expect(reader.pendingEvents).toEqual([]);

    writer.storage.setItem(KEY, "v1");
    reader.deliverEvents();
    writer.storage.removeItem(KEY);

    expect(reader.pendingEvents).toEqual([{ key: KEY, oldValue: "v1", newValue: null }]);
  });

  it("fires one event with key null when a non-empty area is cleared, none when it is empty", () => {
    const { writer, reader } = twoTabs();
    writer.storage.clear();
    expect(reader.pendingEvents).toEqual([]);

    writer.storage.setItem("other", "x");
    writer.storage.clear();

    expect(reader.pendingEvents).toEqual([{ key: null, newValue: null }]);
  });

  it("ignores other keys", () => {
    const { reader, writer } = twoTabs();

    writer.storage.setItem("other", "x");
    writer.storage.removeItem("other");

    expect(reader.pendingEvents).toEqual([]);
  });

  it("delivers the queued events to the tab's event target as StorageEvents", () => {
    const { writer, reader } = twoTabs();
    const received: Array<{ key: string | null; newValue: string | null }> = [];
    reader.eventTarget.addEventListener("storage", (event) => {
      const { key, newValue } = event as StorageEvent;
      received.push({ key, newValue });
    });

    writer.storage.setItem(KEY, "v1");
    writer.storage.removeItem(KEY);
    reader.deliverEvents();

    expect(received).toEqual([
      { key: KEY, newValue: "v1" },
      { key: KEY, newValue: null },
    ]);
    expect(reader.pendingEvents).toEqual([]);
  });
});
