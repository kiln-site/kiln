import { createFileRoute, redirect } from "@tanstack/react-router"

// Keep bookmarked Info tabs and recovery links working.
export const Route = createFileRoute("/_app/kiln_/info/$")({
  beforeLoad: ({ params, location }) => {
    const page = params._splat
    const to =
      page === "variables"
        ? "/variables"
        : page === "alerts"
          ? "/dashboard"
          : page === "users" ||
              page === "policies" ||
              page === "settings" ||
              page === "security"
            ? (`/kiln/${page}` as const)
            : "/kiln"
    throw redirect({
      to,
      search: location.search,
      hash: location.hash,
      replace: true,
    })
  },
})
