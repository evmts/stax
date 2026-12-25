import type { Capability } from "@stax/core"
import { sealManifest, type SealedManifestResult } from "@stax/integrity"
import { encode, indexPath, packPath, type Boundaries } from "./format.ts"

export interface SealedApp extends SealedManifestResult {
  readonly files: ReadonlyMap<string, Uint8Array>
}

/** Seal an app with today's `sealManifest`, adding an index and a pack for each resource in `chunked`. */
export async function sealApp(
  resources: Readonly<Record<string, Uint8Array>>,
  options: {
    readonly appName: string
    readonly appVersion: string
    readonly chunked: ReadonlyArray<string>
    readonly boundaries?: Boundaries
    readonly capabilities?: ReadonlyArray<Capability>
  },
): Promise<SealedApp> {
  const files = new Map<string, Uint8Array>(Object.entries(resources))
  for (const path of options.chunked) {
    const { index, pack } = encode(resources[path]!, options.boundaries)
    files.set(indexPath(path), index)
    files.set(packPath(path), pack)
  }
  const sealed = await sealManifest(files, {
    appName: options.appName,
    appVersion: options.appVersion,
    capabilities: options.capabilities ?? [],
  })
  return { ...sealed, files }
}
