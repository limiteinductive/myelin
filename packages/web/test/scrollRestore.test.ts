import { describe, expect, it } from "vitest";
import { readScrollMap, readScrollPosition, writeScrollPosition, type StorageLike } from "../src/scrollRestore.js";

function memoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
  };
}

describe("scrollRestore storage", () => {
  it("stores and restores per-stage scroll positions scoped by user", () => {
    const s = memoryStorage();
    writeScrollPosition("u1", "exploration:abc", 412.6, s);
    writeScrollPosition("u2", "exploration:abc", 90, s);

    expect(readScrollPosition("u1", "exploration:abc", s)).toBe(413);
    expect(readScrollPosition("u2", "exploration:abc", s)).toBe(90);
    expect(readScrollPosition("u1", "unit:missing", s)).toBeNull();
  });

  it("clamps negative values to 0 and preserves explicit 0 saves", () => {
    const s = memoryStorage();
    writeScrollPosition("u1", "unit:1", 250, s);
    writeScrollPosition("u1", "unit:1", -12, s);
    expect(readScrollPosition("u1", "unit:1", s)).toBe(0);
  });

  it("evicts oldest keys beyond 50 entries in LRU order", () => {
    const s = memoryStorage();
    for (let i = 0; i < 55; i++) {
      writeScrollPosition("u1", `k${i}`, i * 10, s);
    }
    const all = readScrollMap("u1", s);
    expect(Object.keys(all)).toHaveLength(50);
    expect(all.k0).toBeUndefined();
    expect(all.k4).toBeUndefined();
    expect(all.k5).toBe(50);
    expect(all.k54).toBe(540);
  });

  it("ignores corrupted storage payloads gracefully", () => {
    const s = memoryStorage();
    s.setItem("myelin:scroll:v1:u1", "{not-json");
    expect(readScrollMap("u1", s)).toEqual({});
    expect(readScrollPosition("u1", "explore", s)).toBeNull();
  });
});
