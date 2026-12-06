import type { Layer } from "effect"
import type { NodeReadError } from "@stax/core"
import { ExecutionEngineWasm, WasmSource, type ExecutionEngine } from "./execution-engine.ts"

/**
 * `ExecutionEngine` for server-side runtimes: Bun, the Electrobun desktop process, tests,
 * and benchmarks.
 *
 * It resolves `@tevm/effect/zevm-call.wasm` next to the installed package and loads it by
 * URL, so this file needs no `node:` import and `@stax/node` stays universal. The runtime's
 * `fetch` must be able to read the resolved URL. Bun reads `file:` URLs. A browser bundle
 * uses `ExecutionEngineWeb` instead.
 */
export const ExecutionEngineLocal: Layer.Layer<ExecutionEngine, NodeReadError> = ExecutionEngineWasm(
  WasmSource.Url({ url: import.meta.resolve("@tevm/effect/zevm-call.wasm") }),
)
