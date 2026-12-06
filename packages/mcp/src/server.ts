import { createHash, timingSafeEqual } from "node:crypto"
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
} from "node:fs"
import { basename, resolve, sep } from "node:path"
import { Worker } from "node:worker_threads"
import { Cause, Data, Effect, Exit } from "effect"
import {
  PersonOnlyViolationError,
  decodeAppManifest,
  parseStaxUri,
  type InvocationTrigger,
} from "@stax/core"
import { verifyManifest, verifyResourceBytes } from "@stax/integrity"
import {
  decodeCalldataAuto,
  encodeCalldataAuto,
  extractWhatsAbi,
  makeNodeReadRouter,
  type NodeReadRequest,
  type NodeReadRouter,
} from "@stax/node"
import type { McpAuthServiceShape, McpTrustTier } from "./auth.ts"
import {
  createAgentChatChannel,
  sanitizeSafeAgentAction,
  type AgentChatChannel,
  type AgentClientKind,
} from "./chat-channel.ts"

export const MAX_SCRIPT_BYTES = 32_768
export const MAX_CALLS_PER_RUN = 32
export const DEFAULT_RUN_TIMEOUT_MS = 2_000
export const MAX_JSON_DEPTH = 16
export const MAX_JSON_BYTES = 262_144
export const MAX_JSON_ARRAY_LENGTH = 10_000
export const MAX_JSON_NODES = 100_000
export const MAX_IPC_PAYLOAD_BYTES = 256 * 1024
export const MAX_HTTP_BODY_BYTES = 256 * 1024
export const MAX_WIKI_FILE_BYTES = 512 * 1024

const WARM_WORKER_POOL_SIZE = 4
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"])

const TIER_RANK: Record<McpTrustTier, number> = {
  "untrusted:contributor": 0,
  "trusted:agent": 1,
  "trusted:owner": 2,
}

export class UnsafeJsonBoundaryError extends Data.TaggedError("UnsafeJsonBoundaryError")<{
  readonly label: string
  readonly path: string
  readonly reason: string
}> {}

export interface SafeJsonOptions {
  readonly maxDepth?: number
  readonly maxBytes?: number
  readonly maxArrayLength?: number
  readonly label?: string
}

const enc = new TextEncoder()

/**
 * Enforces strict primitive-JSON-only boundary invariants on untrusted inputs and outputs:
 * - Rejects functions, symbols, bigints, undefined, NaN, Infinity, -Infinity
 * - Rejects prototype-pollution keys (`__proto__`, `constructor`, `prototype`) even post-parse
 * - Caps array length (`MAX_JSON_ARRAY_LENGTH = 10_000`) BEFORE iterating
 * - Rejects sparse arrays, non-index array keys, and array expandos
 * - Rejects accessor descriptors (getters/setters) and non-plain objects (Date/RegExp/Map/Set/Error/class instances)
 * - Rejects cycles, DAG node explosions, and nesting depth > maxDepth (default 16)
 * - Rejects serialized payload sizes > maxBytes (default 256 KiB)
 */
export function assertSafeJsonValue(value: unknown, options?: SafeJsonOptions): void {
  const maxDepth = options?.maxDepth ?? MAX_JSON_DEPTH
  const maxBytes = options?.maxBytes ?? MAX_JSON_BYTES
  const maxArrayLength = options?.maxArrayLength ?? MAX_JSON_ARRAY_LENGTH
  const label = options?.label ?? "json"
  const active = new Set<object>()
  let visitedNodes = 0

  function walk(node: unknown, depth: number, path: string): void {
    visitedNodes += 1
    if (visitedNodes > MAX_JSON_NODES) {
      throw new UnsafeJsonBoundaryError({
        label,
        path,
        reason: `JSON node count exceeds maximum of ${MAX_JSON_NODES}`,
      })
    }
    if (depth > maxDepth) {
      throw new UnsafeJsonBoundaryError({
        label,
        path,
        reason: `JSON nesting depth exceeds maximum of ${maxDepth}`,
      })
    }

    if (node === null) return

    const kind = typeof node
    if (kind === "boolean" || kind === "string") return
    if (kind === "number") {
      if (!Number.isFinite(node)) {
        throw new UnsafeJsonBoundaryError({
          label,
          path,
          reason: `Non-finite number (${String(node)}) is forbidden across JSON boundary`,
        })
      }
      return
    }
    if (kind !== "object") {
      throw new UnsafeJsonBoundaryError({
        label,
        path,
        reason: `Non-JSON primitive type "${kind}" is forbidden across JSON boundary`,
      })
    }

    const obj = node as object
    if (active.has(obj)) {
      throw new UnsafeJsonBoundaryError({
        label,
        path,
        reason: "Circular reference detected across JSON boundary",
      })
    }

    if (Object.getOwnPropertySymbols(obj).length > 0) {
      throw new UnsafeJsonBoundaryError({
        label,
        path,
        reason: "Symbol keys are forbidden across JSON boundary",
      })
    }

    active.add(obj)
    try {
      if (Array.isArray(obj)) {
        // Cap length BEFORE any iteration or key enumeration so `new Array(2**32 - 1)` fails in O(1)
        if (obj.length > maxArrayLength) {
          throw new UnsafeJsonBoundaryError({
            label,
            path,
            reason: `Array length ${obj.length} exceeds maximum of ${maxArrayLength}`,
          })
        }

        // Reject forbidden keys and any array expando (enumerable or non-enumerable non-index keys)
        const ownNames = Object.getOwnPropertyNames(obj)
        for (const key of ownNames) {
          if (key === "length") continue
          if (FORBIDDEN_KEYS.has(key)) {
            throw new UnsafeJsonBoundaryError({
              label,
              path: `${path}.${key}`,
              reason: `Forbidden prototype pollution key "${key}"`,
            })
          }
          const idx = Number(key)
          if (!Number.isInteger(idx) || idx < 0 || idx >= obj.length || String(idx) !== key) {
            throw new UnsafeJsonBoundaryError({
              label,
              path: `${path}.${key}`,
              reason: `Array expando property "${key}" is forbidden across JSON boundary`,
            })
          }
        }

        if (Object.keys(obj).length !== obj.length) {
          throw new UnsafeJsonBoundaryError({
            label,
            path,
            reason: "Sparse array or non-standard array keys are forbidden across JSON boundary",
          })
        }

        for (let i = 0; i < obj.length; i++) {
          const desc = Object.getOwnPropertyDescriptor(obj, i)
          if (!desc) {
            throw new UnsafeJsonBoundaryError({
              label,
              path: `${path}[${i}]`,
              reason: "Sparse array hole is forbidden across JSON boundary",
            })
          }
          if (desc.get !== undefined || desc.set !== undefined) {
            throw new UnsafeJsonBoundaryError({
              label,
              path: `${path}[${i}]`,
              reason: "Accessor property is forbidden across JSON boundary",
            })
          }
          walk(desc.value, depth + 1, `${path}[${i}]`)
        }
        return
      }

      // Cross-realm safe plain-object check: rejects Map/Set/Date/RegExp/Error/TypedArray/class instances
      const tag = Object.prototype.toString.call(obj)
      if (tag !== "[object Object]") {
        throw new UnsafeJsonBoundaryError({
          label,
          path,
          reason: `Non-plain object ${tag} is forbidden across JSON boundary`,
        })
      }
      const proto = Object.getPrototypeOf(obj)
      if (proto !== null && proto !== Object.prototype && Object.getPrototypeOf(proto) !== null) {
        throw new UnsafeJsonBoundaryError({
          label,
          path,
          reason: "Non-plain object prototype is forbidden across JSON boundary",
        })
      }

      const keys = Object.getOwnPropertyNames(obj)
      for (const key of keys) {
        if (FORBIDDEN_KEYS.has(key)) {
          throw new UnsafeJsonBoundaryError({
            label,
            path: `${path}.${key}`,
            reason: `Forbidden prototype pollution key "${key}"`,
          })
        }
        const desc = Object.getOwnPropertyDescriptor(obj, key)
        if (!desc) continue
        if (desc.get !== undefined || desc.set !== undefined) {
          throw new UnsafeJsonBoundaryError({
            label,
            path: `${path}.${key}`,
            reason: `Accessor property "${key}" is forbidden across JSON boundary`,
          })
        }
        walk(desc.value, depth + 1, `${path}.${key}`)
      }
    } finally {
      active.delete(obj)
    }
  }

  walk(value, 0, "$")

  let serialized: string
  try {
    serialized = JSON.stringify(value)
  } catch (err) {
    throw new UnsafeJsonBoundaryError({
      label,
      path: "$",
      reason: `JSON serialization failed: ${err instanceof Error ? err.message : String(err)}`,
    })
  }
  const byteLength = enc.encode(serialized).byteLength
  if (byteLength > maxBytes) {
    throw new UnsafeJsonBoundaryError({
      label,
      path: "$",
      reason: `JSON payload size ${byteLength} bytes exceeds limit of ${maxBytes} bytes`,
    })
  }
}

function cloneSafeJsonValue(value: unknown, options?: SafeJsonOptions): unknown {
  assertSafeJsonValue(value, options)
  return JSON.parse(JSON.stringify(value))
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function timingSafeTokenEquals(expected: string, provided: string | null): boolean {
  if (provided === null) return false
  const expectedDigest = createHash("sha256").update(expected, "utf8").digest()
  const providedDigest = createHash("sha256").update(provided, "utf8").digest()
  return timingSafeEqual(expectedDigest, providedDigest)
}

class HttpPayloadTooLargeError extends Error {
  readonly byteLength: number
  readonly maxBytes: number
  constructor(byteLength: number, maxBytes: number) {
    super(`HTTP request body exceeds maximum of ${maxBytes} bytes`)
    this.byteLength = byteLength
    this.maxBytes = maxBytes
  }
}

async function readBoundedBodyText(request: Request, maxBytes: number): Promise<string> {
  const contentLengthHeader = request.headers.get("content-length")
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader.trim())
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await request.body?.cancel()
      } catch {
        // Ignore cancellation errors on already-closed bodies
      }
      throw new HttpPayloadTooLargeError(declared, maxBytes)
    }
  }

  if (request.body === null) {
    return ""
  }

  const reader = request.body.getReader()
  const chunks: Array<Uint8Array> = []
  let totalBytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        try {
          await reader.cancel("Payload Too Large")
        } catch {
          // Ignore cancellation errors
        }
        throw new HttpPayloadTooLargeError(totalBytes, maxBytes)
      }
      chunks.push(value)
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // Ignore release errors if stream already closed
    }
  }

  const combined = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(combined)
}

/**
 * Isolated disposable Worker bootstrap executed inside `new Worker(src, { eval: true, env: {} })`.
 *
 * Defense-in-depth layers:
 * 1. Separate OS thread + separate JS heap/realm (zero shared host objects; host Object.prototype
 *    and host Function/process are completely unreachable).
 * 2. Pre-creates an inner `node:vm` context with `codeGeneration: { strings: false, wasm: false }`
 *    so `Function(...)`, `eval(...)`, `done.constructor(...)`, and dynamic `import(...)` all fail.
 * 3. Strips dangerous globals (`process`, `require`, `fetch`, `WebSocket`, `XMLHttpRequest`,
 *    `importScripts`, `Worker`, `SharedArrayBuffer`, `Buffer`, timers, etc.) from outer worker
 *    `globalThis` and neuters configurable/writable properties on `Bun`.
 * 4. Captures all inner-realm intrinsics BEFORE guest code executes, freezes inner `ctx` and `done`,
 *    deletes the temporary bootstrap bridge, and strictly validates + serializes every `ctx.call`
 *    and `done` payload to a bounded UTF-8 JSON string inside the worker before `postMessage`.
 * 5. Never passes an outer-realm Promise or callback to guest code; settles strictly inside the
 *    inner realm using pre-captured `Promise.prototype.then`.
 * 6. Never lets an outer-realm exception reach guest code: every call from the inner realm into
 *    an outer bridge function is wrapped in an inner-realm `try/catch` that rethrows a fresh
 *    inner-realm `Error`. A guest that recurses to the stack limit and then calls `ctx.call` or
 *    `done` therefore cannot obtain an outer `RangeError`.
 * 7. Removes every string-to-code constructor (`Function`, `AsyncFunction`, `GeneratorFunction`,
 *    `AsyncGeneratorFunction`) from the outer realm after bootstrap, so no outer object's
 *    constructor chain can compile source.
 */
const WORKER_BOOTSTRAP_SOURCE = String.raw`
"use strict";
const { parentPort } = require("node:worker_threads");
const vm = require("node:vm");

// Create inner isolated realm BEFORE stripping outer worker globals
const sandbox = vm.createContext(Object.create(null), {
  codeGeneration: { strings: false, wasm: false },
});

// Strip dangerous globals from the worker's outer realm
const KEEP_OUTER = new Set([
  "Object", "Array", "String", "Number", "Boolean", "Math", "JSON", "Promise",
  "Map", "Set", "WeakMap", "WeakSet", "WeakRef", "Error", "TypeError",
  "RangeError", "SyntaxError", "ReferenceError", "URIError", "EvalError",
  "AggregateError", "Symbol", "BigInt", "Proxy", "Reflect", "RegExp", "Date",
  "ArrayBuffer", "DataView", "Uint8Array", "Int8Array", "Uint16Array",
  "Int16Array", "Uint32Array", "Int32Array", "Float32Array", "Float64Array",
  "Uint8ClampedArray", "Function", "isNaN", "isFinite", "parseInt", "parseFloat",
  "encodeURI", "decodeURI", "encodeURIComponent", "decodeURIComponent",
  "Infinity", "NaN", "undefined", "globalThis",
]);

for (const name of Object.getOwnPropertyNames(globalThis)) {
  if (KEEP_OUTER.has(name)) continue;
  const desc = Object.getOwnPropertyDescriptor(globalThis, name);
  if (!desc) continue;
  if (desc.configurable) {
    try { delete globalThis[name]; } catch {}
  } else if (desc.writable) {
    try { globalThis[name] = undefined; } catch {}
  }
}

if (typeof Bun !== "undefined" && Bun !== null) {
  for (const key of Object.getOwnPropertyNames(Bun)) {
    try {
      const desc = Object.getOwnPropertyDescriptor(Bun, key);
      if (desc && desc.configurable) {
        delete Bun[key];
      } else if (desc && desc.writable) {
        Bun[key] = undefined;
      }
    } catch {}
  }
}

const _post = parentPort.postMessage.bind(parentPort);
const _JSON_parse = JSON.parse;
const _JSON_stringify = JSON.stringify;
const _Map = Map;
const _String = String;
const _Object_setPrototypeOf = Object.setPrototypeOf;

const pending = new _Map();
let nextCallId = 0;

function safeOuterErrorText(err) {
  try {
    if (err !== null && typeof err === "object" && "message" in err && err.message !== undefined) {
      const msg = _String(err.message);
      return msg.length > 4096 ? msg.slice(0, 4096) + "..." : msg;
    }
    const msg = _String(err);
    return msg.length > 4096 ? msg.slice(0, 4096) + "..." : msg;
  } catch {
    return "Execution error";
  }
}

function bridgeCall(flowName, argsJson, onResolve, onReject) {
  const id = ++nextCallId;
  pending.set(id, { onResolve, onReject });
  _post('{"t":"call","id":' + id + ',"flow":' + _JSON_stringify(_String(flowName)) + ',"args":' + argsJson + '}');
}
_Object_setPrototypeOf(bridgeCall, null);

function bridgeDone(valueJson) {
  _post('{"t":"done","v":' + valueJson + '}');
}
_Object_setPrototypeOf(bridgeDone, null);

function bridgeFinish(ok, errMsg) {
  if (ok) {
    _post('{"t":"end","ok":true}');
  } else {
    const safe = _String(errMsg ?? "Execution error");
    const bounded = safe.length > 4096 ? safe.slice(0, 4096) + "..." : safe;
    _post('{"t":"end","ok":false,"error":' + _JSON_stringify(bounded) + '}');
  }
}
_Object_setPrototypeOf(bridgeFinish, null);

const INNER_SETUP_SOURCE = [
  "(function () {",
  "  'use strict';",
  "  const b = globalThis.__staxBootstrap;",
  "  delete globalThis.__staxBootstrap;",
  "  for (const dangerous of [",
  "    'process', 'Bun', 'require', 'fetch', 'WebSocket', 'XMLHttpRequest',",
  "    'importScripts', 'Worker', 'SharedArrayBuffer', 'Atomics', 'WebAssembly',",
  "  ]) {",
  "    try { delete globalThis[dangerous]; } catch {}",
  "    if (dangerous in globalThis) {",
  "      try { globalThis[dangerous] = undefined; } catch {}",
  "    }",
  "  }",
  "  const _Object = Object;",
  "  const _Object_freeze = Object.freeze;",
  "  const _Object_defineProperty = Object.defineProperty;",
  "  const _Object_getOwnPropertyNames = Object.getOwnPropertyNames;",
  "  const _Object_getOwnPropertySymbols = Object.getOwnPropertySymbols;",
  "  const _Object_getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;",
  "  const _Object_getPrototypeOf = Object.getPrototypeOf;",
  "  const _Object_keys = Object.keys;",
  "  const _Object_prototype = Object.prototype;",
  "  const _Array_isArray = Array.isArray;",
  "  const _Number = Number;",
  "  const _Number_isFinite = Number.isFinite;",
  "  const _Number_isInteger = Number.isInteger;",
  "  const _String = String;",
  "  const _JSON_parse = JSON.parse;",
  "  const _JSON_stringify = JSON.stringify;",
  "  const _Promise = Promise;",
  "  const _Error = Error;",
  "  const _Set = Set;",
  "  const _call = Function.prototype.call;",
  "  const _toString = Object.prototype.toString;",
  "  const _charCodeAt = String.prototype.charCodeAt;",
  "  const _slice = String.prototype.slice;",
  "  const _promiseThen = Promise.prototype.then;",
  "  const _setHas = Set.prototype.has;",
  "  const _setAdd = Set.prototype.add;",
  "  const _setDelete = Set.prototype.delete;",
  "",
  "  let cfgMaxDepth = 16;",
  "  let cfgMaxBytes = 262144;",
  "  let cfgMaxArrayLength = 10000;",
  "  let cfgMaxIpcBytes = 262144;",
  "  const MAX_NODES = 100000;",
  "",
  "  function isForbiddenKey(k) {",
  "    return k === '__proto__' || k === 'constructor' || k === 'prototype';",
  "  }",
  "",
  "  function utf8Len(str) {",
  "    let bytes = 0;",
  "    for (let i = 0; i < str.length; i++) {",
  "      const code = _call.call(_charCodeAt, str, i);",
  "      if (code <= 0x7f) {",
  "        bytes += 1;",
  "      } else if (code <= 0x7ff) {",
  "        bytes += 2;",
  "      } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {",
  "        const next = _call.call(_charCodeAt, str, i + 1);",
  "        if (next >= 0xdc00 && next <= 0xdfff) {",
  "          bytes += 4;",
  "          i += 1;",
  "        } else {",
  "          bytes += 3;",
  "        }",
  "      } else {",
  "        bytes += 3;",
  "      }",
  "    }",
  "    return bytes;",
  "  }",
  "",
  "  function boundaryError(label, path, reason) {",
  "    return new _Error('UnsafeJsonBoundaryError(' + label + ' at ' + path + '): ' + reason);",
  "  }",
  "",
  "  function validateAndSerialize(value, label) {",
  "    const active = new _Set();",
  "    let visited = 0;",
  "    let totalBytes = 0;",
  "",
  "    function addBytes(n, path) {",
  "      totalBytes += n;",
  "      if (totalBytes > cfgMaxBytes) {",
  "        throw boundaryError(label, '$', 'JSON payload size ' + totalBytes + ' bytes exceeds limit of ' + cfgMaxBytes + ' bytes');",
  "      }",
  "    }",
  "",
  "    function serialize(node, depth, path) {",
  "      visited += 1;",
  "      if (visited > MAX_NODES) {",
  "        throw boundaryError(label, path, 'JSON node count exceeds maximum of ' + MAX_NODES);",
  "      }",
  "      if (depth > cfgMaxDepth) {",
  "        throw boundaryError(label, path, 'JSON nesting depth exceeds maximum of ' + cfgMaxDepth);",
  "      }",
  "      if (node === null) {",
  "        addBytes(4, path);",
  "        return 'null';",
  "      }",
  "      const kind = typeof node;",
  "      if (kind === 'boolean') {",
  "        const s = node ? 'true' : 'false';",
  "        addBytes(s.length, path);",
  "        return s;",
  "      }",
  "      if (kind === 'number') {",
  "        if (!_Number_isFinite(node)) {",
  "          throw boundaryError(label, path, 'Non-finite number (' + _String(node) + ') is forbidden across JSON boundary');",
  "        }",
  "        const s = node === 0 ? '0' : _String(node);",
  "        addBytes(s.length, path);",
  "        return s;",
  "      }",
  "      if (kind === 'string') {",
  "        const s = _JSON_stringify(node);",
  "        addBytes(utf8Len(s), path);",
  "        return s;",
  "      }",
  "      if (kind !== 'object') {",
  "        throw boundaryError(label, path, 'Non-JSON primitive type \"' + kind + '\" is forbidden across JSON boundary');",
  "      }",
  "      if (_call.call(_setHas, active, node)) {",
  "        throw boundaryError(label, path, 'Circular reference detected across JSON boundary');",
  "      }",
  "      if (_Object_getOwnPropertySymbols(node).length > 0) {",
  "        throw boundaryError(label, path, 'Symbol keys are forbidden across JSON boundary');",
  "      }",
  "      _call.call(_setAdd, active, node);",
  "      try {",
  "        if (_Array_isArray(node)) {",
  "          if (node.length > cfgMaxArrayLength) {",
  "            throw boundaryError(label, path, 'Array length ' + node.length + ' exceeds maximum of ' + cfgMaxArrayLength);",
  "          }",
  "          const ownNames = _Object_getOwnPropertyNames(node);",
  "          for (let i = 0; i < ownNames.length; i++) {",
  "            const key = ownNames[i];",
  "            if (key === 'length') continue;",
  "            if (isForbiddenKey(key)) {",
  "              throw boundaryError(label, path + '.' + key, 'Forbidden prototype pollution key \"' + key + '\"');",
  "            }",
  "            const idx = _Number(key);",
  "            if (!_Number_isInteger(idx) || idx < 0 || idx >= node.length || _String(idx) !== key) {",
  "              throw boundaryError(label, path + '.' + key, 'Array expando property \"' + key + '\" is forbidden across JSON boundary');",
  "            }",
  "          }",
  "          if (_Object_keys(node).length !== node.length) {",
  "            throw boundaryError(label, path, 'Sparse array or non-standard array keys are forbidden across JSON boundary');",
  "          }",
  "          addBytes(2, path);",
  "          let out = '[';",
  "          for (let i = 0; i < node.length; i++) {",
  "            if (i > 0) {",
  "              addBytes(1, path);",
  "              out += ',';",
  "            }",
  "            const desc = _Object_getOwnPropertyDescriptor(node, i);",
  "            if (!desc) {",
  "              throw boundaryError(label, path + '[' + i + ']', 'Sparse array hole is forbidden across JSON boundary');",
  "            }",
  "            if (desc.get !== undefined || desc.set !== undefined) {",
  "              throw boundaryError(label, path + '[' + i + ']', 'Accessor property is forbidden across JSON boundary');",
  "            }",
  "            out += serialize(desc.value, depth + 1, path + '[' + i + ']');",
  "          }",
  "          out += ']';",
  "          return out;",
  "        }",
  "        const tag = _call.call(_toString, node);",
  "        if (tag !== '[object Object]') {",
  "          throw boundaryError(label, path, 'Non-plain object ' + tag + ' is forbidden across JSON boundary');",
  "        }",
  "        const proto = _Object_getPrototypeOf(node);",
  "        if (proto !== null && proto !== _Object_prototype && _Object_getPrototypeOf(proto) !== null) {",
  "          throw boundaryError(label, path, 'Non-plain object prototype is forbidden across JSON boundary');",
  "        }",
  "        const keys = _Object_getOwnPropertyNames(node);",
  "        addBytes(2, path);",
  "        let out = '{';",
  "        let first = true;",
  "        for (let i = 0; i < keys.length; i++) {",
  "          const key = keys[i];",
  "          if (isForbiddenKey(key)) {",
  "            throw boundaryError(label, path + '.' + key, 'Forbidden prototype pollution key \"' + key + '\"');",
  "          }",
  "          const desc = _Object_getOwnPropertyDescriptor(node, key);",
  "          if (!desc) continue;",
  "          if (desc.get !== undefined || desc.set !== undefined) {",
  "            throw boundaryError(label, path + '.' + key, 'Accessor property \"' + key + '\" is forbidden across JSON boundary');",
  "          }",
  "          const keyJson = _JSON_stringify(key);",
  "          if (!first) {",
  "            addBytes(1, path);",
  "            out += ',';",
  "          }",
  "          first = false;",
  "          addBytes(utf8Len(keyJson) + 1, path + '.' + key);",
  "          out += keyJson + ':' + serialize(desc.value, depth + 1, path + '.' + key);",
  "        }",
  "        out += '}';",
  "        return out;",
  "      } finally {",
  "        _call.call(_setDelete, active, node);",
  "      }",
  "    }",
  "",
  "    return serialize(value, 0, '$');",
  "  }",
  "",
  "  function extractErrorText(err) {",
  "    try {",
  "      if (err !== null && typeof err === 'object') {",
  "        const desc = _Object_getOwnPropertyDescriptor(err, 'message');",
  "        if (desc && desc.get === undefined && desc.value !== undefined) {",
  "          const s = _String(desc.value);",
  "          return s.length > 4096 ? _call.call(_slice, s, 0, 4096) + '...' : s;",
  "        }",
  "        const m = err.message;",
  "        if (m !== undefined) {",
  "          const s = _String(m);",
  "          return s.length > 4096 ? _call.call(_slice, s, 0, 4096) + '...' : s;",
  "        }",
  "      }",
  "      const s = _String(err);",
  "      return s.length > 4096 ? _call.call(_slice, s, 0, 4096) + '...' : s;",
  "    } catch {",
  "      return 'Execution error';",
  "    }",
  "  }",
  "",
  "  const ctx = _Object_freeze({",
  "    call: _Object_freeze(function call(flowName, payload) {",
  "      return new _Promise(function (resolve, reject) {",
  "        if (typeof flowName !== 'string' || flowName.length === 0) {",
  "          reject(new _Error('Flow name must be a non-empty string'));",
  "          return;",
  "        }",
  "        let argsJson;",
  "        try {",
  "          argsJson = validateAndSerialize(payload === undefined ? {} : payload, 'cell.call.args');",
  "        } catch (err) {",
  "          reject(err);",
  "          return;",
  "        }",
  "        const estEnvelope = 48 + utf8Len(flowName) + utf8Len(argsJson);",
  "        if (estEnvelope > cfgMaxIpcBytes) {",
  "          reject(boundaryError('cell.call.args', '$', 'IPC payload exceeds limit of ' + cfgMaxIpcBytes + ' bytes'));",
  "          return;",
  "        }",
  "        // The bridge function belongs to the OUTER worker realm. Anything it throws, such as a",
  "        // stack-overflow RangeError raised while guest code recurses, is an outer-realm object",
  "        // whose constructor chain reaches the outer Function constructor. Never let one reach",
  "        // guest code: catch it here and reject with a fresh inner-realm Error instead.",
  "        try {",
  "          b.call(",
  "            flowName,",
  "            argsJson,",
  "            function (vJson) {",
  "              try {",
  "                resolve(_JSON_parse(vJson));",
  "              } catch {",
  "                reject(new _Error('Failed to parse host flow response'));",
  "              }",
  "            },",
  "            function (errMsg) {",
  "              reject(new _Error(_String(errMsg)));",
  "            }",
  "          );",
  "        } catch {",
  "          reject(new _Error('Code-Mode host bridge call failed'));",
  "        }",
  "      });",
  "    }),",
  "  });",
  "",
  "  const done = _Object_freeze(function done(value) {",
  "    const valueJson = validateAndSerialize(value, 'cell.result');",
  "    const estEnvelope = 16 + utf8Len(valueJson);",
  "    if (estEnvelope > cfgMaxIpcBytes) {",
  "      throw boundaryError('cell.result', '$', 'IPC payload exceeds limit of ' + cfgMaxIpcBytes + ' bytes');",
  "    }",
  "    // Same rule as ctx.call: an outer-realm exception must not cross into guest code.",
  "    try {",
  "      b.done(valueJson);",
  "    } catch {",
  "      throw new _Error('Code-Mode host bridge result delivery failed');",
  "    }",
  "    return _Object_freeze({ __staxDone: true });",
  "  });",
  "",
  "  _Object_defineProperty(globalThis, 'ctx', {",
  "    value: ctx,",
  "    writable: false,",
  "    enumerable: true,",
  "    configurable: false,",
  "  });",
  "  _Object_defineProperty(globalThis, 'done', {",
  "    value: done,",
  "    writable: false,",
  "    enumerable: true,",
  "    configurable: false,",
  "  });",
  "",
  "  return {",
  "    configure: function (maxDepth, maxBytes, maxArrayLength, maxIpcBytes) {",
  "      cfgMaxDepth = maxDepth;",
  "      cfgMaxBytes = maxBytes;",
  "      cfgMaxArrayLength = maxArrayLength;",
  "      cfgMaxIpcBytes = maxIpcBytes;",
  "    },",
  "    launch: function (userFn) {",
  "      if (typeof userFn !== 'function') {",
  "        b.finish(false, 'Invalid Code-Mode script');",
  "        return;",
  "      }",
  "      let p;",
  "      try {",
  "        p = userFn(ctx, done);",
  "      } catch (err) {",
  "        b.finish(false, extractErrorText(err));",
  "        return;",
  "      }",
  "      try {",
  "        _call.call(",
  "          _promiseThen,",
  "          p,",
  "          function () { b.finish(true, ''); },",
  "          function (err) { b.finish(false, extractErrorText(err)); }",
  "        );",
  "      } catch (err) {",
  "        b.finish(false, extractErrorText(err));",
  "      }",
  "    },",
  "  };",
  "})()",
].join("\n");

sandbox.__staxBootstrap = { call: bridgeCall, done: bridgeDone, finish: bridgeFinish };
const innerRuntime = vm.runInContext(INNER_SETUP_SOURCE, sandbox);

// Defense in depth for the OUTER realm. The inner realm forbids code generation from strings,
// but this outer realm cannot. If an outer-realm object ever reached guest code, its
// constructor chain (err.constructor.constructor) would be the outer Function constructor,
// which compiles arbitrary source with access to the remaining Bun globals. Remove every
// string-to-code constructor from the outer realm now that bootstrap no longer needs one.
{
  const _defineProperty = Object.defineProperty;
  const _getPrototypeOf = Object.getPrototypeOf;
  const codeConstructorOwners = [
    Function.prototype,
    _getPrototypeOf(async function () {}),
    _getPrototypeOf(function* () {}),
    _getPrototypeOf(async function* () {}),
  ];
  for (const owner of codeConstructorOwners) {
    _defineProperty(owner, "constructor", {
      value: undefined,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  }
  delete globalThis.Function;
  if (typeof globalThis.Function !== "undefined") {
    _defineProperty(globalThis, "Function", { value: undefined, writable: false, configurable: false });
  }
}

parentPort.on("message", (raw) => {
  let msg;
  try {
    msg = _JSON_parse(raw);
  } catch {
    return;
  }
  if (msg.t === "res") {
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.ok) {
      entry.onResolve(msg.vJson);
    } else {
      entry.onReject(_String(msg.error ?? "Unknown flow error"));
    }
    return;
  }
  if (msg.t === "run") {
    try {
      innerRuntime.configure(
        msg.maxDepth,
        msg.maxBytes,
        msg.maxArrayLength,
        msg.maxIpcBytes,
      );
      const userFn = vm.runInContext(
        "(async function(ctx, done){\n" + msg.code + "\n})",
        sandbox,
        { filename: "stax-mcp-run.js" },
      );
      innerRuntime.launch(userFn);
    } catch (err) {
      bridgeFinish(false, safeOuterErrorText(err));
    }
  }
});

_post('{"t":"ready"}');
`

interface StandbyWorker {
  readonly worker: Worker
  readonly ready: Promise<Worker>
}

function spawnDisposableWorker(): StandbyWorker {
  const worker = new Worker(WORKER_BOOTSTRAP_SOURCE, {
    eval: true,
    env: {},
  })
  // Unref idle standby workers so they never prevent clean process exit.
  worker.unref()

  const ready = new Promise<Worker>((resolveReady, rejectReady) => {
    const onMessage = (raw: unknown) => {
      if (typeof raw !== "string") {
        cleanup()
        rejectReady(new Error("Unexpected non-string ready message from worker"))
        return
      }
      try {
        const parsed = JSON.parse(raw) as { t?: unknown }
        if (parsed.t === "ready") {
          cleanup()
          resolveReady(worker)
        }
      } catch (err) {
        cleanup()
        rejectReady(err instanceof Error ? err : new Error(String(err)))
      }
    }
    const onError = (err: unknown) => {
      cleanup()
      rejectReady(err instanceof Error ? err : new Error(String(err)))
    }
    const onExit = (code: number) => {
      cleanup()
      rejectReady(new Error(`Sandbox worker exited before ready (code ${code})`))
    }
    const cleanup = () => {
      worker.off("message", onMessage)
      worker.off("error", onError)
      worker.off("exit", onExit)
    }
    worker.on("message", onMessage)
    worker.on("error", onError)
    worker.on("exit", onExit)
  })
  // Suppress unhandled rejection if standby worker fails while sitting idle in the pool
  ready.catch(() => {})

  return { worker, ready }
}

export interface McpFlowDescriptor {
  readonly name: string
  readonly description: string
  readonly personOnly: boolean
}

export const BUILTIN_FLOWS: ReadonlyArray<McpFlowDescriptor> = [
  { name: "wiki/index", description: "List Markdown pages in wiki/ (read-only)", personOnly: false },
  { name: "wiki/read", description: "Read a Markdown page from wiki/ by basename (read-only)", personOnly: false },
  { name: "history/log", description: "Read .smithers/mythical/history.json epics", personOnly: false },
  { name: "greenfield/plan", description: "Compute a typed Stax greenfield app plan", personOnly: false },
  { name: "integrity/verify", description: "Hard-fail verify a stax.json manifest and optional resource payload", personOnly: false },
  { name: "node/read", description: "Route and execute a read against the unified local-first StaxNode", personOnly: false },
  { name: "abi/decode", description: "Auto-decode Ethereum calldata using known ABI, signature, or WhatsABI", personOnly: false },
  { name: "abi/encode", description: "ABI-encode function calldata from a human-readable Solidity signature", personOnly: false },
  { name: "whatsabi/inspect", description: "Extract selectors and events from EVM bytecode via Voltaire WhatsABI", personOnly: false },
  { name: "chat/connect", description: "Register this agent on the 2-way Stax host chat channel", personOnly: false },
  { name: "chat/read", description: "Read or long-poll incoming messages from the Stax user UI", personOnly: false },
  { name: "chat/send", description: "Send a 2-way reply or safe UI action back to the Stax user UI", personOnly: false },
  { name: "chat/disconnect", description: "Disconnect this agent from the 2-way Stax chat channel", personOnly: false },
  { name: "app/inspect", description: "Parse a stax:// URI and summarize declared manifest capabilities", personOnly: false },
  { name: "wallet/approve", description: "Approve and sign a transaction (personOnly)", personOnly: true },
  { name: "app/publish", description: "Publish an immutable app release on Base AppEntrypoint (personOnly)", personOnly: true },
  { name: "view/maximize", description: "Maximize an embedded view frame to full screen (personOnly)", personOnly: true },
  { name: "view/minimize", description: "Minimize a maximized view frame back to chat (personOnly)", personOnly: true },
]

const PERSON_ONLY_SET = new Set(
  BUILTIN_FLOWS.filter((f) => f.personOnly).map((f) => f.name),
)

export function isPersonOnlyFlow(flowName: string): boolean {
  return PERSON_ONLY_SET.has(flowName)
}

export interface StaxMcpServerOptions {
  readonly workspaceRoot: string
  readonly node?: NodeReadRouter
  readonly chatChannel?: AgentChatChannel
  readonly timeoutMs?: number
  readonly maxCallsPerRun?: number
  readonly auth?: McpAuthServiceShape
  readonly otcAdminToken?: string
  readonly maxOtcTier?: McpTrustTier
  readonly allowedOtcScopes?: ReadonlyArray<string>
  readonly allowUnauthenticatedLocalDev?: boolean
  readonly nowMs?: () => number
  readonly maxJsonDepth?: number
  readonly maxJsonBytes?: number
  readonly maxJsonArrayLength?: number
  readonly maxHttpBodyBytes?: number
}

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0"
  readonly id?: string | number | null
  readonly method: string
  readonly params?: Record<string, unknown>
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0"
  readonly id: string | number | null
  readonly result?: unknown
  readonly error?: { readonly code: number; readonly message: string }
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function formatSafeError(err: unknown): string {
  const raw =
    err instanceof PersonOnlyViolationError
      ? `PersonOnlyViolationError: flow "${err.flow}" cannot be invoked by trigger "${err.trigger}"`
      : err instanceof UnsafeJsonBoundaryError
        ? `UnsafeJsonBoundaryError(${err.label} at ${err.path}): ${err.reason}`
        : err instanceof Error
          ? err.message
          : typeof err === "string"
            ? err
            : "Unknown execution error"
  return raw.length > 4_096 ? `${raw.slice(0, 4_096)}...` : raw
}

export function createStaxMcpServer(options: StaxMcpServerOptions) {
  const root = resolve(options.workspaceRoot)
  const wikiDir = resolve(root, "wiki")
  const node = options.node ?? makeNodeReadRouter({ mode: "trusted_fork", chainId: 8453 })
  const timeoutMs = options.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS
  const maxCallsPerRun = options.maxCallsPerRun ?? MAX_CALLS_PER_RUN
  const maxJsonDepth = options.maxJsonDepth ?? MAX_JSON_DEPTH
  const maxJsonBytes = options.maxJsonBytes ?? MAX_JSON_BYTES
  const maxJsonArrayLength = options.maxJsonArrayLength ?? MAX_JSON_ARRAY_LENGTH
  const maxHttpBodyBytes = options.maxHttpBodyBytes ?? MAX_HTTP_BODY_BYTES
  const getNow = options.nowMs ?? (() => Date.now())
  const chatChannel = options.chatChannel ?? createAgentChatChannel(getNow)

  const allowedOtcScopeSet =
    options.allowedOtcScopes !== undefined
      ? new Set(
          options.allowedOtcScopes
            .map((s) => s.trim().toLowerCase())
            .filter((s) => s.length > 0),
        )
      : undefined

  // Lazy pre-warmed disposable worker pool: every run consumes ONE fresh never-used Worker,
  // replenishes a brand-new standby Worker in the background, and ALWAYS terminates the used
  // Worker immediately after execution so ZERO cross-request state or prototype pollution exists.
  const standbyPool: Array<StandbyWorker> = []
  const terminatingWorkers = new Set<Promise<number>>()
  let closed = false

  function retireWorkerAsync(worker: Worker): void {
    worker.removeAllListeners()
    worker.unref()
    const p = worker.terminate().catch(() => 0)
    terminatingWorkers.add(p)
    void p.finally(() => {
      terminatingWorkers.delete(p)
    })
  }

  function refillPool(): void {
    if (closed) return
    while (standbyPool.length < WARM_WORKER_POOL_SIZE) {
      standbyPool.push(spawnDisposableWorker())
    }
  }

  async function acquireDisposableWorker(): Promise<Worker> {
    const entry = standbyPool.shift()
    refillPool()
    if (entry !== undefined) {
      try {
        const w = await entry.ready
        w.ref()
        return w
      } catch {
        await entry.worker.terminate().catch(() => {})
      }
    }
    const fresh = spawnDisposableWorker()
    const w = await fresh.ready
    w.ref()
    return w
  }

  async function close(): Promise<void> {
    closed = true
    const entries = standbyPool.splice(0, standbyPool.length)
    await Promise.all([
      ...entries.map((entry) => entry.worker.terminate().catch(() => {})),
      ...terminatingWorkers,
    ])
  }

  const runTool = {
    name: "run",
    description:
      "Execute bounded JavaScript in Code-Mode MCP. Call `await ctx.call(flowName, input)` and finish with `return done(value)`. " +
      "Available flows: " +
      BUILTIN_FLOWS.map((f) => `${f.name}${f.personOnly ? " [personOnly]" : ""}`).join(", ") +
      ".",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", maxLength: MAX_SCRIPT_BYTES },
      },
      required: ["code"],
      additionalProperties: false,
    },
  }

  /**
   * Dispatch a single named flow with strict `personOnly` enforcement and strict
   * primitive-JSON-only boundary validation on both input and output.
   */
  async function callFlow(
    flowName: string,
    input: Record<string, unknown> = {},
    trigger: InvocationTrigger = "agent",
  ): Promise<unknown> {
    if (isPersonOnlyFlow(flowName) && trigger === "agent") {
      throw new PersonOnlyViolationError({ flow: flowName, trigger })
    }

    const safeInput = cloneSafeJsonValue(input, {
      maxDepth: maxJsonDepth,
      maxBytes: maxJsonBytes,
      maxArrayLength: maxJsonArrayLength,
      label: `flow.input(${flowName})`,
    }) as Record<string, unknown>

    let output: unknown
    switch (flowName) {
      case "wiki/index": {
        if (!existsSync(wikiDir)) {
          output = { pages: [] }
          break
        }
        const pages = readdirSync(wikiDir, { withFileTypes: true })
          .filter((entry) => entry.isFile() && !entry.isSymbolicLink() && entry.name.endsWith(".md"))
          .map((entry) => entry.name)
          .sort()
        output = { pages }
        break
      }

      case "wiki/read": {
        const rawPage = typeof safeInput.page === "string" ? safeInput.page : ""
        const safeName = basename(rawPage)
        if (
          !safeName ||
          !safeName.endsWith(".md") ||
          safeName !== rawPage ||
          safeName.includes("\0") ||
          safeName === "." ||
          safeName === ".."
        ) {
          throw new Error("wiki/read requires a plain .md filename inside wiki/")
        }
        if (!existsSync(wikiDir)) {
          throw new Error(`Wiki page not found: ${safeName}`)
        }
        const wikiRealRoot = realpathSync(wikiDir)
        const candidatePath = resolve(wikiRealRoot, safeName)
        if (!candidatePath.startsWith(wikiRealRoot + sep)) {
          throw new Error(`Wiki page resolves outside wiki/: ${safeName}`)
        }
        let stat: ReturnType<typeof lstatSync>
        try {
          stat = lstatSync(candidatePath)
        } catch {
          throw new Error(`Wiki page not found: ${safeName}`)
        }
        if (stat.isSymbolicLink()) {
          throw new Error(`Refusing to read symbolic link in wiki/: ${safeName}`)
        }
        if (!stat.isFile()) {
          throw new Error(`Wiki entry is not a regular file: ${safeName}`)
        }
        if (stat.size > MAX_WIKI_FILE_BYTES) {
          throw new Error(`Wiki page "${safeName}" exceeds ${MAX_WIKI_FILE_BYTES} byte limit`)
        }
        const realTarget = realpathSync(candidatePath)
        if (!realTarget.startsWith(wikiRealRoot + sep)) {
          throw new Error(`Wiki page resolves outside wiki/: ${safeName}`)
        }
        const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)
        const fd = openSync(realTarget, openFlags)
        try {
          const fdStat = fstatSync(fd)
          if (!fdStat.isFile()) {
            throw new Error(`Wiki entry is not a regular file: ${safeName}`)
          }
          if (fdStat.size > MAX_WIKI_FILE_BYTES) {
            throw new Error(`Wiki page "${safeName}" exceeds ${MAX_WIKI_FILE_BYTES} byte limit`)
          }
          const buf = Buffer.allocUnsafe(fdStat.size)
          let bytesRead = 0
          while (bytesRead < fdStat.size) {
            const n = readSync(fd, buf, bytesRead, fdStat.size - bytesRead, bytesRead)
            if (n <= 0) break
            bytesRead += n
          }
          output = { page: safeName, content: buf.subarray(0, bytesRead).toString("utf8") }
        } finally {
          closeSync(fd)
        }
        break
      }

      case "history/log": {
        const histPath = resolve(root, ".smithers/mythical/history.json")
        if (!existsSync(histPath)) {
          output = { epics: [] }
          break
        }
        output = JSON.parse(readFileSync(histPath, "utf8"))
        break
      }

      case "greenfield/plan": {
        const appName = String(safeInput.appName ?? "").trim().toLowerCase().replace(/[^a-z0-9-]/g, "-")
        const appVersion = String(safeInput.appVersion ?? "0.1.0")
        const creator = String(safeInput.creatorAddress ?? "0x0000000000000000000000000000000000000000").toLowerCase()
        const targetChainId = Number(safeInput.targetChainId ?? 8453)
        if (!appName) throw new Error("greenfield/plan requires non-empty appName")
        output = {
          appId: `${creator}/${appName}@${appVersion}`,
          targetChainId,
          manifestPath: "dist/stax.json",
          steps: [
            { id: "scaffold", personOnly: false },
            { id: "seal-sri", personOnly: false },
            { id: "verify-formal", personOnly: false },
            { id: "publish-base", personOnly: true },
          ],
        }
        break
      }

      case "integrity/verify": {
        const manifest = decodeAppManifest(safeInput.manifest)
        const expectedAppName = String(safeInput.expectedAppName ?? "")
        const expectedIntegrity = String(safeInput.expectedIntegrity ?? "")
        const verified = await Effect.runPromise(
          verifyManifest(manifest, expectedAppName, expectedIntegrity),
        )
        if (typeof safeInput.resourcePath === "string" && typeof safeInput.resourceText === "string") {
          await Effect.runPromise(
            verifyResourceBytes(verified, safeInput.resourcePath, enc.encode(safeInput.resourceText)),
          )
        }
        output = {
          verified: true,
          appName: verified.appName,
          appVersion: verified.appVersion,
          resourceCount: Object.keys(verified.resources).length,
        }
        break
      }

      case "node/read": {
        const kind = String(safeInput.kind ?? "mutable_account")
        let req: NodeReadRequest
        if (kind === "block_by_number") {
          req = { kind: "block_by_number", blockNumber: BigInt(String(safeInput.blockNumber ?? "0")) }
        } else if (kind === "immutable_bytecode") {
          req = { kind: "immutable_bytecode", address: String(safeInput.address ?? "") }
        } else if (kind === "address_history") {
          req = { kind: "address_history", address: String(safeInput.address ?? "") }
        } else {
          req = { kind: "mutable_account", address: String(safeInput.address ?? "") }
        }
        const target = await Effect.runPromise(node.route(req))
        const epoch = await Effect.runPromise(node.epoch())
        output = { mode: node.mode, chainId: node.chainId, epoch, target }
        break
      }

      case "abi/decode": {
        const calldata = String(safeInput.calldata ?? "0x")
        const signature = typeof safeInput.signature === "string" ? safeInput.signature : undefined
        const bytecode = typeof safeInput.bytecode === "string" ? safeInput.bytecode : undefined
        const chainId = typeof safeInput.chainId === "number" ? safeInput.chainId : node.chainId
        output = decodeCalldataAuto(calldata, {
          ...(signature ? { signature } : {}),
          ...(bytecode ? { bytecode } : {}),
          chainId,
        })
        break
      }

      case "abi/encode": {
        const signature = String(safeInput.signature ?? "")
        const args = Array.isArray(safeInput.args) ? safeInput.args : []
        output = encodeCalldataAuto(signature, args)
        break
      }

      case "whatsabi/inspect": {
        const bytecode = String(safeInput.bytecode ?? "0x")
        output = extractWhatsAbi(bytecode)
        break
      }

      case "chat/connect": {
        const name = String(safeInput.name ?? "MCP Agent")
        const rawClient = String(safeInput.client ?? "mcp")
        const client: AgentClientKind =
          rawClient === "claude" || rawClient === "codex" || rawClient === "antigravity" || rawClient === "cli"
            ? rawClient
            : "mcp"
        const sessionId = typeof safeInput.sessionId === "string" ? safeInput.sessionId : undefined
        const agent = chatChannel.connect({
          name,
          client,
          mode: "mcp",
          ...(sessionId ? { sessionId } : {}),
        })
        output = { connected: true, agent }
        break
      }

      case "chat/read": {
        const afterSeq = typeof safeInput.afterSeq === "number" && Number.isFinite(safeInput.afterSeq) ? safeInput.afterSeq : 0
        const waitMs = typeof safeInput.waitMs === "number" && Number.isFinite(safeInput.waitMs) ? safeInput.waitMs : 0
        const msgs =
          waitMs > 0
            ? await chatChannel.waitForUserMessage(afterSeq, waitMs)
            : chatChannel.readMessages(afterSeq, "user")
        const snap = chatChannel.snapshot()
        output = { messages: msgs, lastSeq: snap.lastSeq, connected: snap.connected }
        break
      }

      case "chat/send": {
        const text = String(safeInput.text ?? "").trim()
        if (!text) throw new Error("chat/send requires non-empty text")
        const snap = chatChannel.snapshot()
        const senderName =
          typeof safeInput.agentName === "string" && safeInput.agentName.trim().length > 0
            ? safeInput.agentName.trim().slice(0, 64)
            : snap.agent?.name ?? "MCP Agent"
        if (!snap.connected) {
          chatChannel.connect({ name: senderName, client: "mcp", mode: "mcp" })
        }
        const action = sanitizeSafeAgentAction(safeInput.action)
        const msg = chatChannel.appendMessage({
          role: "agent",
          text,
          agentName: senderName,
          ...(action ? { action } : {}),
        })
        output = { sent: true, message: msg }
        break
      }

      case "chat/disconnect": {
        chatChannel.disconnect()
        output = { connected: false }
        break
      }

      case "app/inspect": {
        const uri = String(safeInput.uri ?? "")
        const parsed = parseStaxUri(uri)
        if (!parsed) throw new Error(`Invalid stax:// URI: ${uri}`)
        output = parsed
        break
      }

      case "wallet/approve":
      case "app/publish":
      case "view/maximize":
      case "view/minimize": {
        // Reachable ONLY when trigger === "user"
        output = { ok: true, flow: flowName, trigger, input: safeInput }
        break
      }

      default:
        throw new Error(`Unknown Stax MCP flow: ${flowName}`)
    }

    return cloneSafeJsonValue(output, {
      maxDepth: maxJsonDepth,
      maxBytes: maxJsonBytes,
      maxArrayLength: maxJsonArrayLength,
      label: `flow.output(${flowName})`,
    })
  }

  /**
   * Run a bounded Code-Mode script with `ctx.call` and `done`.
   * Executes inside a fresh disposable `node:worker_threads` `Worker` (`eval: true`, `env: {}`)
   * with zero shared host objects, strict UTF-8 JSON IPC serialization (<= 256 KiB),
   * host-side `assertSafeJsonValue` verification, and guaranteed `worker.terminate()` +
   * `clearTimeout()` cleanup on completion, error, call-budget exhaustion, or timeout.
   */
  async function runCode(
    code: string,
    trigger: InvocationTrigger = "agent",
  ): Promise<unknown> {
    if (typeof code !== "string") {
      throw new Error("Code-Mode script must be a non-empty string")
    }
    if (Buffer.byteLength(code, "utf8") > MAX_SCRIPT_BYTES) {
      throw new Error(`Code-Mode script exceeds ${MAX_SCRIPT_BYTES} byte limit`)
    }
    if (code.trim().length === 0) {
      throw new Error("Code-Mode script must be a non-empty string")
    }

    const worker = await acquireDisposableWorker()
    let timer: ReturnType<typeof setTimeout> | undefined
    let settled = false
    let calls = 0
    let ipcMessages = 0
    let doneCalled = false
    let doneValue: unknown = undefined
    const maxIpcMessages = maxCallsPerRun + 16

    let cleanEnd = false
    try {
      const result = await new Promise<unknown>((resolveRun, rejectRun) => {
        const settleOk = (val: unknown) => {
          if (settled) return
          settled = true
          cleanEnd = true
          resolveRun(val)
        }
        const settleErr = (err: Error) => {
          if (settled) return
          settled = true
          rejectRun(err)
        }

        timer = setTimeout(() => {
          settleErr(new Error(`Code-Mode execution timed out after ${timeoutMs}ms`))
        }, timeoutMs)

        worker.on("error", (err) => {
          settleErr(err instanceof Error ? err : new Error(String(err)))
        })

        worker.on("exit", (exitCode) => {
          if (!settled) {
            settleErr(new Error(`Code-Mode sandbox worker terminated unexpectedly (code ${exitCode})`))
          }
        })

        worker.on("message", (rawMsg: unknown) => {
          if (settled) return

          ipcMessages += 1
          if (ipcMessages > maxIpcMessages) {
            settleErr(new Error(`Code-Mode IPC message budget exceeded (max ${maxIpcMessages})`))
            return
          }

          if (typeof rawMsg !== "string") {
            settleErr(
              new UnsafeJsonBoundaryError({
                label: "worker.ipc",
                path: "$",
                reason: "Worker IPC message must be a bounded UTF-8 JSON string",
              }),
            )
            return
          }

          const ipcByteLength = Buffer.byteLength(rawMsg, "utf8")
          if (ipcByteLength > MAX_IPC_PAYLOAD_BYTES) {
            settleErr(
              new UnsafeJsonBoundaryError({
                label: "worker.ipc",
                path: "$",
                reason: `Worker IPC payload size ${ipcByteLength} bytes exceeds limit of ${MAX_IPC_PAYLOAD_BYTES} bytes`,
              }),
            )
            return
          }

          let parsed: unknown
          try {
            parsed = JSON.parse(rawMsg)
          } catch (err) {
            settleErr(
              new UnsafeJsonBoundaryError({
                label: "worker.ipc",
                path: "$",
                reason: `Invalid worker IPC JSON: ${formatSafeError(err)}`,
              }),
            )
            return
          }

          if (!isPlainJsonObject(parsed) || typeof parsed.t !== "string") {
            settleErr(
              new UnsafeJsonBoundaryError({
                label: "worker.ipc",
                path: "$",
                reason: "Malformed worker IPC envelope",
              }),
            )
            return
          }

          if (parsed.t === "call") {
            calls += 1
            if (calls > maxCallsPerRun) {
              settleErr(
                new Error(`Code-Mode call budget exceeded (max ${maxCallsPerRun} calls per run)`),
              )
              return
            }

            const callId = parsed.id
            const flowName = parsed.flow
            if (typeof callId !== "number" || !Number.isInteger(callId) || typeof flowName !== "string") {
              settleErr(
                new UnsafeJsonBoundaryError({
                  label: "cell.call.args",
                  path: "$",
                  reason: "Malformed ctx.call IPC frame",
                }),
              )
              return
            }

            const argsValue = parsed.args ?? {}
            try {
              assertSafeJsonValue(argsValue, {
                maxDepth: maxJsonDepth,
                maxBytes: maxJsonBytes,
                maxArrayLength: maxJsonArrayLength,
                label: "cell.call.args",
              })
            } catch (err) {
              if (!settled) {
                worker.postMessage(
                  JSON.stringify({
                    t: "res",
                    id: callId,
                    ok: false,
                    error: formatSafeError(err),
                  }),
                )
              }
              return
            }

            if (!isPlainJsonObject(argsValue)) {
              if (!settled) {
                worker.postMessage(
                  JSON.stringify({
                    t: "res",
                    id: callId,
                    ok: false,
                    error: "UnsafeJsonBoundaryError(cell.call.args at $): flow arguments must be a plain object",
                  }),
                )
              }
              return
            }

            void callFlow(flowName, argsValue, trigger).then(
              (flowOut) => {
                if (settled) return
                try {
                  worker.postMessage(
                    JSON.stringify({
                      t: "res",
                      id: callId,
                      ok: true,
                      vJson: JSON.stringify(flowOut),
                    }),
                  )
                } catch {
                  // Worker already terminating
                }
              },
              (err) => {
                if (settled) return
                try {
                  worker.postMessage(
                    JSON.stringify({
                      t: "res",
                      id: callId,
                      ok: false,
                      error: formatSafeError(err),
                    }),
                  )
                } catch {
                  // Worker already terminating
                }
              },
            )
            return
          }

          if (parsed.t === "done") {
            try {
              assertSafeJsonValue(parsed.v, {
                maxDepth: maxJsonDepth,
                maxBytes: maxJsonBytes,
                maxArrayLength: maxJsonArrayLength,
                label: "cell.result",
              })
            } catch (err) {
              settleErr(err instanceof Error ? err : new Error(formatSafeError(err)))
              return
            }
            doneCalled = true
            doneValue = parsed.v
            return
          }

          if (parsed.t === "end") {
            if (parsed.ok !== true) {
              const errMsg = typeof parsed.error === "string" && parsed.error.length > 0
                ? parsed.error
                : "Execution failed"
              settleErr(new Error(errMsg))
              return
            }
            if (!doneCalled) {
              settleErr(new Error("Code-Mode script must conclude by calling done(value)"))
              return
            }
            settleOk(doneValue)
          }
        })

        worker.postMessage(
          JSON.stringify({
            t: "run",
            code,
            maxDepth: maxJsonDepth,
            maxBytes: maxJsonBytes,
            maxArrayLength: maxJsonArrayLength,
            maxIpcBytes: MAX_IPC_PAYLOAD_BYTES,
          }),
        )
      })
      return result
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer)
      }
      if (cleanEnd) {
        retireWorkerAsync(worker)
      } else {
        await worker.terminate().catch(() => {})
      }
    }
  }

  async function handleJsonRpc(
    raw: unknown,
    trigger: InvocationTrigger = "agent",
  ): Promise<JsonRpcResponse | null> {
    if (
      raw === null ||
      typeof raw !== "object" ||
      Array.isArray(raw) ||
      (raw as { jsonrpc?: unknown }).jsonrpc !== "2.0" ||
      typeof (raw as { method?: unknown }).method !== "string"
    ) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      }
    }

    const msg = raw as JsonRpcRequest
    // JSON-RPC notifications have no id and produce no response
    if (msg.id === undefined) return null

    // Enforce strict primitive-JSON boundary on incoming request envelope (rejects __proto__/constructor/depth>16/etc.)
    try {
      assertSafeJsonValue(raw, {
        maxDepth: maxJsonDepth,
        maxBytes: maxJsonBytes,
        maxArrayLength: maxJsonArrayLength,
        label: "jsonrpc.request",
      })
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id: typeof msg.id === "string" || typeof msg.id === "number" || msg.id === null ? msg.id : null,
        error: { code: -32602, message: formatSafeError(err) },
      }
    }

    switch (msg.method) {
      case "initialize":
        return {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "stax-mcp", version: "0.1.0" },
          },
        }

      case "ping":
        return { jsonrpc: "2.0", id: msg.id, result: {} }

      case "tools/list":
        return { jsonrpc: "2.0", id: msg.id, result: { tools: [runTool] } }

      case "tools/call": {
        const params = msg.params ?? {}
        if (!isPlainJsonObject(params)) {
          return {
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32602, message: "Invalid params: expected JSON object" },
          }
        }
        try {
          assertSafeJsonValue(params, {
            maxDepth: maxJsonDepth,
            maxBytes: maxJsonBytes,
            maxArrayLength: maxJsonArrayLength,
            label: "tools/call.params",
          })
        } catch (err) {
          return {
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32602, message: formatSafeError(err) },
          }
        }

        if (params.name !== "run") {
          return {
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32602, message: `Unknown tool: ${String(params.name ?? "")}` },
          }
        }
        const rawArgs = params.arguments ?? {}
        if (!isPlainJsonObject(rawArgs)) {
          return {
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32602, message: "Invalid arguments: expected JSON object" },
          }
        }
        const args = rawArgs as { code?: unknown }
        try {
          assertSafeJsonValue(args, {
            maxDepth: maxJsonDepth,
            maxBytes: maxJsonBytes,
            maxArrayLength: maxJsonArrayLength,
            label: "tools/call.arguments",
          })
          const out = await runCode(String(args.code ?? ""), trigger)
          assertSafeJsonValue(out, {
            maxDepth: maxJsonDepth,
            maxBytes: maxJsonBytes,
            maxArrayLength: maxJsonArrayLength,
            label: "tools/call.result",
          })
          return {
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: JSON.stringify(out) }] },
          }
        } catch (err) {
          const message = formatSafeError(err)
          return {
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              isError: true,
              content: [{ type: "text", text: message }],
            },
          }
        }
      }

      default:
        return {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${msg.method}` },
        }
    }
  }

  async function handleJsonRpcLine(
    line: string,
    trigger: InvocationTrigger = "agent",
  ): Promise<string | null> {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      })
    }
    const resp = await handleJsonRpc(parsed, trigger)
    return resp === null ? null : JSON.stringify(resp)
  }

  async function handleHttpRequest(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return jsonResponse({ error: "Method Not Allowed" }, 405)
    }

    let pathname = "/"
    try {
      pathname = new URL(request.url).pathname
    } catch {
      pathname = "/"
    }

    // Single-use OTC minting endpoint: POST /mcp/auth/otc
    // Disabled by default (403) unless `otcAdminToken` is explicitly configured and non-empty.
    if (pathname === "/mcp/auth/otc" || pathname.endsWith("/mcp/auth/otc")) {
      if (typeof options.otcAdminToken !== "string" || options.otcAdminToken.trim().length === 0) {
        return jsonResponse(
          {
            error: "OtcMintingDisabled",
            message: "POST /mcp/auth/otc is disabled unless otcAdminToken is configured",
          },
          403,
        )
      }
      if (!options.auth) {
        return jsonResponse({ error: "McpAuthNotConfigured" }, 501)
      }

      // Authenticate admin token in constant time (SHA-256 digest timingSafeEqual) BEFORE reading body
      const provided = request.headers.get("x-stax-admin-token")
      if (!timingSafeTokenEquals(options.otcAdminToken, provided)) {
        return jsonResponse({ error: "Unauthorized", message: "Missing or invalid admin token" }, 401)
      }

      let rawText: string
      try {
        rawText = await readBoundedBodyText(request, maxHttpBodyBytes)
      } catch (err) {
        if (err instanceof HttpPayloadTooLargeError) {
          return jsonResponse({ error: "PayloadTooLarge", message: err.message }, 413)
        }
        return jsonResponse({ error: "BadRequest", message: formatSafeError(err) }, 400)
      }

      let body: Record<string, unknown>
      try {
        const parsed: unknown = JSON.parse(rawText)
        if (!isPlainJsonObject(parsed)) {
          throw new Error("Request body must be a JSON object")
        }
        assertSafeJsonValue(parsed, {
          maxDepth: maxJsonDepth,
          maxBytes: maxJsonBytes,
          maxArrayLength: maxJsonArrayLength,
          label: "auth.otc",
        })
        body = parsed
      } catch (err) {
        return jsonResponse({ error: "BadRequest", message: formatSafeError(err) }, 400)
      }

      if (!Array.isArray(body.scopes) || !body.scopes.every((s) => typeof s === "string")) {
        return jsonResponse({ error: "AuthConfigurationError", message: "scopes must be a string array" }, 400)
      }

      const requestedTier = body.tier
      if (options.maxOtcTier !== undefined) {
        if (typeof requestedTier !== "string" || !(requestedTier in TIER_RANK)) {
          return jsonResponse(
            { error: "AuthConfigurationError", message: `Unsupported trust tier: ${String(requestedTier)}` },
            400,
          )
        }
        if (TIER_RANK[requestedTier as McpTrustTier] > TIER_RANK[options.maxOtcTier]) {
          return jsonResponse(
            {
              error: "OtcPolicyExceeded",
              message: `Requested tier "${requestedTier}" exceeds server maxOtcTier "${options.maxOtcTier}"`,
            },
            403,
          )
        }
      }

      if (allowedOtcScopeSet !== undefined) {
        for (const rawScope of body.scopes as ReadonlyArray<string>) {
          const norm = rawScope.trim().toLowerCase()
          if (norm.length > 0 && !allowedOtcScopeSet.has(norm)) {
            return jsonResponse(
              {
                error: "OtcPolicyExceeded",
                message: `Requested scope "${norm}" is not permitted by server allowedOtcScopes policy`,
              },
              403,
            )
          }
        }
      }

      const exit = await Effect.runPromiseExit(
        options.auth.mintOtc({
          issuer: typeof body.issuer === "string" ? body.issuer : "",
          tenant: typeof body.tenant === "string" ? body.tenant : "",
          tier: requestedTier as McpTrustTier,
          scopes: body.scopes as ReadonlyArray<string>,
          ...(typeof body.ttlMs === "number" ? { ttlMs: body.ttlMs } : {}),
          nowMs: getNow(),
        }),
      )
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause) as { _tag?: string; httpStatus?: number; reason?: string }
        return jsonResponse(
          { error: err._tag ?? "AuthError", message: err.reason ?? formatSafeError(err) },
          err.httpStatus ?? 400,
        )
      }
      return jsonResponse(exit.value, 201)
    }

    // Single-use OTC redemption endpoint: POST /mcp/auth/redeem (returns 409 on replay)
    if (pathname === "/mcp/auth/redeem" || pathname.endsWith("/mcp/auth/redeem")) {
      if (!options.auth) {
        return jsonResponse({ error: "McpAuthNotConfigured" }, 501)
      }

      let rawText: string
      try {
        rawText = await readBoundedBodyText(request, maxHttpBodyBytes)
      } catch (err) {
        if (err instanceof HttpPayloadTooLargeError) {
          return jsonResponse({ error: "PayloadTooLarge", message: err.message }, 413)
        }
        return jsonResponse({ error: "BadRequest", message: formatSafeError(err) }, 400)
      }

      let body: Record<string, unknown>
      try {
        const parsed: unknown = JSON.parse(rawText)
        if (!isPlainJsonObject(parsed)) {
          throw new Error("Request body must be a JSON object")
        }
        assertSafeJsonValue(parsed, {
          maxDepth: maxJsonDepth,
          maxBytes: maxJsonBytes,
          maxArrayLength: maxJsonArrayLength,
          label: "auth.redeem",
        })
        body = parsed
      } catch (err) {
        return jsonResponse({ error: "BadRequest", message: formatSafeError(err) }, 400)
      }

      const code = body.code
      const exit = await Effect.runPromiseExit(
        options.auth.redeemOtc(typeof code === "string" ? code : "", getNow()),
      )
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause) as { _tag?: string; httpStatus?: number; reason?: string }
        return jsonResponse(
          { error: err._tag ?? "OtcError", message: err.reason ?? formatSafeError(err) },
          err.httpStatus ?? 401,
        )
      }
      return jsonResponse({ tokenType: "Bearer", ...exit.value }, 200)
    }

    // HTTP /mcp transport: FAIL CLOSED by default when options.auth is absent,
    // and authenticate Authorization: Bearer BEFORE reading any request body bytes!
    let rawToken: string | undefined = undefined
    if (!options.auth) {
      if (options.allowUnauthenticatedLocalDev !== true) {
        return jsonResponse(
          {
            error: "Unauthorized",
            message:
              "HTTP MCP authentication is required (configure options.auth or explicitly set allowUnauthenticatedLocalDev: true)",
          },
          401,
        )
      }
    } else {
      const authHeader = request.headers.get("authorization") ?? ""
      if (!authHeader.startsWith("Bearer ")) {
        return jsonResponse(
          { error: "BearerInvalidError", message: "Missing Authorization: Bearer sme_... header" },
          401,
        )
      }
      rawToken = authHeader.slice("Bearer ".length).trim()
      const verifyExit = await Effect.runPromiseExit(
        options.auth.verifyBearer(rawToken, undefined, getNow()),
      )
      if (Exit.isFailure(verifyExit)) {
        const err = Cause.squash(verifyExit.cause) as { _tag?: string; httpStatus?: number; reason?: string }
        return jsonResponse(
          { error: err._tag ?? "BearerError", message: err.reason ?? formatSafeError(err) },
          err.httpStatus ?? 401,
        )
      }
    }

    // Stream-read HTTP body with hard byte cap (256 KiB default)
    let text: string
    try {
      text = await readBoundedBodyText(request, maxHttpBodyBytes)
    } catch (err) {
      if (err instanceof HttpPayloadTooLargeError) {
        return jsonResponse({ error: "PayloadTooLarge", message: err.message }, 413)
      }
      return jsonResponse({ error: "BadRequest", message: formatSafeError(err) }, 400)
    }

    // Parse and validate JSON body is a non-null plain object
    let parsed: Record<string, unknown>
    try {
      const candidate: unknown = JSON.parse(text)
      if (!isPlainJsonObject(candidate)) {
        throw new Error("Request body must be a JSON object")
      }
      parsed = candidate
    } catch (err) {
      return jsonResponse({ error: "BadRequest", message: formatSafeError(err) }, 400)
    }

    // Enforce method-specific scope (`mcp:run`) on `tools/call` when auth is enabled
    if (options.auth && rawToken !== undefined && parsed.method === "tools/call") {
      const scopeExit = await Effect.runPromiseExit(
        options.auth.verifyBearer(rawToken, "mcp:run", getNow()),
      )
      if (Exit.isFailure(scopeExit)) {
        const err = Cause.squash(scopeExit.cause) as { _tag?: string; httpStatus?: number; reason?: string }
        return jsonResponse(
          { error: err._tag ?? "BearerError", message: err.reason ?? formatSafeError(err) },
          err.httpStatus ?? 403,
        )
      }
    }

    const resp = await handleJsonRpc(parsed, "agent")
    if (resp === null) {
      return new Response(null, { status: 202 })
    }
    return jsonResponse(resp, 200)
  }

  return {
    tool: runTool,
    flows: BUILTIN_FLOWS,
    chatChannel,
    callFlow,
    runCode,
    handleJsonRpc,
    handleJsonRpcLine,
    handleHttpRequest,
    close,
  }
}
