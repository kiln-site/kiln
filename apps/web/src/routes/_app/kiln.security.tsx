import { createFileRoute, redirect } from "@tanstack/react-router"

// Security moved under Info; old links still land on it.
export const Route = createFileRoute("/_app/kiln/security")({
  beforeLoad: ({ location }) => {
    throw redirect({
      to: "/kiln/info/security",
      search: location.search,
      hash: location.hash,
      replace: true,
    })
  },
})
