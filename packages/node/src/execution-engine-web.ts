import wasmBase64 from "@tevm/effect/zevm-call.wasm?base64"
import type { Layer } from "effect"
import type { NodeReadError } from "@stax/core"
import { ExecutionEngineWasm, WasmSource, type ExecutionEngine } from "./execution-engine.ts"

/**
 * `ExecutionEngine` for browser bundles.
 *
 * The ZEVM WebAssembly module is inlined into the JavaScript chunk as base64, so the same
 * integrity manifest that covers the application code covers the interpreter. The module
 * is never fetched from the network at run time.
 *
 * The bundler must resolve the `?base64` import suffix to a module whose default export
 * is the file's base64 text. `wasmBase64Plugin` in `@stax/integrity/vite` does that.
 */
function decodeWasm(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

export const ExecutionEngineWeb: Layer.Layer<ExecutionEngine, NodeReadError> = ExecutionEngineWasm(
  WasmSource.Bytes({ bytes: decodeWasm(wasmBase64) }),
)
