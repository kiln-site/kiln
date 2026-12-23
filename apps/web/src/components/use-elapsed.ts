import * as React from "react"

/**
 * Whether the component has been mounted this long: for holding back what
 * would only flash when the wait it tells about is short.
 */
export function useElapsed(milliseconds: number) {
  const [elapsed, setElapsed] = React.useState(milliseconds === 0)
  React.useEffect(() => {
    if (milliseconds === 0) return
    const timer = window.setTimeout(() => setElapsed(true), milliseconds)
    return () => window.clearTimeout(timer)
  }, [milliseconds])
  return elapsed
}
