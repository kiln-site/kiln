import { createFileRoute } from "@tanstack/react-router"

import { cliJsonResponse } from "@/lib/cli-http"

// A CLI older than `/api/cli/v2` still asks here. It is told to update, in
// the error shape it prints, as an outdated Relay can still connect far
// enough to be updated (AGENTS.md). It authenticates nothing and reads
// nothing.
const update = () =>
  cliJsonResponse(
    {
      error: {
        code: "not_found",
        message: "This Kiln needs a newer CLI. Run `kiln update`.",
        retryable: false,
      },
    },
    410
  )

export const Route = createFileRoute("/api/cli/v1/$")({
  server: {
    handlers: {
      DELETE: update,
      GET: update,
      PATCH: update,
      POST: update,
      PUT: update,
    },
  },
})
