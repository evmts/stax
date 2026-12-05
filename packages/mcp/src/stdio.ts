import { createInterface } from "node:readline"
import { createStaxMcpServer } from "./server.ts"

export async function runStdioServer(workspaceRoot = process.cwd()): Promise<void> {
  const server = createStaxMcpServer({ workspaceRoot })
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of lines) {
    if (!line.trim()) continue
    const reply = await server.handleJsonRpcLine(line, "agent")
    if (reply !== null) {
      process.stdout.write(`${reply}\n`)
    }
  }
}

if (import.meta.main) {
  await runStdioServer(process.cwd())
}
