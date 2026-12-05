import { Effect } from "effect"
import { HostPlatform, makeWebHostLayers } from "./layers.ts"
import { initialHostModel } from "./model.ts"
import { renderHostModelToHtml } from "./view.ts"

const DEFAULT_WEB_ACCOUNT = "0x1111111111111111111111111111111111111111"

export async function mountWebHost(rootElement: HTMLElement | null): Promise<void> {
  if (!rootElement) return
  const origin = typeof window !== "undefined" ? window.location.origin : "https://stack.tevm.sh"
  const platform = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* HostPlatform
    }).pipe(Effect.provide(makeWebHostLayers(DEFAULT_WEB_ACCOUNT, origin))),
  )
  const html = await renderHostModelToHtml(initialHostModel(platform.origin))
  rootElement.innerHTML = html
}

if (typeof document !== "undefined") {
  void mountWebHost(document.getElementById("stax-root"))
}
