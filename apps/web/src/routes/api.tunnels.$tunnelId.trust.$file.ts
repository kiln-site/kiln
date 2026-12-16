import { createFileRoute } from "@tanstack/react-router"
import { isInstanceId } from "@workspace/contracts"
import { recoverPromise } from "@/effect/promise"

const headers = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
}

export const Route = createFileRoute("/api/tunnels/$tunnelId/trust/$file")({
  server: {
    handlers: {
      GET: async ({ params: { tunnelId: id, file } }) => {
        const apple = file === "kiln.mobileconfig"
        const missing = () =>
          new Response("Tunnel certificate unavailable.", {
            status: 404,
            headers,
          })
        if (!isInstanceId(id) || (!apple && file !== "kiln.crt"))
          return missing()
        const { requireEligibleResourceUser } = await import("@/server/auth")
        const user = await recoverPromise(
          () => requireEligibleResourceUser(),
          () => null
        )
        if (!user)
          return new Response(
            "Sign in to Hearth in this browser, then open the tunnel’s Info page to download the certificate.",
            { status: 401, headers }
          )
        const { requireTunnelVisible } =
          await import("@/server/tunnel-access.server")
        const { readTunnelRoot } = await import("@/server/tunnels.server")
        const root = await recoverPromise(
          async () => {
            await requireTunnelVisible(user, { id, kind: "tunnel" })
            return readTunnelRoot(id)
          },
          () => null
        )
        if (!root) return missing()
        const { tunnelProfile } = await import("@/lib/tunnel-profile.server")
        return recoverPromise(
          async () =>
            new Response(await tunnelProfile(id, root.certificate, apple), {
              headers: {
                ...headers,
                "Content-Type": apple
                  ? "application/x-apple-aspen-config"
                  : "application/x-x509-ca-cert",
                "Content-Disposition":
                  (apple ? "inline" : "attachment") +
                  '; filename="kiln-' +
                  id +
                  (apple ? '.mobileconfig"' : '.crt"'),
              },
            }),
          () =>
            new Response(
              "Could not prepare the certificate. Ask your Hearth administrator to check the tunnel and profile signing configuration.",
              { status: 503, headers }
            )
        )
      },
    },
  },
})
