import { Smithers as S } from "@smthrs/targets"

export const Package = S.Package({
  targets: {
    build: S.Shell.Test({
      summary: "Compile all Lean 4 proof modules in formal/ with 0 sorrys.",
      shell: "PATH=\"$HOME/.elan/bin:$PATH\" lake --dir formal build && ! grep -rnw sorry formal/StaxFormal formal/StaxFormal.lean",
      data: [
        S.file("//formal/lakefile.toml"),
        S.file("//formal/lean-toolchain"),
        S.file("//formal/StaxFormal.lean"),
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
