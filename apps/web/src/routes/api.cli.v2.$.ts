import { createFileRoute } from "@tanstack/react-router"

import { handleCliApiRequest } from "@/server/cli-api/serve.server"

const handle = ({ request }: { request: Request }) =>
  handleCliApiRequest(request)

// The CLI API, defined in `@workspace/contracts` (docs/cli-api.md).
export const Route = createFileRoute("/api/cli/v2/$")({
  server: {
    handlers: {
      DELETE: handle,
      GET: handle,
      PATCH: handle,
      POST: handle,
      PUT: handle,
    },
  },
})
