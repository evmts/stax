export interface ElectrobunConfig {
  readonly app: {
    readonly name: string
    readonly identifier: string
    readonly version: string
  }
  readonly build: {
    readonly bun: { readonly entrypoint: string }
    readonly views: {
      readonly host: {
        readonly entrypoint: string
      }
    }
  }
  readonly runtime: {
    readonly loopbackOnly: true
    readonly customSchemes: ReadonlyArray<string>
    readonly singleInstanceTokenHeader: string
  }
}

const config: ElectrobunConfig = {
  app: {
    name: "Stax",
    identifier: "sh.tevm.stax.desktop",
    version: "0.1.0",
  },
  build: {
    bun: {
      entrypoint: "src/bun/main.ts",
    },
    views: {
      host: {
        entrypoint: "../host/src/main.ts",
      },
    },
  },
  runtime: {
    loopbackOnly: true,
    customSchemes: ["stax"],
    singleInstanceTokenHeader: "x-stax-instance-token",
  },
}

export default config
