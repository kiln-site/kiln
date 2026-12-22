import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useHydrated } from "@tanstack/react-router"

import { showToast } from "@workspace/ui/components/sonner"

import {
  clearNotificationsMutationOptions,
  dismissNotificationMutationOptions,
  notificationsQueryOptions,
} from "@/lib/collections/notifications"
import type { KilnNotification } from "@/lib/notifications"

/**
 * What `select` makes of the inbox, which is newest first. Hearth never waits
 * for the inbox to render a page, so it reads as loading until the page has
 * hydrated, even when it arrived by then.
 */
export function useNotifications<T>(
  select: (inbox: ReadonlyArray<KilnNotification>) => T
): { data: T | undefined; isLoading: boolean; retry?: () => void } {
  const hydrated = useHydrated()
  const { data, isLoadingError, isPending, refetch } = useQuery({
    ...notificationsQueryOptions(),
    select,
  })
  return hydrated
    ? {
        data,
        isLoading: isPending,
        // The inbox couldn't be read, so nothing is known about it.
        ...(isLoadingError && { retry: () => void refetch() }),
      }
    : { data: undefined, isLoading: true }
}

const wholeInbox = (inbox: ReadonlyArray<KilnNotification>) => inbox
const noNotifications: ReadonlyArray<KilnNotification> = []

export function useNotificationInbox() {
  const {
    data = noNotifications,
    isLoading,
    retry,
  } = useNotifications(wholeInbox)
  return { isLoading, notifications: data, retry }
}

/** Says a change to the inbox failed. */
export function showNotificationFailure(action: string) {
  return (error: Error) =>
    showToast({
      message: `Could not ${action}: ${error.message}`,
      type: "error",
    })
}

/** Clearing one notification, or everything up to the newest one shown. */
export function useNotificationClearing() {
  const queryClient = useQueryClient()
  const { mutate: dismiss } = useMutation(
    dismissNotificationMutationOptions(
      queryClient,
      showNotificationFailure("clear the notification")
    )
  )
  const { mutate: clearThrough } = useMutation(
    clearNotificationsMutationOptions(
      queryClient,
      showNotificationFailure("clear notifications")
    )
  )
  return { clearThrough, dismiss }
}
