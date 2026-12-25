/**
 * Walks the product of (certificate state, implementation state) breadth first. The first mismatch
 * found is therefore a shortest failing session. Pure: no Lean, no SQLite, no file access.
 */
import { DISABLED, concretize, refusalOf, showAction, type Action, type Concrete, type SpecRefusal, type SpecState } from "./model.ts"
import type { Certificate } from "./certificate.ts"

export interface Observation {
  readonly cursor: number
  readonly generation: number
  readonly head: string
  readonly events: ReadonlyArray<string>
  readonly intents: ReadonlyArray<string>
  readonly projection: Readonly<Record<string, unknown>>
}

export type Outcome = { readonly ok: true } | { readonly ok: false; readonly error: string }

export interface Session {
  apply(c: Concrete): Outcome
  observe(): Observation
  /** Complete persistent state. Sessions with equal fingerprints must behave identically. */
  fingerprint(): string
  /** Puts back the state a fingerprint describes. Without it, sessions are replayed from empty. */
  restore?(fingerprint: string): void
  close(): void
}

export interface Adapter {
  open(): Session
  /** Projection the implementation must show for exactly these journaled events. */
  project(state: SpecState): Readonly<Record<string, unknown>>
  /** Typed errors that count as the given Lean refusal. */
  readonly refusals: Readonly<Record<SpecRefusal, ReadonlyArray<string>>>
  /** Reviewed, named differences from Lean. A waiver that never fires fails the run. */
  readonly waivers: ReadonlyArray<Waiver>
}

export interface Waiver {
  readonly id: string
  readonly why: string
  readonly matches: (action: Action, before: SpecState, outcome: Outcome) => boolean
}

export interface Counterexample {
  readonly steps: ReadonlyArray<string>
  readonly problem: string
}

export interface Report {
  readonly verdict: "conforms" | "diverges" | "unused-waiver"
  readonly depth: number
  readonly productStates: number
  readonly transitions: number
  /**
   * Action sequences the merged walk stands for. A lower bound: sequences that return to an already
   * visited state are counted up to that state and not beyond it.
   */
  readonly sessionsCovered: number
  readonly waived: Readonly<Record<string, number>>
  readonly counterexample?: Counterexample
}

export interface ExploreOptions {
  readonly depth?: number
  /** `false` disables merging of equal fingerprints. Slower, and must give the same verdict. */
  readonly merge?: boolean
  /** `true` rebuilds every state by replaying its session from empty instead of restoring rows. */
  readonly replay?: boolean
}

interface Node {
  readonly spec: number
  readonly state: string
  readonly path: ReadonlyArray<number>
  sessions: number
}

const canonical = (o: Readonly<Record<string, unknown>>): string =>
  JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k]]))

function difference(spec: SpecState, projection: Readonly<Record<string, unknown>>, seen: Observation): string | undefined {
  const pairs: ReadonlyArray<readonly [string, string, string]> = [
    ["cursor", String(spec.cursor), String(seen.cursor)],
    ["generation", String(spec.generation), String(seen.generation)],
    ["head", spec.head, seen.head],
    ["events", spec.events.map((e) => `${e.cursor}:${e.op}:${e.pay}@${e.block}`).join(" "), seen.events.join(" ")],
    ["pending intents", [...spec.intents].sort().join(" "), [...seen.intents].sort().join(" ")],
    ["projection", canonical(projection), canonical(seen.projection)],
  ]
  const bad = pairs.filter(([, want, got]) => want !== got)
  return bad.length === 0 ? undefined : bad.map(([k, want, got]) => `${k}: Lean ${want || "(none)"}, implementation ${got || "(none)"}`).join("; ")
}

export function explore(cert: Certificate, adapter: Adapter, options: ExploreOptions = {}): Report {
  const depth = options.depth ?? cert.depth
  if (depth > cert.depth) throw new RangeError(`certificate only covers depth ${cert.depth}`)
  const merge = options.merge ?? true
  const replay = options.replay ?? false
  const waived: Record<string, number> = Object.fromEntries(adapter.waivers.map((w) => [w.id, 0]))
  let transitions = 0
  let productStates = 1
  let sessionsCovered = 0

  const concrete = (spec: number, a: number): Concrete => {
    const c = concretize(cert.states[spec]!, cert.actions[a]!)
    if (c === undefined) throw new Error("certificate enables an action that has no concrete form")
    return c
  }
  const reopen = (node: Node): Session => {
    const session = adapter.open()
    let spec = 0
    for (const a of node.path) {
      session.apply(concrete(spec, a))
      const next = cert.edges[spec]![a]!
      if (next >= 0) spec = next
    }
    return session
  }
  const fail = (node: Node, a: number | undefined, problem: string): Report => {
    const steps: Array<string> = []
    let spec = 0
    for (const step of a === undefined ? node.path : [...node.path, a]) {
      steps.push(showAction(cert.states[spec]!, cert.actions[step]!))
      const next = cert.edges[spec]![step]!
      if (next >= 0) spec = next
    }
    return {
      verdict: "diverges", depth, productStates, transitions, sessionsCovered, waived,
      counterexample: { steps, problem },
    }
  }

  let session = adapter.open()
  const empty = session.fingerprint()
  const genesis = difference(cert.states[0]!, adapter.project(cert.states[0]!), session.observe())
  let frontier = new Map<string, Node>([[`0|${empty}`, { spec: 0, state: empty, path: [], sessions: 1 }]])
  if (genesis !== undefined) return fail({ spec: 0, state: empty, path: [], sessions: 1 }, undefined, genesis)
  const visited = new Set(frontier.keys())
  const enter = (node: Node): void => {
    if (!replay && session.restore !== undefined) session.restore(node.state)
    else {
      session.close()
      session = reopen(node)
    }
    if (session.fingerprint() !== node.state) throw new Error("session could not be rebuilt deterministically")
  }

  for (let layer = 0; layer < depth; layer++) {
    const nextFrontier = new Map<string, Node>()
    for (const node of frontier.values()) {
      const spec = cert.states[node.spec]!
      const base = node.state
      enter(node)
      for (let a = 0; a < cert.actions.length; a++) {
        const code = cert.edges[node.spec]![a]!
        if (code === DISABLED) continue
        const action = cert.actions[a]!
        const outcome = session.apply(concrete(node.spec, a))
        transitions += 1
        sessionsCovered += node.sessions
        const after = session.fingerprint()
        const changed = after !== base
        const refusal = refusalOf(code)

        if (!outcome.ok && changed) return fail(node, a, `refused with ${outcome.error} but changed persistent state`)

        let problem: string | undefined
        if (refusal !== undefined) {
          if (outcome.ok) problem = `Lean refuses with ${refusal}, implementation accepts`
          else if (!adapter.refusals[refusal].includes(outcome.error)) {
            problem = `Lean refuses with ${refusal}, implementation refuses with ${outcome.error}`
          }
        } else if (!outcome.ok) {
          problem = `Lean accepts, implementation refuses with ${outcome.error}`
        } else {
          const want = cert.states[code]!
          problem = difference(want, adapter.project(want), session.observe())
        }

        if (problem !== undefined) {
          // A waiver may only excuse an implementation that left its state untouched.
          const waiver = changed ? undefined : adapter.waivers.find((w) => w.matches(action, spec, outcome))
          if (waiver === undefined) return fail(node, a, problem)
          waived[waiver.id]! += 1
        } else if (outcome.ok) {
          const key = `${code}|${after}`
          const path = [...node.path, a]
          if (!merge) nextFrontier.set(path.join("."), { spec: code, state: after, path, sessions: node.sessions })
          else {
            const queued = nextFrontier.get(key)
            if (queued !== undefined) queued.sessions += node.sessions
            else if (!visited.has(key)) {
              visited.add(key)
              nextFrontier.set(key, { spec: code, state: after, path, sessions: node.sessions })
            }
          }
        }
        if (changed) enter(node)
      }
    }
    productStates += nextFrontier.size
    frontier = nextFrontier
  }
  session.close()
  const unused = Object.values(waived).some((n) => n === 0)
  return { verdict: unused ? "unused-waiver" : "conforms", depth, productStates, transitions, sessionsCovered, waived }
}
