import { createFileRoute, redirect } from "@tanstack/react-router"

// A database's pages live under /db; this spelling of its URL, and of any of
// its pages, opens them there.
export const Route = createFileRoute("/database/$databaseId/$")({
  beforeLoad: ({ params }) => {
    throw redirect({
      params: { _splat: params._splat ?? "", databaseId: params.databaseId },
      replace: true,
      to: "/db/$databaseId/$",
    })
  },
})
