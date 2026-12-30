import { describe, it, expect, beforeEach } from "bun:test";
import { handleWriteExecuteRequest, sanitizeForJson } from "./write-execute";

// ── Figma global mock ─────────────────────────────────────────────────────────

let commitUndoCalled: boolean;

const makeRequest = (type: string, params?: any) => ({
  type,
  requestId: "req-test-1",
  nodeIds: [],
  params: params ?? {},
});

beforeEach(() => {
  commitUndoCalled = false;
  (globalThis as any).figma = {
    currentPage: {
      id: "0:1",
      type: "PAGE",
      name: "Page 1",
      parent: null,
      children: [],
    },
    mixed: Symbol("figma.mixed"),
    commitUndo: () => { commitUndoCalled = true; },
  };
});

// ── execute_figma_code ────────────────────────────────────────────────────────

describe("execute_figma_code", () => {
  it("returns null for other request types", async () => {
    const res = await handleWriteExecuteRequest(makeRequest("set_text"));
    expect(res).toBeNull();
  });

  it("executes code with the figma global in scope", async () => {
    const res = await handleWriteExecuteRequest(makeRequest("execute_figma_code", {
      code: "return figma.currentPage.name;",
    }));
    expect(res?.data.error).toBeNull();
    expect(res?.data.result).toBe("Page 1");
  });

  it("supports await inside the code body", async () => {
    const res = await handleWriteExecuteRequest(makeRequest("execute_figma_code", {
      code: "const v = await Promise.resolve(21); return v * 2;",
    }));
    expect(res?.data.error).toBeNull();
    expect(res?.data.result).toBe(42);
  });

  it("returns null result when nothing is returned", async () => {
    const res = await handleWriteExecuteRequest(makeRequest("execute_figma_code", {
      code: "const x = 1;",
    }));
    expect(res?.data.error).toBeNull();
    expect(res?.data.result).toBeNull();
  });

  it("survives a trailing line comment", async () => {
    const res = await handleWriteExecuteRequest(makeRequest("execute_figma_code", {
      code: "return 7; // trailing comment without newline",
    }));
    expect(res?.data.error).toBeNull();
    expect(res?.data.result).toBe(7);
  });

  it("captures console output into logs", async () => {
    const res = await handleWriteExecuteRequest(makeRequest("execute_figma_code", {
      code: 'console.log("hello", 42); console.warn("careful"); return 1;',
    }));
    expect(res?.data.error).toBeNull();
    expect(res?.data.logs.some((l: string) => l.includes("hello") && l.includes("42"))).toBe(true);
    expect(res?.data.logs.some((l: string) => l.startsWith("[warn]") && l.includes("careful"))).toBe(true);
  });

  it("serializes objects written with console.log", async () => {
    const res = await handleWriteExecuteRequest(makeRequest("execute_figma_code", {
      code: 'console.log({ a: 1 }); return 1;',
    }));
    expect(res?.data.logs[0]).toContain('"a":1');
  });

  it("reports runtime errors with message and keeps logs", async () => {
    const res = await handleWriteExecuteRequest(makeRequest("execute_figma_code", {
      code: 'console.log("before"); throw new Error("boom");',
    }));
    expect(res?.data.result).toBeNull();
    expect(res?.data.error.message).toBe("boom");
    expect(res?.data.error.stack).toContain("boom");
    expect(res?.data.logs.some((l: string) => l.includes("before"))).toBe(true);
  });

  it("reports syntax errors instead of throwing", async () => {
    const res = await handleWriteExecuteRequest(makeRequest("execute_figma_code", {
      code: "return {{{;",
    }));
    expect(res?.data.error).not.toBeNull();
    expect(res?.data.error.message.length).toBeGreaterThan(0);
  });

  it("commits the undo step even when the code throws", async () => {
    await handleWriteExecuteRequest(makeRequest("execute_figma_code", {
      code: 'throw new Error("boom");',
    }));
    expect(commitUndoCalled).toBe(true);
  });

  it("throws when code is missing or blank", async () => {
    await expect(handleWriteExecuteRequest(makeRequest("execute_figma_code", {}))).rejects.toThrow("code is required");
    await expect(handleWriteExecuteRequest(makeRequest("execute_figma_code", { code: "   " }))).rejects.toThrow("code is required");
  });

  it("compacts Figma node objects in the result", async () => {
    const res = await handleWriteExecuteRequest(makeRequest("execute_figma_code", {
      code: "return figma.currentPage;",
    }));
    expect(res?.data.result).toEqual({ id: "0:1", type: "PAGE", name: "Page 1" });
  });

  it("does not compact plain data that merely resembles a node", async () => {
    const res = await handleWriteExecuteRequest(makeRequest("execute_figma_code", {
      code: 'return { id: "custom", type: "FRAME", extra: true };',
    }));
    expect(res?.data.result).toEqual({ id: "custom", type: "FRAME", extra: true });
  });

  it("serializes nested plain data", async () => {
    const res = await handleWriteExecuteRequest(makeRequest("execute_figma_code", {
      code: 'return { list: [1, "two", { three: [true] }] };',
    }));
    expect(res?.data.result).toEqual({ list: [1, "two", { three: [true] }] });
  });
});

// ── sanitizeForJson ───────────────────────────────────────────────────────────

describe("sanitizeForJson", () => {
  it("passes primitives through", () => {
    expect(sanitizeForJson("s")).toBe("s");
    expect(sanitizeForJson(1.5)).toBe(1.5);
    expect(sanitizeForJson(true)).toBe(true);
    expect(sanitizeForJson(null)).toBeNull();
    expect(sanitizeForJson(undefined)).toBeNull();
  });

  it("stringifies non-finite numbers", () => {
    expect(sanitizeForJson(NaN)).toBe("NaN");
    expect(sanitizeForJson(Infinity)).toBe("Infinity");
  });

  it("stringifies bigint", () => {
    expect(sanitizeForJson(10n)).toBe("10");
  });

  it("marks figma.mixed symbols distinctly", () => {
    expect(sanitizeForJson((globalThis as any).figma.mixed)).toBe("[figma.mixed]");
    expect(sanitizeForJson(Symbol("other"))).toContain("Symbol");
  });

  it("marks circular references", () => {
    const a: any = { x: 1 };
    a.self = a;
    expect(sanitizeForJson(a).self).toBe("[Circular]");
  });

  it("serializes the same object twice when it is not a cycle", () => {
    const shared = { v: 1 };
    const out = sanitizeForJson({ a: shared, b: shared });
    expect(out.a).toEqual({ v: 1 });
    expect(out.b).toEqual({ v: 1 });
  });

  it("caps depth", () => {
    let deep: any = {};
    let cur = deep;
    for (let i = 0; i < 20; i++) {
      cur.next = {};
      cur = cur.next;
    }
    const out = sanitizeForJson(deep);
    let walk = out;
    let hitMarker = false;
    for (let i = 0; i < 20; i++) {
      if (walk.next === "[MaxDepth]") { hitMarker = true; break; }
      walk = walk.next;
    }
    expect(hitMarker).toBe(true);
  });

  it("serializes Errors with name and message", () => {
    const out = sanitizeForJson(new TypeError("bad"));
    expect(out.name).toBe("TypeError");
    expect(out.message).toBe("bad");
  });

  it("serializes Dates as ISO strings", () => {
    expect(sanitizeForJson(new Date("2026-01-02T03:04:05Z"))).toBe("2026-01-02T03:04:05.000Z");
  });

  it("summarizes typed arrays", () => {
    expect(sanitizeForJson(new Uint8Array(4))).toContain("Uint8Array");
    expect(sanitizeForJson(new Uint8Array(4))).toContain("4 bytes");
  });

  it("serializes Maps and Sets", () => {
    expect(sanitizeForJson(new Set([1, 2]))).toEqual([1, 2]);
    expect(sanitizeForJson(new Map([["k", 3]]))).toEqual({ k: 3 });
  });

  it("caps very long arrays", () => {
    const big = Array.from({ length: 600 }, (_, i) => i);
    const out = sanitizeForJson(big);
    expect(out.length).toBe(501);
    expect(out[500]).toContain("100 more items");
  });

  it("compacts node-like objects and keeps their id/type/name", () => {
    const node = { id: "5:5", type: "TEXT", name: "Label", parent: null, characters: "hi" };
    expect(sanitizeForJson(node)).toEqual({ id: "5:5", type: "TEXT", name: "Label" });
  });

  it("fully serializes lowercase-type paint objects", () => {
    const paint = { type: "SOLID", color: { r: 1, g: 0, b: 0 }, opacity: 1 };
    // "SOLID" is uppercase but there is no id — not a node.
    expect(sanitizeForJson(paint)).toEqual(paint);
  });

  it("marks functions", () => {
    expect(sanitizeForJson(function namedFn() {})).toBe("[Function namedFn]");
  });
});
