import { createFileRoute, redirect } from "@tanstack/react-router"

export const Route = createFileRoute("/_app/kiln/info")({
  beforeLoad: ({ location }) => {
    if (location.pathname.replace(/\/$/, "") !== "/kiln/info") return
    throw redirect({ to: "/kiln/system", replace: true })
  },
})
