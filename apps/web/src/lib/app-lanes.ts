import { exclusive, partKey, resourceKey } from "@/operations/lanes"

/**
 * What an App's deployment holds, from its start until its Relay says the
 * build ended: its `#deploy`, so its deployments go one at a time. One of
 * an App that follows its Kiln file holds its `#config` and `#dns` too: as
 * its turn comes it reads the file at the commit it deploys and saves what
 * that says, its configuration and its routes, before anything is sent.
 */
export const appDeploymentLocks = (
  relayId: string,
  appId: string,
  follows = false
) => {
  const app = resourceKey("app", relayId, appId)
  return [
    exclusive(partKey(app, "deploy")),
    ...(follows
      ? [exclusive(partKey(app, "config")), exclusive(partKey(app, "dns"))]
      : []),
  ]
}
