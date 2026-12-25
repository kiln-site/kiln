import {
  appEnvironmentVariables,
  referenceField,
  sourceReference,
  appVariableReference,
  type AppConfig,
  type GroupConnection,
} from "@workspace/contracts"
import {
  contextValues,
  requestedContext,
  type DeploymentContext,
} from "@/server/reference-context.server"
import { Clock, Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"

import type { z } from "zod"
import { Database } from "@/effect/database"
import { InvalidRequestError, StateConflictError } from "@/effect/errors"
import { appValueLinks, type LinkMetadata } from "@/effect/value-links"
import { runAppEffect } from "@/effect/runtime"
import { isPlatformAdmin } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databaseTable } from "@/lib/database-config"
import { renderAppValues } from "@/lib/render-app-values.server"
import type { linkChange } from "@/lib/shared-values"
import { shared } from "@/operations/lanes"
import { authorizedAppFor, publishAppChange } from "@/server/app-access"
import { resourceOperation } from "@/server/resource-operation.server"
import {
  connectedField,
  deploymentOwner,
  requireOwnerAccess,
  freezeValue,
  linkedValue,
  requireSource,
  valueCatalog,
  savedVariables,
} from "@/server/value-catalog.server"

// The table starts from visible variables. The source picker starts from
// manageable Apps and also needs links to databases and other sources.
const valueLinks = Effect.fn("SharedValues.linksForView")(function* (
  selection: "all" | { column: "app_id" | "source_id"; ids: string[] },
  canManage: (appId: string, relayId: string) => boolean
) {
  if (selection !== "all" && !selection.ids.length) return []
  const db = yield* Database
  const links = yield* db.queryRows<
    LinkMetadata & {
      app_name: string
      relay_id: string
      live: number
      changed: number
    }
  >(
    "value_library",
    `SELECT l.app_id,a.name AS app_name,a.relay_id,l.name,l.source_id,l.reference_alias,l.field,l.installed,
       l.fixed_value IS NULL AS live,
       IF(l.fixed_value IS NULL, GREATEST(l.updated_at, COALESCE(v.updated_at,d.updated_at,0)), l.updated_at) AS changed
     FROM ${databaseTable("value_link")} l
     JOIN ${databaseTable("app")} a ON a.app_id=l.app_id
     LEFT JOIN ${databaseTable("shared_variable")} v ON v.id=l.source_id
     LEFT JOIN ${databaseTable("database")} d ON d.database_id=l.source_id
     ${selection === "all" ? "" : `WHERE l.${selection.column} IN (${selection.ids.map(() => "?").join(",")})`}
     ORDER BY l.name`,
    selection === "all" ? [] : selection.ids
  )
  const visible = links.filter((l) => canManage(l.app_id, l.relay_id))
  const apps = [...new Set(visible.map((l) => l.app_id))]
  if (!apps.length) return []
  const deployments = yield* db.queryRows<
    RowDataPacket & { instance_id: string; deployed: number }
  >(
    "value_link_deployments",
    `SELECT instance_id,MAX(started_at) AS deployed FROM ${databaseTable("deployment")}
       WHERE instance_kind='app' AND status='succeeded'
         AND instance_id IN (${apps.map(() => "?").join(",")})
       GROUP BY instance_id`,
    apps
  )
  const latest = new Map(
    deployments.map((d) => [d.instance_id, Number(d.deployed)])
  )
  return visible.map((l) => {
    const deployed = latest.get(l.app_id)
    return {
      appId: l.app_id,
      appName: l.app_name,
      relayId: l.relay_id,
      name: l.name,
      sourceId: l.source_id,
      alias: l.reference_alias,
      field: l.field,
      installed: Boolean(l.installed),
      updateOnDeploy: Boolean(l.live),
      pending: !deployed || Number(l.changed) > deployed,
    }
  })
})

export const variableTable = Effect.fn("SharedValues.table")(function* (
  user: AuthenticatedUser
) {
  const { sources, scopes, can } = yield* savedVariables(user)
  const links = yield* valueLinks(
    { column: "source_id", ids: sources.map((source) => source.id) },
    (appId, relayId) => can("app.manage", { appId, relayId })
  )
  return { sources, scopes, links }
})

export const valueLibrary = Effect.fn("SharedValues.library")(function* (
  user: AuthenticatedUser
) {
  const { sources, scopes, apps } = yield* valueCatalog(user)
  const db = yield* Database
  // Use the current owner for the picker, even when the viewer can
  // manage other people's Apps. Saving still checks both catalogs.
  const personalApps = sources.some((s) => s.kind === "personal")
    ? yield* db.queryRows<RowDataPacket & { app_id: string }>(
        "personal_variable_apps",
        `SELECT app_id FROM ${databaseTable("app")} WHERE owner_id=?`,
        [user.id]
      )
    : []
  return {
    sources,
    scopes,
    personalAppIds: personalApps
      .map((row) => row.app_id)
      .filter((id) => apps.has(id)),
    links: yield* valueLinks(
      isPlatformAdmin(user)
        ? "all"
        : { column: "app_id", ids: [...apps.keys()] },
      (id) => apps.has(id)
    ),
  }
})

export const changeLink = resourceOperation({
  kind: "app",
  id: (input: z.infer<typeof linkChange>) => input.appId,
  name: "app.variable.link",
  doing: "Changing an environment variable",
  permission: () => "app.manage",
  lock: { part: "config" },
  alsoLocks: (input) =>
    input.source ? [shared("variable:" + input.source.id)] : [],
  run: async (user, input) => {
    const { app } = await authorizedAppFor(user, input, "app.manage")
    const { name, appId, source, relayId } = input
    await runAppEffect(
      "values.link",
      Effect.gen(function* () {
        const db = yield* Database
        const table = databaseTable("value_link")
        if (!source) {
          const scoped = yield* db.queryRows(
            "app_variable",
            `SELECT 1 FROM ${databaseTable("shared_variable")} WHERE scope_kind='app' AND scope_id=? AND name=?`,
            [appId, name]
          )
          if (scoped.length)
            return yield* new StateConflictError({
              message: "Delete this App variable in Variables.",
            })
          if (
            app.kilnFile?.environment.includes(name) ||
            app.brick?.environment.includes(name)
          )
            return yield* new StateConflictError({
              message: app.kilnFile?.environment.includes(name)
                ? "Stop following the Kiln file before removing this variable."
                : "Detach the Brick before removing this variable.",
            })
          yield* db.execute(
            "unlink",
            `DELETE FROM ${table} WHERE app_id=? AND name=?`,
            [appId, name]
          )
          return
        }
        const catalog = yield* valueCatalog(user)
        const existing = yield* appValueLinks(appId)
        if ("updateOnDeploy" in input) {
          yield* requireSource(catalog, source, relayId, appId)
          const link = existing.find((l) => l.name === name)
          if (
            !link ||
            link.source_id !== source.id ||
            link.field !== source.field
          )
            return yield* new StateConflictError({
              message: "The source changed. Reopen the environment.",
            })
          if (input.updateOnDeploy === (link.fixed_value === null)) return
          const fixed = input.updateOnDeploy
            ? null
            : yield* freezeValue(
                link,
                yield* linkedValue(catalog, link, relayId, new Map())
              )
          yield* db.execute(
            "link_update_mode",
            `UPDATE ${table} SET fixed_value=?,updated_at=? WHERE app_id=? AND name=?`,
            [fixed, yield* Clock.currentTimeMillis, appId, name]
          )
          return
        }
        const candidate = yield* requireSource(catalog, source, relayId, appId)
        if (candidate.scope?.kind === "app")
          return yield* new StateConflictError({
            message: "App variables already belong to their App.",
          })
        yield* requireOwnerAccess(catalog, relayId, appId, [source])
        const alias = candidate.alias ? (input.alias ?? candidate.alias) : null
        if (
          alias &&
          existing.some(
            (l) => l.reference_alias === alias && l.source_id !== source.id
          )
        )
          return yield* new StateConflictError({
            message:
              "Choose another reference name. " +
              alias +
              " already points to another instance.",
          })
        const current = appEnvironmentVariables(app.config.environment).get(
          name
        )
        if (
          existing.length >= 1024 ||
          existing.some((l) => l.name === name) ||
          (current !== undefined &&
            appVariableReference(current) !== name &&
            !(
              alias &&
              sourceReference(current)?.key === alias &&
              sourceReference(current)?.field === referenceField(source.field)
            ))
        )
          return yield* new StateConflictError({
            message: "Choose an unused environment name.",
          })
        yield* db.execute(
          "link",
          `INSERT INTO ${table} (app_id,name,source_id,field,installed,updated_at,reference_alias) VALUES(?,?,?,?,0,?,?)`,
          [
            appId,
            name,
            source.id,
            source.field,
            yield* Clock.currentTimeMillis,
            alias,
          ]
        )
      })
    )
    publishAppChange(relayId, false)
    return { name }
  },
})

export const deploymentValues = Effect.fn("SharedValues.deploy")(function* (
  relayId: string,
  appId: string,
  config: AppConfig,
  deploy?: DeploymentContext
) {
  const links = yield* appValueLinks(appId)
  const values = new Map<string, string>()
  const refs = new Map<string, string | null>()
  const keys = requestedContext(config)
  if (links.length || keys.size) {
    const person = yield* deploymentOwner(relayId, appId)
    const catalog =
      keys.size || links.some((l) => !l.installed || l.fixed_value !== null)
        ? yield* valueCatalog(person)
        : null
    if (keys.size && catalog)
      for (const [key, value] of yield* contextValues(
        catalog,
        appId,
        relayId,
        keys,
        deploy
      ))
        refs.set(key, value)
    const connections = new Map<string, GroupConnection>()
    for (const link of links) {
      const ref = { id: link.source_id, field: link.field }
      const value = yield* (
        (link.installed && link.fixed_value === null) || !catalog
          ? connectedField(person, relayId, ref, connections)
          : linkedValue(catalog, link, relayId, connections)
      ).pipe(
        Effect.mapError(
          () =>
            new InvalidRequestError({
              message: `The person in charge of this App can't read the source for ${link.name}. Check the source and their permissions.`,
            })
        )
      )
      values.set(link.name, value)
      if (link.reference_alias) {
        const key = link.reference_alias + "." + referenceField(link.field)
        // Named copies remain usable even when a frozen copy differs
        // from the live source. A bare reference then has no single value.
        refs.set(key, refs.has(key) && refs.get(key) !== value ? null : value)
      }
    }
  }
  return yield* Effect.try({
    try: () => renderAppValues(config, values, refs),
    catch: (cause) => cause,
  })
})
