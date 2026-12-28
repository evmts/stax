import { createStaxMcpServer } from "./server.ts"

// U+2028 and U+2029 are valid JSON string characters. Unlike readline,
// split only at CR and LF, preserving UTF-8 characters split across reads.
async function* stdioLines(): AsyncGenerator<string> {
  let partial = ""
  for await (const chunk of process.stdin.setEncoding("utf8")) {
    const lines = String(chunk).split(/\r\n?|\n/)
    lines[0] = partial + lines[0]
    partial = lines.pop()!
    yield* lines
  }
  if (partial) yield partial
}

export async function runStdioServer(workspaceRoot = process.cwd()): Promise<void> {
  const server = createStaxMcpServer({ workspaceRoot })
  for await (const line of stdioLines()) {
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
