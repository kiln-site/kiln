import { runAppEffect } from "@/effect/runtime"
import type { AppDeploymentAsk } from "@/effect/app-deployments"
import { authorizedAppFor } from "@/server/app-access"
import { resourceOperation } from "@/server/resource-operation.server"

export interface AppDeployAsk {
  appId: string
  /** A new App's first deploy waits for its Relay to provision it. */
  awaitProvisioning?: boolean
  /** A redeploy's commit, and the repository it was of. */
  commit?: { sha: string; source: string }
  /** A redeploy's digest, and the image it was of. */
  image?: { digest: string; source: string }
  /** Builds every layer afresh, ignoring Docker's build cache. */
  noCache?: boolean
  relayId: string
  trigger: Extract<AppDeploymentAsk, "manual" | "redeploy">
}

/**
 * A person asking an app to deploy, as a push does: their ask joins the
 * app's request, the newest winning, and it deploys once any deployment
 * running ends. It holds the app shared, beside its build and everyday
 * changes, so it returns at once, and is refused while the app is
 * replaced or removed.
 */
export const askAppDeploy = resourceOperation({
  kind: "app",
  id: (input: AppDeployAsk) => input.appId,
  name: "app.deploy.ask",
  doing: "Asking this App to deploy",
  permission: () => "instance.deploy",
  lock: "shared",
  run: async (user, input, subject) => {
    const { relay } = await authorizedAppFor(user, input, "instance.deploy")
    const { askAppDeploymentEffect } =
      await import("@/lib/app-deployments.server")
    await runAppEffect(
      "apps.deploy.ask",
      askAppDeploymentEffect({
        ...input,
        relayId: relay.id,
        subject,
        userId: user.id,
      })
    )
    return { queued: true as const }
  },
})
