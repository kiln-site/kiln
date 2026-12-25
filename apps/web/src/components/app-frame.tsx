import { AccountStatusSync } from "@/components/account-status-sync"
import * as React from "react"
import { useSuspenseQuery } from "@tanstack/react-query"
import { useRouter } from "@tanstack/react-router"

import {
  SidebarInset,
  SidebarProvider,
  useSidebar,
} from "@workspace/ui/components/sidebar"

import { AppRouteContent } from "@/components/app-route-content"
import { AppSidebar } from "@/components/app-sidebar"
import { DeferredDownloads } from "@/components/deferred-parts"
import { HearthUpdateReloadNotice } from "@/components/hearth-update-reload"
import { InfraUpdateDialogProvider } from "@/components/infra-update-dialog-provider"
import { NotificationsProvider } from "@/components/notifications"
import { PanelFooter } from "@/components/panel-footer"
import { PushNotificationsPrompt } from "@/components/push-notifications-prompt"
import { RealtimeSync } from "@/components/realtime-sync"
import { RecoveryCodeToast } from "@/components/recovery-code/recovery-code-toast"
import { RelayConnectionToastMonitor } from "@/components/relay-connection-toast"
import { ResourceMigrationToasts } from "@/components/resource-migration-toasts"
import { applyAppearance, saveAppearanceCache } from "@/lib/appearance"
import type { AppearancePreferences } from "@/lib/appearance"
import { uiPreferencesQueryOptions } from "@/lib/query-options"
import type { UiPreferences } from "@/lib/query-options"

// A development stack's data is disposable, so it doesn't ask for its recovery
// code to be saved, built or not, unless the reminder itself is being worked on.
const remindsOfRecoveryCode = import.meta.env.VITE_RECOVERY_CODE_REMINDER
  ? import.meta.env.VITE_RECOVERY_CODE_REMINDER === "true"
  : !import.meta.env.DEV

function selectAppFramePreferences(preferences: UiPreferences) {
  return {
    appearance: preferences.appearance,
    selectedInstance: preferences.selectedInstance,
    sidebarOpen: preferences.sidebarOpen,
  }
}

export const AppFrame = React.memo(function AppFrame({
  children,
}: {
  children: React.ReactNode
}) {
  const { data: uiPreferences } = useSuspenseQuery({
    ...uiPreferencesQueryOptions(),
    select: selectAppFramePreferences,
  })

  return (
    <SidebarProvider defaultOpen={uiPreferences.sidebarOpen}>
      <AppearanceHydrator appearance={uiPreferences.appearance} />
      <InfraUpdateDialogProvider>
        <NotificationsProvider>
          <AccountStatusSync />
          <RealtimeSync />
          <HearthUpdateReloadNotice />
          <RelayConnectionToastMonitor />
          <ResourceMigrationToasts />
          <PushNotificationsPrompt />
          <DeferredDownloads />
          <MobileSidebarNavigationDismiss />
          <AppSidebar
            initialSelectedInstance={uiPreferences.selectedInstance}
          />
          <SidebarInset className="h-dvh min-w-0 overflow-hidden">
            <div
              data-slot="app-content"
              className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
            >
              {remindsOfRecoveryCode ? <RecoveryCodeToast /> : null}
              <AppRouteContent>{children}</AppRouteContent>
            </div>
            <PanelFooter />
          </SidebarInset>
        </NotificationsProvider>
      </InfraUpdateDialogProvider>
    </SidebarProvider>
  )
})

const AppearanceHydrator = React.memo(function AppearanceHydrator({
  appearance,
}: {
  appearance: AppearancePreferences
}) {
  React.useEffect(() => {
    saveAppearanceCache(appearance)
    if (appearance.colorScheme !== "system") return

    const colorScheme = window.matchMedia("(prefers-color-scheme: dark)")
    const applySystemAppearance = () => applyAppearance(appearance)
    colorScheme.addEventListener("change", applySystemAppearance)
    return () =>
      colorScheme.removeEventListener("change", applySystemAppearance)
  }, [appearance])
  return null
})

function MobileSidebarNavigationDismiss() {
  const { isMobile, setOpenMobile } = useSidebar()
  const router = useRouter()

  React.useEffect(() => {
    return router.subscribe("onBeforeNavigate", ({ hrefChanged }) => {
      // Revalidating access also runs the navigation hooks. Keep the
      // account menu open while the current page updates in place.
      if (isMobile && hrefChanged) setOpenMobile(false)
    })
  }, [isMobile, router, setOpenMobile])

  return null
}
