import { Smithers as S } from "@smthrs/targets"

// Stax monorepo build graph on Smithers Cloud (https://smithers.sh/roninjin10/stax).
// Every PACKAGE.ts declares explicit targets and owners; `smthrs ci //...` executes only
// targets whose inputs changed and replays unchanged verdicts from `.flows` or Smithers Cloud.
//
// Trust & cache isolation invariant:
//   - Trusted sandboxes and maintainer runs (`trusted:sandbox`, `trusted:maintainer`)
//     authenticate with SMITHERS_CACHE_WRITE_TOKEN and publish to the shared `main` namespace.
//   - Untrusted contributor runs (`untrusted:contributor`) read shared caches, never write to them,
//     and remain quarantined in per-change namespaces.

const packageJson = S.file("//package.json")
const workspaces = S.file("//pnpm-workspace.yaml")

export const runtime = S.Runtime.Node({ version: ">=22.0.0" })
export const packageManager = S.PackageManager.Pnpm({
  version: "11.25.0",
  runtime,
  manifest: packageJson,
  lockfile: S.file("//pnpm-lock.yaml"),
  workspaces,
})

const explicitEndpoint = process.env["SMITHERS_CACHE_URL"]
const hasCloudRead =
  process.env["SMITHERS_CACHE_READ_TOKEN"] !== undefined ||
  process.env["SMITHERS_CACHE_TOKEN"] !== undefined ||
  explicitEndpoint !== undefined

const remote = !hasCloudRead
  ? {}
  : explicitEndpoint !== undefined && process.env["SMITHERS_CACHE_READ_TOKEN"] !== undefined
    ? {
        remote: S.RemoteCache.make({
          endpoint: explicitEndpoint,
          read: S.Secret("SMITHERS_CACHE_READ_TOKEN"),
          write: S.Secret("SMITHERS_CACHE_WRITE_TOKEN"),
        }),
      }
    : {
        remote: S.RemoteCache.smithersCloud({
          repo: "roninjin10/stax",
          write: S.Secret("SMITHERS_CACHE_WRITE_TOKEN"),
          apiBase: process.env["SMITHERS_CLOUD_API_BASE"] ?? "https://smithers.sh",
        }),
      }

export const Workspace = S.Workspace("stax", {
  repository: "git+https://github.com/roninjin10/stax.git",
  cache: S.Cache({ directory: ".flows", ...remote }),
  runtime,
  packageManager,
  nodeModules: S.Npm.NodeModules({ packageJson, workspaces }),
  host: S.Host({ bins: ["node", "pnpm", "bun", "forge", "lake", "sh", "jj"] }),
})
