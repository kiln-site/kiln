/**
 * Resolves once the full stylesheet applies. It loads without holding up the
 * page (scripts/serve.mjs), and the styles in the HTML only cover what the
 * HTML draws, so anything drawn only in the browser waits for this.
 */
export async function stylesReady(): Promise<void> {
  if (typeof document === "undefined") return
  const pending = document.querySelectorAll(
    'link[rel="stylesheet"][media="print"]'
  )
  await Promise.all(
    Array.from(
      pending,
      (link) =>
        new Promise<void>((resolve) => {
          link.addEventListener("load", () => resolve(), { once: true })
          link.addEventListener("error", () => resolve(), { once: true })
        })
    )
  )
}

/** Loads a component drawn only in the browser, along with its styles. */
export async function withStyles<T>(load: () => Promise<T>): Promise<T> {
  const [loaded] = await Promise.all([load(), stylesReady()])
  return loaded
}
