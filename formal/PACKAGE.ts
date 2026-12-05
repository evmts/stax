import { Smithers as S } from "@smthrs/targets"

export const Package = S.Package({
  targets: {
    build: S.Shell.Test({
      summary: "Compile all 6 Lean 4 proof modules and native stax-oracle binary with 0 sorrys and 0 warnings.",
      shell:
        "PATH=\"$HOME/.elan/bin:$PATH\" lake --dir formal build && PATH=\"$HOME/.elan/bin:$PATH\" lake --dir formal build stax-oracle && ! grep -rnw sorry formal/StaxFormal formal/StaxFormal.lean formal/Main.lean",
      data: [
        S.file("//formal/lakefile.toml"),
        S.file("//formal/lean-toolchain"),
        S.file("//formal/StaxFormal.lean"),
        S.file("//formal/Main.lean"),
        S.glob("//formal/StaxFormal/*.lean"),
      ],
      tools: [S.Host.bin("sh")],
      sandbox: "none",
      timeout: "10m",
    }),
  },
  meta: {
    dir: "formal",
    owner: "formal-verification",
  },
})
