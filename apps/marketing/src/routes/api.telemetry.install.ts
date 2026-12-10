import { createFileRoute } from "@tanstack/react-router"

// Anonymous events from install.sh while it runs (see
// lib/install-telemetry.server.ts). `--no-telemetry`, `DO_NOT_TRACK=1`, or
// `KILN_TELEMETRY=0` keeps the installer from sending them.
export const Route = createFileRoute("/api/telemetry/install")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { answerInstallEvent } =
          await import("~/lib/install-telemetry.server")
        return answerInstallEvent(request)
      },
    },
  },
})
