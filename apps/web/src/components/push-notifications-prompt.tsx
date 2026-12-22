import * as React from "react"
import { Result } from "effect"

import { forkPromise } from "@/effect/promise"
import { isInstalledApp, pushSupported } from "@/lib/push-subscription"

// Set once the prompt was answered either way, so each device asks once.
const promptedKey = "kiln:push-prompted"

// Lets the app settle after sign-in before asking.
const promptDelayMs = 1_500

/**
 * Asks once, in Kiln installed as an app, whether to turn on push
 * notifications, since otherwise nothing says the app can send them. "Turn
 * on" goes straight to the browser's own permission prompt. Push stays on
 * the Notifications page for anyone who says not now.
 */
export const PushNotificationsPrompt = React.memo(
  function PushNotificationsPrompt() {
    const [open, setOpen] = React.useState(false)
    // Most visits never ask, so only one that does downloads the dialog.
    const [Dialog, setDialog] = React.useState<
      | typeof import("@/components/push-notifications-dialog").PushNotificationsDialog
      | null
    >(null)

    React.useEffect(() => {
      if (
        !isInstalledApp() ||
        !pushSupported() ||
        Notification.permission !== "default" ||
        Result.getOrElse(
          Result.try(() => localStorage.getItem(promptedKey) !== null),
          () => true
        )
      )
        return
      const ask = async () => {
        const { PushNotificationsDialog } =
          await import("@/components/push-notifications-dialog")
        setDialog(() => PushNotificationsDialog)
        setOpen(true)
      }
      const timer = setTimeout(() => forkPromise(ask), promptDelayMs)
      return () => clearTimeout(timer)
    }, [])

    const close = () => {
      setOpen(false)
      Result.try(() => localStorage.setItem(promptedKey, String(Date.now())))
    }

    return Dialog ? <Dialog open={open} onClose={close} /> : null
  }
)
