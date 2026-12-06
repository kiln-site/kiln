// Counts down to reloading the page once Hearth has been updated: from the
// updater that updated it, or from any page whose realtime stream reaches the
// new Hearth. Once started it always ends in a reload.
export function createHearthUpdateReload() {
  let seconds: number | null = null
  let started = false
  // While the updater is open its footer shows the countdown instead.
  let toastHidden = false
  const listeners = new Set<() => void>()
  const notify = () => {
    for (const listener of listeners) listener()
  }

  return {
    getSnapshot: () => seconds,
    getToastHidden: () => toastHidden,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    setToastHidden: (hidden: boolean) => {
      if (toastHidden === hidden) return
      toastHidden = hidden
      notify()
    },
    start: () => {
      if (started) return
      started = true
      const reloadAt = Date.now() + 5_000
      const tick = () => {
        const remaining = Math.max(
          0,
          Math.ceil((reloadAt - Date.now()) / 1_000)
        )
        if (remaining === seconds) return
        seconds = remaining
        notify()
      }
      tick()
      window.setInterval(tick, 1_000)
    },
  }
}

export type HearthUpdateReloadStore = ReturnType<
  typeof createHearthUpdateReload
>

export const hearthUpdateReload = createHearthUpdateReload()
