import * as React from "react"
import { Link } from "@tanstack/react-router"
import { Settings2 } from "lucide-react"

import { Button } from "@workspace/ui/components/button"

import { PushNotificationsToggle } from "@/components/push-notifications-toggle"
import {
  useNotificationClearing,
  useNotifications,
} from "@/components/use-notifications"
import type { KilnNotification } from "@/lib/notifications"

const newestCreatedAt = (inbox: ReadonlyArray<KilnNotification>) =>
  inbox[0]?.createdAt

// Separate from the page, so every page's toolbar does not load it.
export const NotificationsToolbarActions = React.memo(
  function NotificationsToolbarActions() {
    const { data: through } = useNotifications(newestCreatedAt)
    const { clearThrough } = useNotificationClearing()
    return (
      <div className="flex shrink-0 items-center gap-2">
        <Button asChild variant="outline" size="sm">
          <Link to="/settings/notifications">
            <Settings2 />
            <span className="max-sm:sr-only">Settings</span>
          </Link>
        </Button>
        <PushNotificationsToggle />
        <Button
          variant="outline"
          size="sm"
          disabled={through === undefined}
          onClick={() => through !== undefined && clearThrough(through)}
        >
          Clear all
        </Button>
      </div>
    )
  }
)
