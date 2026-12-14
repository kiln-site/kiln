import { Effect } from "effect"
import {
  appEnvironmentVariables,
  isContext,
  sourceReference,
  type AppConfig,
} from "@workspace/contracts"
import { kilnEnvironment } from "@/lib/environment"
import { instanceGroupOfEffect } from "@/effect/instance-groups"
import { kilnInstallationId } from "@/effect/installation"
import { isPlatformAdmin } from "@/lib/access-control"
import { InvalidRequestError } from "@/effect/errors"
import { valueCatalog, readValue } from "@/server/value-catalog.server"
import type { AppBrickRecord } from "@/effect/managed-apps"

export type DeploymentContext = {
  brick: AppBrickRecord | null
  id: string
  startedAt: string
  branch: string | null
  repository: string | null
  commitSha: string | null
}

// Only compute metadata the template actually asks for. File contents are
// scanned before substitution so a value can never introduce another source.
export function requestedContext(config: AppConfig) {
  const keys = new Set<string>()
  const collect = (text: string) => {
    const ref = sourceReference(text)
    if (ref && isContext(ref.key)) keys.add(ref.key + "." + ref.field)
  }
  for (const value of appEnvironmentVariables(config.environment).values())
    collect(value)
  for (const { source } of config.mounts) {
    if (source.type === "file" && source.template)
      for (const [text] of source.content.matchAll(
        /\{\{\s*[\w-]+\.[\w-]+\s*\}\}/gu
      ))
        collect(text)
  }
  return keys
}

export const contextValues = Effect.fn("SharedValues.context")(function* (
  catalog: Effect.Success<ReturnType<typeof valueCatalog>>,
  appId: string,
  relayId: string,
  keys: Set<string>,
  deploy?: DeploymentContext
) {
  const group =
    keys.has("group.name") || keys.has("group.id")
      ? yield* instanceGroupOfEffect(appId)
      : undefined
  const app = catalog.output.get(appId)
  const relay = catalog.output.get(relayId)
  const route =
    keys.has("domain.primary") || keys.has("domain.url") || keys.has("self.url")
      ? yield* readValue(
          catalog,
          { id: appId, field: "url" },
          new Map(),
          relayId,
          appId
        )
      : undefined
  const values = new Map<string, string>()
  const available: Record<string, string | null | undefined> = {
    "self.id": appId,
    "self.host": "app-" + appId,
    "self.name": app?.title,
    "self.alias": app?.alias,
    "self.url": route,
    "self.address": app?.address,
    "account.id": catalog.user.id,
    "group.name": group?.name,
    "group.id": group?.id,
    "relay.id": relay?.id,
    "relay.name": relay?.title,
    "relay.address": relay?.address,
    "relay.hostname": relay?.hostname,
    "git.repository": deploy?.repository,
    "git.branch": deploy?.branch,
    "git.commit": deploy?.commitSha,
    "deploy.id": deploy?.id,
    "deploy.timestamp": deploy?.startedAt,
    "kiln.environment": kilnEnvironment(),
    "kiln.version": import.meta.env.VITE_KILN_VERSION,
    "kiln.installation-id":
      keys.has("kiln.installation-id") && isPlatformAdmin(catalog.user)
        ? kilnInstallationId()
        : undefined,
    "domain.url": route,
    "domain.primary": route ? new URL(route).hostname : undefined,
    "brick.id": deploy?.brick?.id,
    "brick.name": deploy?.brick?.name,
    "brick.version": deploy?.brick?.revision.toString(),
  }
  for (const key of keys) {
    const value = available[key]
    if (value == null)
      return yield* new InvalidRequestError({
        message: key + " is unavailable for this deployment.",
      })
    values.set(key, value)
  }
  return values
})
