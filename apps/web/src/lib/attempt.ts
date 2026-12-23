// Result.try and Effect.tryPromise with a fallback, for components kiln.site
// also loads as it opens (apps/marketing/light-first-load.ts), where Effect is
// more code than the rest of the page. Only for browser features that may be
// missing or refused, like storage and the clipboard. Elsewhere, use Effect,
// which keeps an error's type and reports it.

export function attempt<T>(run: () => T, fallback: () => T): T {
  // oxlint-disable-next-line kiln/effect-recovery -- see above
  try {
    return run()
  } catch {
    return fallback()
  }
}

export async function attemptPromise<T>(
  run: () => Promise<T>,
  fallback: () => T
): Promise<T> {
  // oxlint-disable-next-line kiln/effect-recovery -- see above
  try {
    return await run()
  } catch {
    return fallback()
  }
}
