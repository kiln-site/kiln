import { createFileRoute } from "@tanstack/react-router"

import { runAppEffect } from "@/effect/runtime"

// Workspaces and allowances, set up by connectors such as a billing service,
// verified by their provisioning token (server/provisioning-api.server.ts).
const answer = async ({ request }: { request: Request }) => {
  const { answerProvisioning } =
    await import("@/server/provisioning-api.server")
  return runAppEffect("provisioning.request", answerProvisioning(request))
}

export const Route = createFileRoute("/api/provisioning/v1/$")({
  server: { handlers: { ANY: answer } },
})
