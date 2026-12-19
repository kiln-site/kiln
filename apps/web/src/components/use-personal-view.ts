import { getRouteApi } from "@tanstack/react-router"

const app = getRouteApi("/_app")

// Streams authenticated when they opened must reconnect under the new
// view even when the resource stays open. Kiln always keeps full access.
export function usePersonalView() {
  return app.useRouteContext({
    select: ({ user }) => user.adminView === "personal",
  })
}

// Kiln keeps full access, but links leaving it open in the browser's
// selected view. Don't offer admin shortcuts to those destinations.
export function usePersonalViewOutsideKiln() {
  return app.useRouteContext({
    select: ({ user }) => Boolean(user.adminView),
  })
}
