declare global {
  interface Window {
    // Umami's tracker, when the site loads it (KILN_WEB_ANALYTICS_URL).
    umami?: { track: (event: string, data?: Record<string, string>) => void }
  }
}

/** Counts something people did, in the site's cookieless analytics. */
export function track(event: string, data?: Record<string, string>) {
  window.umami?.track(event, data)
}

let demoReady = false

/**
 * Reports how long the home page's console took to work, which web vitals
 * miss: it's in the page's HTML, so it's painted before it can be used. Only
 * for a visit that opened on the home page, and in ranges, as Umami counts
 * values rather than averaging them.
 */
export function trackDemoReady() {
  if (demoReady) return
  demoReady = true
  const [navigation] = performance.getEntriesByType("navigation")
  if (
    document.visibilityState === "hidden" ||
    !navigation ||
    new URL(navigation.name).pathname !== window.location.pathname
  )
    return
  const seconds = performance.now() / 1_000
  const time =
    seconds < 0.5
      ? "under 0.5s"
      : seconds < 1
        ? "0.5-1s"
        : seconds < 2
          ? "1-2s"
          : seconds < 4
            ? "2-4s"
            : "over 4s"
  const send = () => track("Console demo ready", { time })
  // The tracker can still be on its way.
  if (document.readyState === "complete") send()
  else window.addEventListener("load", send, { once: true })
}
