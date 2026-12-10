import { createFileRoute } from "@tanstack/react-router"

// Anonymous events from install.sh while it runs (see
// lib/install-telemetry.server.ts), which /install points at this site.
// `--no-telemetry`, `DO_NOT_TRACK=1`, `KILN_TELEMETRY=0`, or
// `OTEL_SDK_DISABLED=true` keeps the installer from sending them.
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
