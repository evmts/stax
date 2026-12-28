import { describe, expect, it } from "bun:test"
import { sanitizeSafeAgentAction } from "./chat-channel.ts"

describe("open_simulator chat actions", () => {
  const action = {
    kind: "open_simulator" as const,
    to: `0x${"ab".repeat(20)}`,
    calldata: `0x${"ab".repeat(8_191)}`,
    valueEth: "0.25",
  }

  it("preserves the complete call at the calldata limit, including the hex prefix", () => {
    expect(action.calldata.length).toBe(16_384)
    expect(sanitizeSafeAgentAction(action)).toEqual(action)
  })

  it("omits the whole action if the calldata would be shortened", () => {
    expect(sanitizeSafeAgentAction({ ...action, calldata: action.calldata + "00" })).toBeUndefined()
  })

  it("does not truncate the destination or amount", () => {
    expect(sanitizeSafeAgentAction({ ...action, to: "a".repeat(65) })).toBeUndefined()
    expect(sanitizeSafeAgentAction({ ...action, valueEth: "1".repeat(33) })).toBeUndefined()
  })

  it("still accepts a request to open a blank simulator", () => {
    expect(sanitizeSafeAgentAction({ kind: "open_simulator" })).toEqual({ kind: "open_simulator" })
  })
})
