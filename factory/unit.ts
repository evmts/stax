export interface UnitDef {
  readonly id: string
  readonly owner: string
  readonly owns: ReadonlyArray<string>
  readonly deps?: ReadonlyArray<string>
  readonly tier?: "sol" | "opus" | "fable"
}

export interface Unit {
  readonly id: string
  readonly owner: string
  readonly owns: ReadonlyArray<string>
  readonly deps: ReadonlyArray<string>
  readonly tier: "sol" | "opus" | "fable"
}

export const unit = (def: UnitDef): Unit => ({
  id: def.id,
  owner: def.owner,
  owns: def.owns,
  deps: def.deps ?? [],
  tier: def.tier ?? "sol",
})
