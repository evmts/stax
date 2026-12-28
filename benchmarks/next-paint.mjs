// Playwright serializes this function into each benchmark page. The animation
// callback runs before rendering. A following task includes that frame's work.
export function installPaintTimer(page = globalThis) {
  page.__staxNextPaint = () =>
    new Promise((resolve) => page.requestAnimationFrame(() => page.setTimeout(resolve, 0)))
}
