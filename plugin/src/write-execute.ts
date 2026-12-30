// Escape-hatch handler — executes agent-supplied JavaScript inside the plugin
// sandbox with the full `figma` API in scope, and shapes the outcome into
// JSON-safe data the bridge can carry back to the MCP client.

const MAX_SERIALIZE_DEPTH = 6;
const MAX_ARRAY_ITEMS = 500;
const MAX_OBJECT_KEYS = 200;
const MAX_LOG_LINES = 100;

// Figma node types are all-caps tokens (FRAME, TEXT, BOOLEAN_OPERATION, …),
// unlike paint/effect types which never sit on objects that also carry an id.
const NODE_TYPE_RE = /^[A-Z_]+$/;

const looksLikeFigmaNode = (value: any): boolean => {
  try {
    return (
      typeof value.id === "string" &&
      typeof value.type === "string" &&
      NODE_TYPE_RE.test(value.type) &&
      ("removed" in value || "parent" in value)
    );
  } catch {
    // Reading any property of a removed node throws — still treat it as a node.
    return true;
  }
};

const compactNodeReference = (value: any): any => {
  try {
    const ref: any = { id: value.id, type: value.type };
    try {
      ref.name = value.name;
    } catch {
      // Node types without a name — the reference is still useful without it.
    }
    return ref;
  } catch {
    return "[Removed node]";
  }
};

// Best-effort conversion of arbitrary sandbox values into structured-clone-safe
// data. Nodes compact to references; anything unreadable degrades to a marker
// string instead of throwing, because losing one field must not sink the
// whole result.
export const sanitizeForJson = (value: any, seen = new Set<any>(), depth = 0): any => {
  if (value === null || value === undefined) return null;
  const t = typeof value;
  if (t === "string") return value;
  if (t === "number") return Number.isFinite(value) ? value : String(value);
  if (t === "boolean") return value;
  if (t === "bigint") return value.toString();
  if (t === "symbol") {
    return value === (figma as any).mixed ? "[figma.mixed]" : String(value);
  }
  if (t === "function") return `[Function${value.name ? ` ${value.name}` : ""}]`;
  if (depth >= MAX_SERIALIZE_DEPTH) return "[MaxDepth]";
  if (seen.has(value)) return "[Circular]";

  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack ?? null };
  }
  if (typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView(value)) {
    return `[${(value as any).constructor?.name ?? "TypedArray"} ${(value as any).byteLength} bytes]`;
  }
  if (typeof ArrayBuffer !== "undefined" && value instanceof ArrayBuffer) {
    return `[ArrayBuffer ${value.byteLength} bytes]`;
  }

  if (Array.isArray(value)) {
    seen.add(value);
    const out: any[] = value
      .slice(0, MAX_ARRAY_ITEMS)
      .map((item) => sanitizeForJson(item, seen, depth + 1));
    if (value.length > MAX_ARRAY_ITEMS) out.push(`[… ${value.length - MAX_ARRAY_ITEMS} more items]`);
    seen.delete(value);
    return out;
  }

  if (value instanceof Set) {
    seen.add(value);
    const items = Array.from(value);
    const out: any[] = items
      .slice(0, MAX_ARRAY_ITEMS)
      .map((item) => sanitizeForJson(item, seen, depth + 1));
    if (items.length > MAX_ARRAY_ITEMS) out.push(`[… ${items.length - MAX_ARRAY_ITEMS} more items]`);
    seen.delete(value);
    return out;
  }

  if (value instanceof Map) {
    seen.add(value);
    // Null-prototype objects so keys like "__proto__" survive as data instead
    // of silently writing to the prototype chain.
    const out: any = Object.create(null);
    let count = 0;
    for (const [k, v] of value) {
      if (count >= MAX_OBJECT_KEYS) {
        out["…"] = `${value.size - count} more entries`;
        break;
      }
      out[String(k)] = sanitizeForJson(v, seen, depth + 1);
      count++;
    }
    seen.delete(value);
    return out;
  }

  if (looksLikeFigmaNode(value)) return compactNodeReference(value);

  seen.add(value);
  const out: any = Object.create(null);
  const keys = Object.keys(value);
  for (const key of keys.slice(0, MAX_OBJECT_KEYS)) {
    try {
      out[key] = sanitizeForJson(value[key], seen, depth + 1);
    } catch {
      out[key] = "[Unreadable]";
    }
  }
  if (keys.length > MAX_OBJECT_KEYS) out["…"] = `${keys.length - MAX_OBJECT_KEYS} more keys`;
  seen.delete(value);
  return out;
};

const formatLogArg = (value: any): string => {
  if (typeof value === "string") return value;
  try {
    const json = JSON.stringify(sanitizeForJson(value));
    return json === undefined ? String(value) : json;
  } catch {
    try {
      return String(value);
    } catch {
      return "[Unprintable]";
    }
  }
};

const CONSOLE_METHODS = ["log", "info", "warn", "error", "debug"] as const;

// Tee console output into `logs` while user code runs. Patching is best-effort:
// if the sandbox console object resists assignment the capture silently ends
// up empty rather than failing the execution.
const captureConsole = (logs: string[]) => {
  const originals: Array<[string, any]> = [];
  for (const method of CONSOLE_METHODS) {
    try {
      const original = (console as any)[method];
      if (typeof original !== "function") continue;
      originals.push([method, original]);
      (console as any)[method] = (...args: any[]) => {
        if (logs.length < MAX_LOG_LINES) {
          try {
            logs.push(`[${method}] ` + args.map(formatLogArg).join(" "));
          } catch {
            // Formatting must never break the code being observed.
          }
        } else if (logs.length === MAX_LOG_LINES) {
          logs.push("[…] further console output truncated");
        }
        original.apply(console, args);
      };
    } catch {
      // Frozen console — capture is best-effort.
    }
  }
  return () => {
    for (const [method, original] of originals) {
      try {
        (console as any)[method] = original;
      } catch {
        // Best-effort restore.
      }
    }
  };
};

// Executions run one at a time. The console capture patches process-wide
// globals, so two interleaved runs would restore each other's patches out from
// under one another; user code mutating the same document benefits from the
// serialization too. The plugin main thread is single-threaded, so a simple
// promise chain is all the mutex needed.
let execChain: Promise<void> = Promise.resolve();

export const handleWriteExecuteRequest = async (request: any) => {
  if (request.type !== "execute_figma_code") return null;

  const ticket = execChain;
  let release: () => void = () => {};
  execChain = new Promise<void>((resolve) => {
    release = resolve;
  });
  await ticket;
  try {
    return await runExecute(request);
  } finally {
    release();
  }
};

const runExecute = async (request: any) => {
  const p = request.params || {};
  const code = p.code;
  if (typeof code !== "string" || code.trim().length === 0) {
    throw new Error("code is required");
  }

  const logs: string[] = [];
  const restoreConsole = captureConsole(logs);
  let result: any = null;
  let error: any = null;
  try {
    // In Figma's sandbox `eval` is a bound function, which makes every call —
    // even a syntactically direct one — an indirect eval running in global
    // scope. That is exactly what this needs: `figma` and `console` are globals
    // there, and wrapping the whole payload in one string keeps every
    // declaration inside the async function body regardless of eval semantics.
    // No leading newline before the user code so error line numbers match the
    // source the caller sent; the trailing newline keeps a trailing line
    // comment from swallowing the closing brace. There is deliberately no
    // AsyncFunction-constructor fallback: the es2015 build target rewrites
    // async functions into generator state machines, so the constructor
    // reachable from here would compile non-async code anyway. eval is what
    // the sandbox provides; if it is ever absent the throw is caught below
    // and reported like any other execution error.
    const fn = eval(`(async () => {${code}\n})`);
    result = await fn();
  } catch (e) {
    error = {
      message: e instanceof Error ? e.message : String(e),
      stack: e instanceof Error ? e.stack ?? null : null,
    };
  } finally {
    restoreConsole();
    // Close the undo step even when the run threw halfway through, so partial
    // writes stay a single Ctrl+Z instead of merging into the user's own edits.
    try {
      figma.commitUndo();
    } catch {
      // No edit in progress.
    }
  }

  // The sanitizer is already defensive field-by-field, but a hostile object
  // at the root (e.g. one whose Object.keys throws) must not sink the whole
  // response either — logs and the error report still matter.
  let safeResult: any = null;
  if (!error) {
    try {
      safeResult = sanitizeForJson(result);
    } catch {
      safeResult = "[Unserializable result]";
    }
  }

  return {
    type: request.type,
    requestId: request.requestId,
    data: {
      result: safeResult,
      error,
      logs,
    },
  };
};
