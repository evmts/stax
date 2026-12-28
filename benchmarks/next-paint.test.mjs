import assert from "node:assert/strict"
import test from "node:test"
import { installPaintTimer } from "./next-paint.mjs"

test("the interaction timer includes rendering after animation callbacks", async () => {
  const frame = []
  const tasks = []
  const page = {
    requestAnimationFrame: (callback) => frame.push(callback),
    setTimeout: (callback) => tasks.push(callback),
  }
  installPaintTimer(page)
  let elapsed = 0
  const measured = page.__staxNextPaint().then(() => elapsed)
  frame.shift()()
  await Promise.resolve()
  elapsed += 200 // Simulated style, layout and paint before the next task.
  for (const task of tasks) task()
  assert.equal(await measured, 200)
})
