import { Smithers as S } from "@smthrs/targets"

export const Package = S.Package({
  targets: {
    build: S.Shell.Test({
      summary: "Compile all 10 Lean 4 proof modules and native stax-oracle binary with 0 sorrys and 0 warnings, then audit every theorem's axioms.",
      shell:
        "PATH=\"$HOME/.elan/bin:$PATH\" lake --dir formal build && PATH=\"$HOME/.elan/bin:$PATH\" lake --dir formal build stax-oracle && ! grep -rnw sorry formal/StaxFormal formal/StaxFormal.lean formal/Main.lean && (cd formal && PATH=\"$HOME/.elan/bin:$PATH\" lake env lean AuditAxioms.lean)",
      data: [
        S.file("//formal/lakefile.toml"),
        S.file("//formal/lean-toolchain"),
        S.file("//formal/StaxFormal.lean"),
        S.file("//formal/Main.lean"),
        S.file("//formal/AuditAxioms.lean"),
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
