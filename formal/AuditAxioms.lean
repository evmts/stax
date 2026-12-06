import Lean
import StaxFormal

/-!
# Axiom audit

`lake env lean AuditAxioms.lean` walks every theorem in the `StaxFormal` namespace, collects
the axioms its proof depends on, and fails when any theorem depends on an axiom outside the
three standard ones below. `sorryAx` is not on the list, so a `sorry` anywhere in a proof
term fails this audit even if a text search misses it. `Lean.ofReduceBool` is not on the list
either, so `native_decide` is rejected.

The count covers every theorem constant in the namespace: the named theorems written in the
modules plus the lemmas the compiler derives for each structure and inductive type.

The last line it prints is machine-readable:

    stax-audit: theorem_constants=<n> modules=<m> disallowed_axioms=0
-/

open Lean Elab Command

private def allowedAxioms : List Name := [``propext, ``Classical.choice, ``Quot.sound]

elab "#stax_audit_axioms" : command => do
  let env ← getEnv
  let theorems := env.constants.fold (init := (#[] : Array Name)) fun acc name info =>
    match info with
    | .thmInfo _ =>
      let user := (privateToUserName? name).getD name
      if (`StaxFormal).isPrefixOf user && !user.isInternal then acc.push name else acc
    | _ => acc
  let mut offenders : Array (Name × Name) := #[]
  let mut modules : Array Name := #[]
  for thm in theorems do
    let user := (privateToUserName? thm).getD thm
    -- `StaxFormal.Wallet.approve_ok_inv` belongs to module `StaxFormal.Wallet`.
    let moduleName := match user.components with
      | root :: sub :: _ => root ++ sub
      | _ => user
    unless modules.contains moduleName do
      modules := modules.push moduleName
    for ax in (← Lean.collectAxioms thm) do
      unless allowedAxioms.contains ax do
        offenders := offenders.push (thm, ax)
  if theorems.isEmpty then
    throwError "stax-audit: found no theorems under StaxFormal. The audit would be vacuous."
  unless offenders.isEmpty do
    let lines := offenders.toList.map fun (thm, ax) => s!"  {thm} depends on {ax}"
    throwError "stax-audit: disallowed axioms\n{String.intercalate "\n" lines}"
  logInfo m!"stax-audit: theorem_constants={theorems.size} modules={modules.size} disallowed_axioms=0"

#stax_audit_axioms
