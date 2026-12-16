import { createFileRoute } from "@tanstack/react-router"
import { isInstanceId, tunnelTrustPaths } from "@workspace/contracts"
import { ResourceNotFoundError } from "@/effect/errors"
import { recoverPromise } from "@/effect/promise"
import { reportAppError } from "@/effect/runtime"
import { isEligibleAccount } from "@/lib/account-policy"
import { tunnelProfile } from "@/lib/tunnel-profile.server"
import { getCurrentUser } from "@/server/auth"
import { requireTunnelVisible } from "@/server/tunnel-access.server"
import { readHearthRoot } from "@/server/tunnels.server"

const headers = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
}

function missing() {
  return new Response("Tunnel certificate unavailable.", {
    status: 404,
    headers,
  })
}

export const Route = createFileRoute("/api/tunnels/$tunnelId/trust/$file")({
  server: {
    handlers: {
      GET: async ({ params: { tunnelId: id, file } }) => {
        const apple = file === "kiln.mobileconfig"
        if (!isInstanceId(id) || (!apple && file !== "kiln.crt"))
          return missing()
        return recoverPromise(
          async () => {
            const user = await getCurrentUser()
            if (!user || !isEligibleAccount(user))
              return new Response(
                `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Private HTTPS</title><p><a href="${tunnelTrustPaths(id).hearth}">Open the tunnel in Hearth</a> with a verified account to download the certificate from Private HTTPS.</p>`,
                {
                  status: 401,
                  headers: {
                    ...headers,
                    "Content-Type": "text/html; charset=utf-8",
                    "Content-Security-Policy":
                      "default-src 'none'; frame-ancestors 'none'",
                  },
                }
              )
            await requireTunnelVisible(user, { id, kind: "tunnel" })
            const root = await readHearthRoot()
            if (!root) return missing()
            return new Response(
              await tunnelProfile(root.id, root.certificate, apple),
              {
                headers: {
                  ...headers,
                  // Save the .crt for import from Settings, without starting an installer.
                  "Content-Type": apple
                    ? "application/x-apple-aspen-config"
                    : "application/octet-stream",
                  "Content-Disposition":
                    (apple ? "inline" : "attachment") +
                    '; filename="kiln-' +
                    root.id +
                    (apple ? '.mobileconfig"' : '.crt"'),
                },
              }
            )
          },
          (cause) => {
            if (cause instanceof ResourceNotFoundError) return missing()
            reportAppError(cause, {
              operation: "tunnel.trust.download",
              attributes: { "kiln.tunnel_id": id, "kiln.profile": file },
            })
            return new Response(
              "Could not prepare the certificate. Ask your Hearth administrator to check the tunnel and profile signing configuration.",
              { status: 503, headers }
            )
          }
        )
      },
    },
  },
})
