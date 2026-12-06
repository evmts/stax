import { registerSimulatorViews } from "./view.ts"
import { renderSimulatorFramePro, renderTraceInspectorPro } from "./simulator-view.ts"

registerSimulatorViews({ renderTraceInspectorPro, renderSimulatorFramePro })

export * from "./jit.ts"
export * from "./layers.ts"
export * from "./model.ts"
export * from "./practice.ts"
export * from "./simulator-view.ts"
export * from "./view.ts"
