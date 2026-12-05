import { Data } from "effect"

export class IntegrityMismatchError extends Data.TaggedError("IntegrityMismatchError")<{
  readonly path: string
  readonly expected: string
  readonly actual: string
}> {}

export class UnlistedResourceError extends Data.TaggedError("UnlistedResourceError")<{
  readonly path: string
  readonly appName: string
}> {}

export class SelfClaimMismatchError extends Data.TaggedError("SelfClaimMismatchError")<{
  readonly expectedAppName: string
  readonly actualAppName: string
  readonly expectedIntegrity?: string
  readonly actualIntegrity?: string
}> {}

export class CapabilityDeniedError extends Data.TaggedError("CapabilityDeniedError")<{
  readonly capability: string
  readonly reason: string
}> {}

export class PersonOnlyViolationError extends Data.TaggedError("PersonOnlyViolationError")<{
  readonly flow: string
  readonly trigger: "agent" | "user"
}> {}

export class SimulationRequiredError extends Data.TaggedError("SimulationRequiredError")<{
  readonly reason: string
  readonly txHash?: string
}> {}

export class NodeReadError extends Data.TaggedError("NodeReadError")<{
  readonly method: string
  readonly reason: string
}> {}

export class VfsError extends Data.TaggedError("VfsError")<{
  readonly path: string
  readonly reason: string
}> {}

export class SyncFencingError extends Data.TaggedError("SyncFencingError")<{
  readonly expectedGeneration: number
  readonly actualGeneration: number
  readonly expectedCursor: number
  readonly actualCursor: number
  readonly reason: string
}> {}

export class JournalIntegrityError extends Data.TaggedError("JournalIntegrityError")<{
  readonly seq: number
  readonly reason: string
}> {}

export class InvalidSchemaError extends Data.TaggedError("InvalidSchemaError")<{
  readonly entity: string
  readonly reason: string
}> {}

export type StaxError =
  | IntegrityMismatchError
  | UnlistedResourceError
  | SelfClaimMismatchError
  | CapabilityDeniedError
  | PersonOnlyViolationError
  | SimulationRequiredError
  | NodeReadError
  | VfsError
  | SyncFencingError
  | JournalIntegrityError
  | InvalidSchemaError
