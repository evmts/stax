/**
 * Conformance certificate: every answer the compiled Lean oracle gives for every session of up to
 * `depth` actions, stored as a finite transition table and bound to the Lean sources that produced it.
 */
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { brotliCompressSync, brotliDecompressSync, constants } from "node:zlib"
import {
  ACTIONS, DISABLED, GENESIS, REFUSALS, concretize, refusalCode,
  type Action, type Concrete, type Op, type Pay, type SpecEvent, type SpecRefusal, type SpecState,
} from "./model.ts"

const PINNED = ["lean-toolchain", "lakefile.toml", "Main.lean", "StaxFormal/SyncJournal.lean"]

export interface Certificate {
  readonly format: 1
  readonly depth: number
  readonly pins: Readonly<Record<string, string>>
  readonly actions: ReadonlyArray<Action>
  readonly states: ReadonlyArray<SpecState>
  /** `edges[s][a]`, present for every state first reached before `depth`. */
  readonly edges: ReadonlyArray<ReadonlyArray<number>>
}

export class CertificateError extends Error {}

const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex")

export function pinSources(formalDir: string): Record<string, string> {
  return Object.fromEntries(PINNED.map((f) => [f, sha256(readFileSync(join(formalDir, f)))]))
}

/** Runs newline-delimited `sync` commands and returns one answer per command. */
export type Oracle = (commands: ReadonlyArray<string>) => ReadonlyArray<string>

function toCommand(c: Concrete): string {
  switch (c.kind) {
    case "append":
      return `append\t${c.cursor}\t${c.generation}\t${c.block}\t${c.op}\t${c.pay}`
    case "rollback":
      return `rollback\t${c.cursor}`
    case "intent":
      return `intent\t${c.id}\t${c.id}`
  }
}

/** Parses Lean's `state` line. Block names are the only column Lean does not print per event. */
function parseState(line: string, blocks: ReadonlyMap<number, string>): SpecState {
  const [tag, cursor, generation, head, count, pending, payloads, ids] = line.split("\t")
  if (tag !== "ok" || head === undefined) throw new CertificateError(`unexpected oracle state line: ${line}`)
  const events = (payloads ? payloads.split(",") : []).map((entry): SpecEvent => {
    const [c, op, pay] = entry.split(":")
    return { cursor: Number(c), op: op as Op, pay: pay as Pay, block: blocks.get(Number(c)) ?? "?" }
  })
  const intents = ids ? ids.split(",") : []
  if (events.length !== Number(count) || intents.length !== Number(pending)) {
    throw new CertificateError(`oracle counts disagree with its lists: ${line}`)
  }
  // Lean prints the head hash, so the locally tracked block of the newest event is cross-checked.
  if (events.length > 0 && events.at(-1)?.block !== head) {
    throw new CertificateError(`tracked block differs from Lean head: ${line}`)
  }
  return { cursor: Number(cursor), generation: Number(generation), head, events, intents }
}

export interface GenerateStats { readonly oracleCommands: number }

export function generate(
  oracle: Oracle,
  depth: number,
  pins: Record<string, string>,
): { readonly cert: Certificate; readonly stats: GenerateStats } {
  const start: SpecState = { cursor: 0, generation: 1, head: GENESIS, events: [], intents: [] }
  const states: Array<SpecState> = [start]
  const paths: Array<ReadonlyArray<string>> = [[]]
  const index = new Map([[JSON.stringify(start), 0]])
  const edges: Array<Array<number>> = []
  let oracleCommands = 0
  let from = 0
  for (let layer = 0; layer < depth; layer++) {
    const to = states.length
    const commands: Array<string> = []
    const probes: Array<{ s: number; a: number; c: Concrete; at: number }> = []
    for (let s = from; s < to; s++) {
      edges.push(ACTIONS.map(() => DISABLED))
      ACTIONS.forEach((action, a) => {
        const c = concretize(states[s]!, action)
        if (c === undefined) return
        commands.push(`reset\t${GENESIS}`, ...paths[s]!, toCommand(c), "state")
        probes.push({ s, a, c, at: commands.length - 2 })
      })
    }
    const answers = oracle(commands)
    oracleCommands += commands.length
    if (answers.length !== commands.length) throw new CertificateError("oracle answer count mismatch")
    for (const { s, a, c, at } of probes) {
      const verdict = answers[at]!.split("\t")[0]!
      const before = states[s]!
      if (verdict.startsWith("err:")) {
        const refusal = verdict.slice(4) as SpecRefusal
        if (!REFUSALS.includes(refusal)) throw new CertificateError(`unknown oracle refusal: ${verdict}`)
        edges[s]![a] = refusalCode(refusal)
        continue
      }
      const blocks = new Map(before.events.map((e) => [e.cursor, e.block]))
      if (c.kind === "append" && !before.events.some((e) => e.op === c.op)) blocks.set(c.cursor, c.block)
      const after = parseState(answers[at + 1]!, blocks)
      const key = JSON.stringify(after)
      let id = index.get(key)
      if (id === undefined) {
        id = states.length
        index.set(key, id)
        states.push(after)
        paths.push([...paths[s]!, commands[at]!])
      }
      edges[s]![a] = id
    }
    from = to
  }
  return { cert: { format: 1, depth, pins, actions: ACTIONS, states, edges }, stats: { oracleCommands } }
}

/** On-disk columns. Equal event and intent lists are stored once, and cursor and head are implied. */
interface Packed {
  readonly format: 1
  readonly depth: number
  readonly pins: Readonly<Record<string, string>>
  readonly actions: ReadonlyArray<Action>
  readonly eventLists: ReadonlyArray<ReadonlyArray<SpecEvent>>
  readonly intentLists: ReadonlyArray<ReadonlyArray<string>>
  readonly generations: ReadonlyArray<number>
  readonly events: ReadonlyArray<number>
  readonly intents: ReadonlyArray<number>
  /** Per state: a refusal code as is, `s` for no change, `n` for the next unseen state, else `=id`. */
  readonly edges: ReadonlyArray<string>
}

const stateOf = (events: ReadonlyArray<SpecEvent>, intents: ReadonlyArray<string>, generation: number): SpecState => ({
  cursor: events.at(-1)?.cursor ?? 0, generation, head: events.at(-1)?.block ?? GENESIS, events, intents,
})

function pack(cert: Certificate): Packed {
  const intern = <T>(values: ReadonlyArray<T>): { readonly table: Array<T>; readonly ids: Array<number> } => {
    const seen = new Map<string, number>()
    const table: Array<T> = []
    const ids = values.map((v) => {
      const key = JSON.stringify(v)
      const known = seen.get(key)
      if (known !== undefined) return known
      seen.set(key, table.length)
      return table.push(v) - 1
    })
    return { table, ids }
  }
  const events = intern(cert.states.map((s) => s.events))
  const intents = intern(cert.states.map((s) => s.intents))
  let last = 0
  const edges = cert.edges.map((row, s) => row.map((code) => {
    if (code < 0) return String(code)
    if (code === s) return "s"
    if (code !== last + 1) return `=${code}`
    last = code
    return "n"
  }).join(" "))
  return {
    format: 1, depth: cert.depth, pins: cert.pins, actions: cert.actions,
    eventLists: events.table, intentLists: intents.table,
    generations: cert.states.map((s) => s.generation), events: events.ids, intents: intents.ids, edges,
  }
}

function unpack(p: Packed): Certificate {
  let last = 0
  return {
    format: 1, depth: p.depth, pins: p.pins, actions: p.actions,
    states: p.generations.map((g, i) => stateOf(p.eventLists[p.events[i]!]!, p.intentLists[p.intents[i]!]!, g)),
    edges: p.edges.map((row, s) => row.split(" ").map((t) =>
      t === "s" ? s : t === "n" ? ++last : t.startsWith("=") ? Number(t.slice(1)) : Number(t),
    )),
  }
}

/** Text file: one line with the SHA-256 of the packed JSON, then base64 of its brotli stream. */
export function encode(cert: Certificate): string {
  const packed = pack(cert)
  // Lean's cursor and head are only implied on disk, so prove that nothing was lost.
  if (JSON.stringify(unpack(packed)) !== JSON.stringify(cert)) throw new CertificateError("certificate does not round-trip")
  const json = JSON.stringify(packed)
  const body = brotliCompressSync(json, {
    params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24 },
  }).toString("base64")
  return `${sha256(json)}\n${(body.match(/.{1,120}/g) ?? []).join("\n")}\n`
}

export function decode(text: string, expectedPins: Readonly<Record<string, string>>): Certificate {
  const [digest, ...body] = text.split("\n")
  let json: string
  try {
    json = brotliDecompressSync(Buffer.from(body.join(""), "base64")).toString("utf8")
  } catch (err) {
    throw new CertificateError(`certificate is corrupt: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (sha256(json) !== digest) throw new CertificateError("certificate digest mismatch")
  const packed = JSON.parse(json) as Packed
  if (packed.format !== 1) throw new CertificateError(`unsupported certificate format ${String(packed.format)}`)
  for (const file of PINNED) {
    if (packed.pins[file] !== expectedPins[file]) {
      throw new CertificateError(`certificate is stale: ${file} changed since Lean produced it. Regenerate it.`)
    }
  }
  if (JSON.stringify(packed.actions) !== JSON.stringify(ACTIONS)) {
    throw new CertificateError("certificate is stale: action alphabet changed. Regenerate it.")
  }
  return unpack(packed)
}
