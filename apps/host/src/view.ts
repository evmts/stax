import { HtmlServer } from "@effect/ui/html"
import { Effect } from "effect"
import * as interactiveViews from "./interactive-view.ts"
import { initialHostModel, type HostModel } from "./model.ts"
import { makeHostComponent } from "./shell.ts"

export { registerSimulatorViews, type SimulatorViewsBundle } from "./interactive-view.ts"

// Public component and SSR always have complete views, even on the first render.
export const StaxHostComponent = makeHostComponent(interactiveViews)

/** Server-side / test HTML renderer powered by `@effect/ui/html` `HtmlServer.renderToHtml`. */
export function renderHostModelToHtml(model: HostModel = initialHostModel()): Promise<string> {
  return Effect.runPromise(HtmlServer.renderToHtml(StaxHostComponent, model)).then((res) => res.html)
}
