// Exhaustive finite-state refinement check for the copy-on-write VFS (`vfs.ts`).
//
// Spec: a VFS is a flat file map plus saved flat maps. Layered model: base + overlay with
// tombstones, snapshots save the overlay, forks flatten into a new base. `explore` visits every
// reachable layered state to a fixpoint and checks flatten(layered(s, a)) === spec(flatten(s), a)
// on every transition (a forward simulation). Each transition is replayed on `makeCowVfs`.
//
// Bounds: 2 paths, 2 contents, 2 snapshots, 3 VFS instances at most. Production is replayed along
// one shortest trace per state, not all histories. Assumes sequential calls and that a snapshot
// handle returns only to the VFS that issued it.
import { describe, expect, it } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import { VfsError } from "@stax/core"
import { makeCowVfs, type VfsServiceShape, type VfsSnapshotId } from "./vfs.ts"

// One character per path: "-" absent or untouched, "x" tombstone, "0" empty file, "1" one byte.
interface State {
  readonly base: string
  readonly files: string
  readonly snaps: ReadonlyArray<string>
}
type World = ReadonlyArray<State>
type Op = "write0" | "write1" | "delete" | "snapshot" | "revert" | "badPath" | "fork"
/** `arg` is a path index, or a snapshot index for `revert`. */
type Action = readonly [op: Op, vfs: number, arg: number]
/** `undefined` means refused with no state change. */
type Step = (world: World, action: Action) => World | undefined

const PATHS = ["/a", "/d/b"]
const ALIASES = ["//a", "/d///b"]
const put = (s: string, i: number, c: string) => s.slice(0, i) + c + s.slice(i + 1)
const merge = (base: string, over: string) =>
  [...over].map((c, i) => (c === "-" ? base.charAt(i) : c === "x" ? "-" : c)).join("")
const flatten = (s: State): State => ({
  base: "",
  files: merge(s.base, s.files),
  snaps: s.snaps.map((o) => merge(s.base, o)),
})

const makeStep = (deleted: "-" | "x", fork: (s: State) => State): Step => (world, [op, vfs, arg]) => {
  const s = world[vfs]!
  const set = (next: Partial<State>) => world.map((v, i) => (i === vfs ? { ...v, ...next } : v))
  if (op === "write0" || op === "write1") return set({ files: put(s.files, arg, op.slice(-1)) })
  if (op === "delete") return set({ files: put(s.files, arg, deleted) })
  if (op === "snapshot") return set({ snaps: [...s.snaps, s.files] })
  if (op === "fork") return [...world, fork(s)]
  const saved = op === "revert" ? s.snaps[arg] : undefined
  return saved === undefined ? undefined : set({ files: saved })
}
const spec = makeStep("-", (s) => ({ ...s, snaps: [] }))
const rebase = (base: string): State => ({ base, files: "-".repeat(base.length), snaps: [] })
const layered = makeStep("x", (s) => rebase(merge(s.base, s.files)))

function explore(base: string, maxSnaps: number, maxVfs: number, step: Step, replay = false) {
  const queue: Array<{ world: World; trace: ReadonlyArray<Action> }> = [{ world: [rebase(base)], trace: [] }]
  const seen = new Set([JSON.stringify(queue[0]!.world)])
  let transitions = 0
  for (const { world, trace } of queue) {
    const actions = world.flatMap((s, v): Array<Action> => [
      ...[...base].flatMap((_, p): Array<Action> => [["write0", v, p], ["write1", v, p], ["delete", v, p]]),
      ...(s.snaps.length < maxSnaps ? [["snapshot", v, 0] as const] : []),
      // The last index is a handle that was never issued.
      ...[...s.snaps, ""].map((_, i) => ["revert", v, i] as const),
      ["badPath", v, 0],
      ...(world.length < maxVfs ? [["fork", v, 0] as const] : []),
    ])
    for (const action of actions) {
      transitions++
      const path = [...trace, action]
      const next = step(world, action)
      const want = spec(world.map(flatten), action)
      if (JSON.stringify(next?.map(flatten)) !== JSON.stringify(want)) return { counterexample: path, transitions, states: queue }
      if (replay) conform(base, path, want ?? world.map(flatten), want !== undefined)
      const key = JSON.stringify(next)
      if (next !== undefined && !seen.has(key)) {
        seen.add(key)
        queue.push({ world: next, trace: path })
      }
    }
  }
  return { counterexample: undefined, transitions, states: queue }
}

/** Success value, or `undefined` for a typed VfsError. Anything else fails the test. */
function run<A>(effect: Effect.Effect<A, VfsError>): { readonly value: A } | undefined {
  const exit = Effect.runSyncExit(effect)
  if (Exit.isSuccess(exit)) return { value: exit.value }
  const error = Cause.squash(exit.cause)
  if (error instanceof VfsError) return undefined
  throw error
}

function observe(vfs: VfsServiceShape, width: number): string {
  const read = (path: string) => {
    const bytes = run(vfs.readFile(path))?.value
    const cell = bytes === undefined ? "-" : bytes.length === 0 ? "0" : bytes.join() === "7" ? "1" : "?"
    bytes?.fill(99) // a reader may scribble on its copy
    return cell
  }
  const reads = [PATHS, ALIASES].map((names) => names.slice(0, width).map(read).join(""))
  return [...reads, ...(run(vfs.list())?.value ?? [])].join(" ")
}

/** Replays `trace` on a fresh production VFS, then compares the last verdict and all visible state. */
function conform(base: string, trace: ReadonlyArray<Action>, want: World, accepted: boolean): void {
  const files = [...base].flatMap((c, i) => (c === "-" ? [] : [[PATHS[i]!, Uint8Array.from(c === "1" ? [7] : [])] as const]))
  const live: Array<{ vfs: VfsServiceShape; snaps: Array<VfsSnapshotId> }> = [{ vfs: makeCowVfs(new Map(files)), snaps: [] }]
  let ok = true
  for (const [op, v, arg] of trace) {
    const { vfs, snaps } = live[v]!
    if (op === "write0" || op === "write1") {
      const bytes = Uint8Array.from(op === "write1" ? [7] : [])
      ok = run(vfs.writeFile(ALIASES[arg]!, bytes)) !== undefined
      bytes.fill(99) // the caller may reuse its buffer
    } else if (op === "delete") ok = run(vfs.deleteFile(ALIASES[arg]!)) !== undefined
    else if (op === "snapshot") snaps.push(run(vfs.snapshot())!.value)
    else if (op === "fork") live.push({ vfs: run(vfs.forkOverlay())!.value, snaps: [] })
    else if (op === "revert") ok = run(vfs.revert(snaps[arg] ?? { id: "never-issued", createdAtMs: 0 })) !== undefined
    else ok = [vfs.writeFile("a", new Uint8Array(1)), vfs.deleteFile("/d/../a")].some((e) => run(e) !== undefined)
  }
  const got = live.map(({ vfs }) => observe(vfs, base.length))
  const view = want.map((s) => [s.files, s.files, ...PATHS.filter((_, i) => (s.files[i] ?? "-") !== "-")].join(" "))
  expect({ base, trace, ok, got }).toEqual({ base, trace, ok: accepted, got: view })
}

const BASES = ["-", "0", "1"].flatMap((a) => ["-", "0", "1"].map((b) => a + b))

describe("VfsService exhaustive finite-state model", () => {
  it("layered design refines the flat spec for every base", () => {
    for (const base of BASES) {
      const { counterexample, states } = explore(base, 2, 1, layered)
      expect(counterexample).toBeUndefined()
      // Per path, a touched cell is untouched again only by revert: 4, then 4 + 3*3, then 4*4 + 3*3*3.
      expect(states.length).toBe(4 ** 2 + 13 ** 2 + 43 ** 2)
    }
  }, 30_000)

  it("makeCowVfs conforms on every transition for every base, two snapshots, and nested forks", () => {
    const runs = [...BASES.map((b) => [b, 1, 1] as const), ["1", 2, 1], ["1", 1, 2], ["1", 0, 3]] as const
    for (const [base, snaps, vfs] of runs) expect(explore(base, snaps, vfs, layered, true).counterexample).toBeUndefined()
  }, 30_000)

  it("negative control: invalid transitions yield shortest counterexamples", () => {
    const noTombstone = makeStep("-", (s) => rebase(merge(s.base, s.files)))
    expect(explore("1", 1, 1, noTombstone).counterexample).toEqual([["delete", 0, 0]])
    expect(explore("-", 1, 1, noTombstone).counterexample).toBeUndefined() // needs an inherited file
    const forkDropsOverlay = makeStep("x", (s) => rebase(s.base))
    expect(explore("-", 0, 2, forkDropsOverlay).counterexample).toEqual([["write0", 0, 0], ["fork", 0, 0]])
  })
})
