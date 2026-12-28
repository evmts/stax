import { Smithers as S } from "@smthrs/targets"

export const Package = S.Package({
  targets: {
    test: S.Shell.Test({
      summary: "Run Foundry unit, fuzz and invariant suites for AppEntrypoint, StaxBillingVault and StaxDevContracts.",
      shell: "forge test --root contracts",
      data: [
        S.file("//contracts/foundry.toml"),
        S.glob("//contracts/src/*.sol"),
        S.glob("//contracts/test/*.sol"),
      ],
      tools: [S.Host.bin("forge")],
      sandbox: "none",
      timeout: "10m",
    }),
  },
  meta: {
    dir: "contracts",
    owner: "onchain-contracts",
  },
})
