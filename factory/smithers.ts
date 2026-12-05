// Turns each Stax package's declared units into Smithers build/test targets.
// Loaded by .smithers/check-graph.mjs with `@smthrs/targets` stubbed via factory/lib/smithers-stub.mjs.
import { Smithers as S } from "@smthrs/targets"
import type { Unit } from "./unit.ts"

export { unit } from "./unit.ts"
export type { Unit, UnitDef } from "./unit.ts"

export interface PackageEntry {
  readonly dir: string
  readonly owner: string
  readonly deps: ReadonlyArray<string>
}

export const packages: Record<string, PackageEntry> = {
  "@stax/core": {
    dir: "packages/core",
    owner: "platform-core",
    deps: [],
  },
  "@stax/integrity": {
    dir: "packages/integrity",
    owner: "security-integrity",
    deps: ["@stax/core"],
  },
  "@stax/services": {
    dir: "packages/services",
    owner: "platform-services",
    deps: ["@stax/core"],
  },
  "@stax/node": {
    dir: "packages/node",
    owner: "evm-runtime",
    deps: ["@stax/core", "@stax/services"],
  },
  "@stax/mcp": {
    dir: "packages/mcp",
    owner: "agent-protocol",
    deps: ["@stax/core", "@stax/integrity", "@stax/node", "@stax/services"],
  },
  "@stax/host": {
    dir: "apps/host",
    owner: "app-shell",
    deps: ["@stax/core", "@stax/integrity", "@stax/mcp", "@stax/node", "@stax/services"],
  },
  "@stax/desktop": {
    dir: "apps/desktop",
    owner: "desktop-runtime",
    deps: ["@stax/core", "@stax/host", "@stax/integrity", "@stax/node", "@stax/services"],
  },
  "@stax/site": {
    dir: "apps/site",
    owner: "app-shell",
    deps: ["@stax/integrity"],
  },
  "@stax/infra": {
    dir: "infra",
    owner: "edge-infra",
    deps: ["@stax/core", "@stax/integrity", "@stax/services"],
  },
}

const toolchain = () => [
  S.file("//package.json"),
  S.file("//pnpm-workspace.yaml"),
  S.file("//tsconfig.base.json"),
]

const packageInputs = (dir: string) => [
  S.glob(`//${dir}/src/**`),
  S.glob(`//${dir}/package.json`),
  S.glob(`//${dir}/tsconfig.json`),
  S.glob(`//${dir}/vite.config.ts`),
]

const nameOf = (dir: string) => Object.keys(packages).find((name) => packages[name]?.dir === dir)

const closure = (name: string, seen = new Set<string>()): Set<string> => {
  for (const dep of packages[name]?.deps ?? []) {
    if (!seen.has(dep)) {
      seen.add(dep)
      closure(dep, seen)
    }
  }
  return seen
}

export const definePackage = (
  dir: string,
  units: ReadonlyArray<Unit>,
  extra: Record<string, unknown> = {},
) => {
  const name = nameOf(dir)
  const deps = name === undefined ? [] : [...closure(name)].sort()
  const inputs = [
    ...toolchain(),
    ...packageInputs(dir),
    ...deps.flatMap((dep) => packageInputs(packages[dep]!.dir)),
  ]
  const check = (shell: string, timeout = "15m") =>
    S.Shell.Test({
      shell: `cd ${dir} && ${shell}`,
      data: [...inputs, S.file(`//${dir}/PACKAGE.ts`)] as Array<never>,
      tools: [S.Host.bin("bun"), S.Host.bin("node")],
      sandbox: "none",
      timeout,
    })

  return S.Package({
    targets: {
      typecheck: check("bun run typecheck"),
      test: check("bun test"),
      ...extra,
    },
    meta: {
      dir,
      owner: name ? packages[name]!.owner : "unassigned",
      units: units.map((u) => ({ id: u.id, owner: u.owner, owns: u.owns })),
    },
  })
}
