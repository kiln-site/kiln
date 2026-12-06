import * as React from "react"

import { dismissToast, showToast } from "@workspace/ui/components/sonner"

import { hearthUpdateReload as store } from "@/lib/hearth-update-reload"

const reloadToastId = "hearth-update-reload"

/**
 * Reloads the page once Hearth has been updated, after a short countdown in a
 * toast, so no page keeps running code from the Hearth it replaced. Mounted
 * once for every signed-in page.
 */
export const HearthUpdateReloadNotice = React.memo(
  function HearthUpdateReloadNotice() {
    const seconds = useReloadSeconds()
    const hidden = React.useSyncExternalStore(
      store.subscribe,
      store.getToastHidden,
      store.getToastHidden
    )

    React.useEffect(() => {
      if (seconds === 0) window.location.reload()
    }, [seconds])

    React.useEffect(() => {
      if (seconds === null) return
      if (hidden) {
        dismissToast(reloadToastId)
        return
      }
      showToast({
        id: reloadToastId,
        type: "success",
        message: "Kiln has been updated",
        description:
          seconds === 0
            ? "Reload to finish updating."
            : `Reloading in ${seconds}…`,
        duration: Infinity,
        dismissible: false,
        closeButton: false,
        action: {
          label: "Reload now",
          onClick: (event) => {
            // Keep the toast if an unsaved-work prompt cancels the reload.
            event.preventDefault()
            window.location.reload()
          },
        },
      })
    }, [hidden, seconds])

    return null
  }
)

/**
 * Starts the reload countdown once the Hearth this page runs on has been
 * updated (`ready`), and hides its toast while the updater's footer
 * (`footerShown`) shows the countdown itself.
 */
export function useHearthUpdateReload(
  ready: boolean,
  footerShown: boolean
): void {
  React.useEffect(() => {
    if (ready) store.start()
  }, [ready])

  React.useEffect(() => {
    store.setToastHidden(footerShown)
    return () => store.setToastHidden(false)
  }, [footerShown])
}

export function HearthReloadCountdown() {
  const seconds = useReloadSeconds()
  if (seconds === null || seconds === 0) return null
  return (
    <span aria-live="polite" className="shrink-0 tabular-nums">
      Reloading in {seconds}…
    </span>
  )
}

function useReloadSeconds() {
  return React.useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot
  )
}
