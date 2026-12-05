import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import { Effect, Layer } from "effect"
import { DeploymentConfig, DeploymentConfigFromEnv } from "./src/config.ts"

const state = Layer.unwrap(
  Effect.gen(function* () {
    return (yield* Alchemy.ALCHEMY_DEV) ? Alchemy.localState() : Cloudflare.state()
  }),
).pipe(Layer.orDie)

export default Alchemy.Stack(
  "stax-edge",
  { providers: Cloudflare.providers(), state },
  Effect.gen(function* () {
    const cfg = yield* DeploymentConfig

    const appArtifacts = yield* Cloudflare.R2.Bucket("AppArtifacts", {
      name: cfg.r2BucketName,
    })

    const edge = yield* Cloudflare.Worker("StaxEdge", {
      main: "./src/worker.ts",
      compatibility: { date: cfg.compatibilityDate },
      env: {
        PUBLIC_HOSTNAME: cfg.publicHostname,
        STAX_ENV: cfg.environment,
        SYNC_ROOM: Cloudflare.DurableObject("SyncRoom"),
        APP_ARTIFACTS: appArtifacts,
      },
    })

    return {
      url: edge.url,
      hostname: cfg.publicHostname,
      bucket: cfg.r2BucketName,
    }
  }).pipe(Effect.provide(DeploymentConfigFromEnv)),
)
