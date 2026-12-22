import { BellRing } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"

import { recoverPromise } from "@/effect/promise"
import { showPushFailure, subscribeThisDevice } from "@/lib/push-subscription"

/** What PushNotificationsPrompt asks. */
export function PushNotificationsDialog({
  onClose,
  open,
}: {
  onClose: () => void
  open: boolean
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <span className="mb-2 grid size-10 place-items-center rounded-lg border border-primary/30 bg-primary/10 text-primary">
            <BellRing className="size-5" aria-hidden />
          </span>
          <DialogTitle>Get notified on this device?</DialogTitle>
          <DialogDescription>
            Kiln can tell you about invitations, Kiln updates, and disk
            warnings, even when the app is closed. You can change this anytime
            on the Notifications page.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Not now
          </Button>
          <Button
            onClick={() => {
              // Safari asks only from within the tap itself.
              const permission = Notification.requestPermission()
              onClose()
              void recoverPromise(
                () => subscribeThisDevice(permission),
                (error) => showPushFailure("turn on notifications", error)
              )
            }}
          >
            Turn on notifications
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
