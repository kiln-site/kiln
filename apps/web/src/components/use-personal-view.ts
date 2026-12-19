import { getRouteApi } from "@tanstack/react-router"

const app = getRouteApi("/_app")

// Streams authenticated when they opened must reconnect under the new
// view even when the resource stays open. Kiln always keeps full access.
export function usePersonalView() {
  return app.useRouteContext({
    select: ({ user }) => user.adminView === "personal",
  })
}
