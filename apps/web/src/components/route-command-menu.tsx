import * as React from "react"
import { Command as CommandIcon, Search } from "lucide-react"

import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@workspace/ui/components/sidebar"
import { Kbd } from "@workspace/ui/components/kbd"

import { RouteCommandDialog } from "@/components/deferred-parts"
import type { NavigationAccessCapabilities } from "@/lib/navigation-destinations"

interface RouteCommandMenuProviderProps {
  capabilities: NavigationAccessCapabilities
  children: React.ReactNode
  initialSelectedInstance: string | null
  relayConfigured: boolean
}

const RouteCommandMenuContext = React.createContext<(() => void) | null>(null)

const warmMenu = () => void RouteCommandDialog.preload()

function subscribeToPlatform() {
  return () => undefined
}

function isApplePlatform() {
  return /Mac|iPhone|iPad|iPod/i.test(navigator.userAgent)
}

/**
 * Holds the keyboard while the menu downloads, so a search typed right after
 * the shortcut doesn't go to the field behind it, such as a game server's
 * console. It gives focus back as the menu appears, which returns it there
 * on closing.
 */
function RouteCommandMenuLoading({ close }: { close: () => void }) {
  const ref = React.useRef<HTMLDivElement>(null)
  React.useLayoutEffect(() => {
    const previous = document.activeElement
    ref.current?.focus({ preventScroll: true })
    return () => {
      if (previous instanceof HTMLElement)
        previous.focus({ preventScroll: true })
    }
  }, [])
  return (
    <div
      ref={ref}
      className="sr-only"
      role="status"
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === "Escape") close()
      }}
    >
      Loading search
    </div>
  )
}

export function RouteCommandMenuProvider({
  capabilities,
  children,
  initialSelectedInstance,
  relayConfigured,
}: RouteCommandMenuProviderProps) {
  const [open, setOpen] = React.useState(false)
  // Stays mounted once opened, so closing still animates.
  const [opened, setOpened] = React.useState(false)
  if (open && !opened) setOpened(true)
  const openMenu = React.useCallback(() => {
    warmMenu()
    setOpen(true)
  }, [])

  // Before the dialog is there to animate, closing also takes it away.
  const dismissMenu = React.useCallback(() => {
    setOpen(false)
    setOpened(false)
  }, [])

  React.useEffect(() => {
    const openFromKeyboard = (event: KeyboardEvent) => {
      if (
        event.repeat ||
        event.key.toLowerCase() !== "k" ||
        (!event.metaKey && !event.ctrlKey)
      ) {
        return
      }

      event.preventDefault()
      warmMenu()
      setOpen((current) => !current)
    }

    document.addEventListener("keydown", openFromKeyboard)
    return () => document.removeEventListener("keydown", openFromKeyboard)
  }, [])

  return (
    <RouteCommandMenuContext.Provider value={openMenu}>
      {children}
      {opened ? (
        <RouteCommandDialog
          capabilities={capabilities}
          fallback={
            open ? <RouteCommandMenuLoading close={dismissMenu} /> : null
          }
          initialSelectedInstance={initialSelectedInstance}
          open={open}
          relayConfigured={relayConfigured}
          setOpen={setOpen}
          onUnavailable={dismissMenu}
        />
      ) : null}
    </RouteCommandMenuContext.Provider>
  )
}

export const RouteCommandMenuTrigger = React.memo(
  function RouteCommandMenuTrigger() {
    const openMenu = React.useContext(RouteCommandMenuContext)
    const isApple = React.useSyncExternalStore(
      subscribeToPlatform,
      isApplePlatform,
      () => true
    )
    const shortcutLabel = isApple ? "Command K" : "Ctrl K"

    if (!openMenu) {
      throw new Error(
        "RouteCommandMenuTrigger must be used inside RouteCommandMenuProvider"
      )
    }

    return (
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton
            aria-keyshortcuts="Control+K Meta+K"
            aria-label={`Search Kiln, ${shortcutLabel}`}
            className="h-8 w-full justify-start gap-2.5 bg-card px-2 shadow-[0_0_0_0.5px_color-mix(in_oklab,var(--sidebar-foreground)_16%,transparent)]! group-data-[collapsible=icon]:justify-center hover:bg-sidebar-accent hover:shadow-[0_0_0_0.5px_color-mix(in_oklab,var(--sidebar-foreground)_24%,transparent)]! dark:bg-black/25 dark:hover:bg-black/35"
            tooltip={`Search Kiln · ${shortcutLabel}`}
            type="button"
            onClick={openMenu}
            onFocus={warmMenu}
            onPointerEnter={warmMenu}
          >
            <Search />
            <span className="min-w-0 flex-1 truncate text-sidebar-foreground/60 group-data-[collapsible=icon]:sr-only light:text-sidebar-foreground/80">
              Search Kiln...
            </span>
            <Kbd
              aria-label={shortcutLabel}
              className="h-[18px] min-w-8 gap-0.5 px-1 group-data-[collapsible=icon]:hidden"
            >
              {isApple ? (
                <CommandIcon className="size-3!" aria-hidden="true" />
              ) : (
                <span className="tracking-[-0.03em]">Ctrl</span>
              )}
              <span>K</span>
            </Kbd>
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
    )
  }
)
