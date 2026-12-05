import { Config, Context, Effect, Layer, Option, Redacted } from "effect"

/**
 * Typed DeploymentConfig Effect Service enforcing `deploys-iac-private-layer`:
 * - Public non-sensitive metadata (stackName, publicHostname, r2BucketName, environment)
 *   lives safely in the public repository with defaults.
 * - Private Cloudflare identifiers (`accountId`, `zoneId`) are wrapped in `Redacted.Redacted<string>`
 *   and injected strictly from runtime environment or a private deployment layer, NEVER hardcoded.
 */
export interface DeploymentConfigShape {
  readonly stackName: string
  readonly environment: "dev" | "staging" | "production"
  readonly publicHostname: string
  readonly r2BucketName: string
  readonly compatibilityDate: string
  readonly accountId: Option.Option<Redacted.Redacted<string>>
  readonly zoneId: Option.Option<Redacted.Redacted<string>>
}

export class DeploymentConfig extends Context.Service<DeploymentConfig, DeploymentConfigShape>()(
  "@stax/infra/DeploymentConfig",
) {}

export const PublicDefaultDeploymentConfig: DeploymentConfigShape = {
  stackName: "stax-edge",
  environment: "dev",
  publicHostname: "stack.tevm.sh",
  r2BucketName: "stax-app-artifacts",
  compatibilityDate: "2026-10-01",
  accountId: Option.none(),
  zoneId: Option.none(),
}

export const DeploymentConfigFromEnv: Layer.Layer<DeploymentConfig> = Layer.effect(
  DeploymentConfig,
  Effect.gen(function* () {
    const stackName = yield* Config.String("STAX_STACK_NAME").pipe(Config.withDefault("stax-edge"))
    const rawEnv = yield* Config.String("STAX_ENV").pipe(Config.withDefault("dev"))
    const environment: DeploymentConfigShape["environment"] =
      rawEnv === "production" || rawEnv === "staging" ? rawEnv : "dev"
    const publicHostname = yield* Config.String("STAX_PUBLIC_HOSTNAME").pipe(
      Config.withDefault("stack.tevm.sh"),
    )
    const r2BucketName = yield* Config.String("STAX_R2_BUCKET_NAME").pipe(
      Config.withDefault("stax-app-artifacts"),
    )
    const accountId = yield* Config.option(Config.Redacted("CLOUDFLARE_ACCOUNT_ID"))
    const zoneId = yield* Config.option(Config.Redacted("CLOUDFLARE_ZONE_ID"))

    return {
      stackName,
      environment,
      publicHostname,
      r2BucketName,
      compatibilityDate: "2026-10-01",
      accountId,
      zoneId,
    }
  }).pipe(Effect.orDie),
)

export function makeDeploymentConfigLayer(
  overrides: Partial<DeploymentConfigShape>,
): Layer.Layer<DeploymentConfig> {
  return Layer.succeed(DeploymentConfig, {
    ...PublicDefaultDeploymentConfig,
    ...overrides,
  })
}
