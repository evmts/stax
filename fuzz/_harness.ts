// Shared deterministic fuzz harness for the Stax fuzz suite.
//
// Every fuzzer is seeded, so a failure reproduces exactly:
//
//   STAX_FUZZ_SEED=<seed printed by the failure> bun test fuzz/<file>
//
// STAX_FUZZ_SCALE multiplies every iteration count. CI uses 1 on pull requests
// and a larger value on the nightly schedule.

const DEFAULT_SEED = 0x57a8f022

export const FUZZ_SEED: number = (() => {
  const raw = process.env.STAX_FUZZ_SEED
  if (raw === undefined || raw === "") return DEFAULT_SEED
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`STAX_FUZZ_SEED must be a non-negative safe integer, got ${raw}`)
  }
  return parsed >>> 0
})()

export const FUZZ_SCALE: number = (() => {
  const raw = process.env.STAX_FUZZ_SCALE
  if (raw === undefined || raw === "") return 1
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`STAX_FUZZ_SCALE must be a positive number, got ${raw}`)
  }
  return parsed
})()

/** Scale a base iteration count by STAX_FUZZ_SCALE (never below 1). */
export function iterations(base: number): number {
  return Math.max(1, Math.floor(base * FUZZ_SCALE))
}

/** Mulberry32: small, fast, and good enough to drive structured fuzzing. */
export class Rng {
  private state: number

  constructor(seed: number) {
    this.state = seed >>> 0
  }

  /** An independent stream derived from this one, for a named sub-campaign. */
  fork(salt: number): Rng {
    return new Rng((this.nextU32() ^ Math.imul(salt + 1, 0x9e3779b1)) >>> 0)
  }

  nextU32(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return (t ^ (t >>> 14)) >>> 0
  }

  /** Uniform integer in [min, maxInclusive]. */
  int(min: number, maxInclusive: number): number {
    return min + (this.nextU32() % (maxInclusive - min + 1))
  }

  bool(probTrue = 0.5): boolean {
    return this.nextU32() / 0x1_0000_0000 < probTrue
  }

  pick<T>(items: ReadonlyArray<T>): T {
    if (items.length === 0) throw new Error("Rng.pick on an empty list")
    return items[this.nextU32() % items.length] as T
  }

  /** A random subset that keeps the original order. */
  subset<T>(items: ReadonlyArray<T>, probKeep = 0.5): Array<T> {
    return items.filter(() => this.bool(probKeep))
  }

  bytes(length: number): Uint8Array {
    const out = new Uint8Array(length)
    for (let i = 0; i < length; i++) out[i] = this.nextU32() & 0xff
    return out
  }

  hex(byteLength: number): `0x${string}` {
    let out = "0x"
    for (let i = 0; i < byteLength; i++) {
      out += (this.nextU32() & 0xff).toString(16).padStart(2, "0")
    }
    return out as `0x${string}`
  }

  bigint(maxBits: number): bigint {
    let v = 0n
    const words = Math.ceil(maxBits / 32)
    for (let i = 0; i < words; i++) v = (v << 32n) | BigInt(this.nextU32())
    return v & ((1n << BigInt(maxBits)) - 1n)
  }

  /** Printable ASCII plus a few hostile code points. */
  string(maxLength: number): string {
    const hostile = ["\u0000", "‮", "﻿", "%2e", "..", "/", "\\", "'", '"', "`", "${", "\n", "é", "𝔘"]
    const length = this.int(0, maxLength)
    let out = ""
    for (let i = 0; i < length; i++) {
      out += this.bool(0.12) ? this.pick(hostile) : String.fromCharCode(this.int(0x20, 0x7e))
    }
    return out
  }
}

/** Values that break naive numeric validation. */
export const HOSTILE_NUMBERS: ReadonlyArray<number> = [
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  -1,
  -0.5,
  0.5,
  1.5,
  Number.MAX_SAFE_INTEGER + 1,
  Number.MIN_SAFE_INTEGER - 1,
  2 ** 53,
  1e308,
]

/**
 * Tally of executed fuzz vectors. Each fuzzer prints one machine-readable line
 * so CI and the README quote measured counts, never estimates:
 *
 *   [stax-fuzz] <name> vectors=<n> seed=<seed>
 */
export class VectorCounter {
  private count = 0

  constructor(private readonly name: string) {}

  tick(n = 1): void {
    this.count += n
  }

  get total(): number {
    return this.count
  }

  report(): void {
    console.log(`[stax-fuzz] ${this.name} vectors=${this.count} seed=${FUZZ_SEED}`)
  }
}

/** Wrap one fuzz case so that a failure names the seed and the case index. */
export async function fuzzCase<T>(name: string, index: number, body: () => Promise<T> | T): Promise<T> {
  try {
    return await body()
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(`[${name}] case ${index} failed (STAX_FUZZ_SEED=${FUZZ_SEED}): ${detail}`, { cause: err })
  }
}
