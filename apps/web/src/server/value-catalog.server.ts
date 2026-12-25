import {
  sourceField,
  type InstalledLink,
  type SourceSelections,
} from "@/lib/shared-values"
import {
  scopeType,
  resourceKindSchema,
  suggestedAlias,
  appEnvironmentVariables,
  appVariableReference,
  appEnvironmentHolds,
  primaryWebRoute,
  webRouteUrl,
  relaySubject,
  brickConnectionTemplateNames,
  type GroupConnection,
} from "@workspace/contracts"
import { Clock, Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"
import type { z } from "zod"
import { decryptWithKeyring, encryptWithKeyring } from "../../keyring.mjs"
import { instanceAliases } from "@/effect/instance-aliases"
import { Database } from "@/effect/database"
import {
  type AppError,
  CredentialError,
  InvalidRequestError,
  PermissionDeniedError,
  StateConflictError,
} from "@/effect/errors"
import {
  dropEmptyGroup,
  listInstanceGroupsEffect,
} from "@/effect/instance-groups"
import { listManagedDatabaseRecordsEffect } from "@/effect/managed-databases"
import { appValueLinks, type LinkRow } from "@/effect/value-links"
import {
  listAppRecordsEffect,
  loadAppConfigEffect,
} from "@/effect/managed-apps"
import { promiseEffect } from "@/effect/promise"
import { loadPrimaryTunnelNamesEffect } from "@/effect/primary-addresses"
import {
  grantsAllowPermission,
  isPlatformAdmin,
  listUserGrantsEffect,
  requireRelayPermissionEffect,
} from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databaseTable } from "@/lib/database-config"
import { betterAuthSecrets } from "@/lib/environment"
import { listInstanceDirectoryEffect } from "@/lib/instance-directory"
import { relayConnectionSnapshot } from "@/lib/relay-connection"
import type {
  ValueScope,
  ValueSource,
  ValueReference,
  variableChange,
  pasteSchema,
} from "@/lib/shared-values"
import {
  exclusive,
  instanceGroupKey,
  lockAs,
  resourceKey,
  relayKey,
  shared,
} from "@/operations/lanes"
import { operation, signedIn } from "@/operations/operation"
import { groupDatabaseConnection } from "@/server/group-bricks.server"
import { memberAccessEffect } from "@/server/instance-group-access.server"

type LabeledScope = ValueScope & { label: string; relayId?: string }

interface VariableRow extends RowDataPacket {
  id: string
  name: string
  notes: string | null
  scope_kind: ValueScope["kind"]
  scope_id: string
}

const denied = () =>
  new PermissionDeniedError({
    message: "This value is missing or you no longer have access to it.",
  })
const table = () => databaseTable("shared_variable")

// A table needs only the scopes that own saved variables. The creation
// form and source picker need all available choices. Share their access rules.
const variableDirectory = Effect.fn("SharedValues.directory")(function* (
  user: AuthenticatedUser,
  rows: ReadonlyArray<Pick<VariableRow, "scope_kind" | "scope_id">> | "all"
) {
  const db = yield* Database
  const admin = isPlatformAdmin(user)
  const selectedIds = new Map<ValueScope["kind"], Set<string>>()
  if (rows !== "all") {
    for (const { scope_kind: kind, scope_id: id } of rows) {
      const set = selectedIds.get(kind)
      if (set) set.add(id)
      else selectedIds.set(kind, new Set([id]))
    }
  }
  const ids = (kind: ValueScope["kind"]) =>
    rows === "all" ? undefined : [...(selectedIds.get(kind) ?? [])]
  const labels = <Row extends RowDataPacket>(
    kind: "app" | "tag" | "relay",
    columns: string,
    order: string
  ) => {
    const selected = ids(kind)
    if (selected?.length === 0) return Effect.succeed([])
    const key = kind === "app" ? "app_id" : "id"
    return db.queryRows<Row>(
      "variable_scopes_" + kind,
      `SELECT ${columns} FROM ${databaseTable(kind)}
       ${selected ? `WHERE ${key} IN (${selected.map(() => "?").join(",")})` : ""}
       ORDER BY ${order}`,
      selected
    )
  }
  const { grants, tags, relays, groups, appRows } = yield* Effect.all(
    {
      grants: admin ? Effect.succeed([]) : listUserGrantsEffect(user.id),
      tags: admin
        ? labels<RowDataPacket & { id: string; name: string }>(
            "tag",
            "id,name",
            "name"
          )
        : Effect.succeed([]),
      relays: labels<
        RowDataPacket & { id: string; name: string; hostname: string }
      >("relay", "id,name,hostname", "name,created_at"),
      groups: listInstanceGroupsEffect(ids("group")),
      appRows: labels<
        RowDataPacket & { app_id: string; relay_id: string; name: string }
      >("app", "app_id,relay_id,name", "name,created_at"),
    },
    { concurrency: 4 }
  )
  const memberAccess = yield* memberAccessEffect(user, grants)
  const can = (
    permission: Parameters<typeof grantsAllowPermission>[1],
    target: Parameters<typeof grantsAllowPermission>[2]
  ) => admin || grantsAllowPermission(grants, permission, target)
  const scopes: LabeledScope[] = [
    { id: user.id, kind: "personal", label: "Personal" },
  ]
  for (const tag of tags)
    scopes.push({ id: tag.id, kind: "tag", label: tag.name })
  for (const { id, name } of relays)
    if (can("relay.configure", { relayId: id }))
      scopes.push({ id, kind: "relay", label: name })
  for (const group of groups)
    if (
      admin ||
      (group.createdBy === user.id &&
        group.members.length > 0 &&
        group.members.every((m) => memberAccess(m, "group")))
    )
      scopes.push({ id: group.id, kind: "group", label: group.name })
  const apps = new Map<string, string>()
  for (const { app_id: id, relay_id: relayId, name } of appRows) {
    if (can("app.manage", { relayId, appId: id })) {
      apps.set(id, name)
      scopes.push({ id, kind: "app", relayId, label: name })
    }
  }
  return { admin, apps, appRows, can, groups, memberAccess, relays, scopes }
})

const variableRows = Effect.fn("SharedValues.saved")(function* (
  userId: string
) {
  const db = yield* Database
  return yield* db.queryRows<VariableRow>(
    "shared_variables",
    `SELECT id,name,scope_kind,scope_id,notes FROM ${table()} WHERE scope_kind<>'personal' OR scope_id=? ORDER BY name`,
    [userId]
  )
})

function savedSources(
  rows: ReadonlyArray<VariableRow>,
  scopes: LabeledScope[],
  tagMembers?: Map<string, string[]>
) {
  const sources: ValueSource[] = []
  const accessible = new Map(
    scopes.map((scope) => [scope.kind + "/" + scope.id, scope])
  )
  for (const row of rows) {
    const scope = accessible.get(row.scope_kind + "/" + row.scope_id)
    if (scope)
      sources.push({
        id: row.id,
        kind: scope.kind,
        ...(scope.kind === "tag" && tagMembers
          ? { tagMembers: tagMembers.get(scope.id) ?? [] }
          : {}),
        scope: { id: scope.id, kind: scope.kind },
        relayId: scope.relayId,
        label: row.name,
        ...(row.notes ? { notes: row.notes } : {}),
        context:
          scope.kind === "personal"
            ? "Personal"
            : `${scope.kind === "relay" ? "Relay" : scope.kind === "app" ? "App" : scope.kind === "tag" ? "Tag" : "Group"} · ${scope.label}`,
        fields: ["value"],
      })
  }
  return sources
}

export const variableScopes = (user: AuthenticatedUser) =>
  variableDirectory(user, "all").pipe(Effect.map(({ scopes }) => scopes))

export const savedVariables = Effect.fn("SharedValues.variables")(function* (
  user: AuthenticatedUser
) {
  const rows = yield* variableRows(user.id)
  const { scopes, can } = yield* variableDirectory(user, rows)
  return { scopes, sources: savedSources(rows, scopes), can }
})

// An inventory contains metadata only. Do not open any
// encrypted values while browsing or searching for a source.
export const valueCatalog = Effect.fn("SharedValues.catalog")(function* (
  user: AuthenticatedUser
) {
  const db = yield* Database
  const { admin, apps, appRows, can, groups, memberAccess, relays, scopes } =
    yield* variableDirectory(user, "all")
  const tagMembers = new Map<string, string[]>()
  const instanceTags = new Map<string, string[]>()
  if (admin) {
    for (const row of yield* db.queryRows<
      RowDataPacket & { tag_id: string; subject_id: string }
    >(
      "value_tag_members",
      `SELECT tag_id,subject_id FROM ${databaseTable("tag_member")} WHERE CHAR_LENGTH(subject_id)=12`
    )) {
      const members = tagMembers.get(row.tag_id) ?? []
      members.push(row.subject_id)
      tagMembers.set(row.tag_id, members)
      const ids = instanceTags.get(row.subject_id) ?? []
      ids.push(row.tag_id)
      instanceTags.set(row.subject_id, ids)
    }
  }
  const sources: ValueSource[] = []
  const output = new Map<
    string,
    Partial<Record<ValueReference["field"], string>>
  >()
  const relayNames = new Map(relays.map((r) => [r.id, r.name]))
  for (const { id, name, hostname } of relays) {
    if (!can("relay.read", { relayId: id })) continue
    const address = relayConnectionSnapshot(id)?.relay?.publicHost
    sources.push({
      id,
      kind: "node",
      label: name,
      context: "Relay",
      relayId: id,
      fields: [
        "id",
        "title",
        "hostname",
        ...(address ? ["address" as const] : []),
      ],
    })
    output.set(id, {
      id,
      title: name,
      hostname,
      ...(address ? { address } : {}),
    })
  }
  const groupIds = new Map<string, string>()
  const aliases = yield* instanceAliases()
  const memberGroups = new Map<string, string>()
  for (const group of groups) {
    for (const m of group.members)
      if (memberAccess(m, "read")) {
        memberGroups.set(m.instanceId, group.name)
        groupIds.set(m.instanceId, group.id)
      }
  }
  const context = (id: string, relay: string) =>
    [memberGroups.get(id), relayNames.get(relay) ?? relay]
      .filter(Boolean)
      .join(" · ")
  for (const {
    databaseId: id,
    relayId,
    name,
    engine,
  } of yield* listManagedDatabaseRecordsEffect()) {
    const target = { relayId, databaseId: id }
    if (
      !can("database.read", target) ||
      !can("database.credentials.read", target)
    )
      continue
    sources.push({
      id,
      relayId,
      kind: "database",
      label: name,
      context: `${engine} · ${context(id, relayId)}`,
      fields: [...brickConnectionTemplateNames, "id", "title"],
    })
  }
  for (const {
    id,
    relayId,
    name,
    connectAddress,
    publicHost,
    publicPort,
  } of yield* listInstanceDirectoryEffect()) {
    if (!can("instance.read", { relayId, instanceId: id })) continue
    const info = {
      id,
      title: name,
      ...(connectAddress ? { address: connectAddress } : {}),
      ...(publicHost ? { host: publicHost } : {}),
      ...(publicPort ? { port: String(publicPort) } : {}),
    }
    output.set(id, info)
    sources.push({
      id,
      relayId,
      kind: "server",
      label: name,
      context: "Game server · " + context(id, relayId),
      fields: Object.keys(info) as ValueReference["field"][],
    })
  }
  const tunnels = new Map(
    (yield* loadPrimaryTunnelNamesEffect("app")).map((t) => [
      t.instanceId,
      t.name,
    ])
  )
  for (const { app_id: id, relay_id: relayId, name } of appRows) {
    if (!can("app.read", { relayId, appId: id })) continue
    const address = tunnels.get(id)
    output.set(id, {
      id,
      title: name,
      host: "app-" + id,
      ...(address ? { address } : {}),
    })
    sources.push({
      id,
      relayId,
      kind: "app",
      label: name,
      context: "App · " + context(id, relayId),
      fields: [
        "id",
        "title",
        "host",
        "domain",
        "url",
        ...(address ? ["address" as const] : []),
      ],
    })
  }
  sources.push(
    ...savedSources(yield* variableRows(user.id), scopes, tagMembers)
  )
  for (const s of sources) {
    if (
      s.scope ||
      !s.relayId ||
      (s.kind !== "database" && s.kind !== "server" && s.kind !== "app")
    )
      continue
    if (instanceTags.has(s.id)) s.tagIds = instanceTags.get(s.id)
    const groupId = groupIds.get(s.id)
    if (groupId) s.groupId = groupId
    s.alias = aliases.get(s.id) ?? suggestedAlias(s.label)
    s.fields.push("alias")
    output.set(s.id, {
      ...output.get(s.id),
      alias: s.alias,
      id: s.id,
      title: s.label,
    })
  }
  return { sources, scopes, apps, output, user }
})

type Catalog = Effect.Success<ReturnType<typeof valueCatalog>>
export const requireSource = (
  catalog: Catalog,
  ref: ValueReference,
  relayId?: string,
  appId?: string
): Effect.Effect<ValueSource, PermissionDeniedError | InvalidRequestError> => {
  const source = catalog.sources.find(
    (s) => s.id === ref.id && s.fields.includes(ref.field)
  )
  if (
    !source ||
    (relayId !== undefined &&
      source.scope?.kind === "tag" &&
      (!appId || !source.tagMembers?.includes(appId))) ||
    (relayId !== undefined &&
      source.scope?.kind === "app" &&
      source.scope.id !== appId)
  )
    return Effect.fail(denied())
  if (relayId && source.kind === "database" && source.relayId !== relayId)
    return Effect.fail(
      new InvalidRequestError({
        message: "Choose a database on the App’s Relay.",
      })
    )
  return Effect.succeed(source)
}

export const deploymentOwner = Effect.fn("SharedValues.owner")(function* (
  relayId: string,
  appId: string
) {
  const { owner } = yield* Effect.promise(
    () => import("@/server/kiln-file-apply.server")
  )
  const person = yield* promiseEffect(() =>
    owner(relayId, appId, "environment variables")
  )
  yield* requireRelayPermissionEffect({
    user: person,
    relayId,
    appId,
    permission: "app.manage",
  })
  return person
})

// Both catalogs must contain the same source ID. A Personal source only
// appears in its owner's catalog, so only that owner's Apps can use it.
export const requireOwnerAccess = Effect.fn("SharedValues.ownerAccess")(
  function* (
    editor: Catalog,
    relayId: string,
    appId: string,
    sources: ReadonlyArray<ValueReference>
  ) {
    const person = yield* deploymentOwner(relayId, appId)
    if (editor.user.id === person.id) return
    const catalog = yield* valueCatalog(person)
    for (const ref of sources)
      yield* requireSource(catalog, ref, relayId, appId).pipe(
        Effect.mapError(
          () =>
            new InvalidRequestError({
              message: editor.sources.some(
                (s) => s.id === ref.id && s.kind === "personal"
              )
                ? "Personal variables can only be used by Apps you're in charge of."
                : "The person in charge of this App can't read this source. Check their permissions before saving.",
            })
        )
      )
  }
)

// An installed connection already pins a database on this Relay. Recheck
// the same credential permission as Kiln file application, without loading
// the whole instance directory or requiring permission to browse it.
export const connectedField = Effect.fn("SharedValues.connection")(function* (
  user: AuthenticatedUser,
  relayId: string,
  ref: ValueReference,
  connections: Map<string, GroupConnection>
) {
  let login = connections.get(ref.id)
  if (!login) {
    yield* requireRelayPermissionEffect({
      user,
      relayId,
      databaseId: ref.id,
      permission: "database.credentials.read",
    })
    login = yield* promiseEffect(() => groupDatabaseConnection(relayId, ref.id))
    connections.set(ref.id, login)
  }
  const field = brickConnectionTemplateNames.find((name) => name === ref.field)
  if (!field) return yield* denied()
  return login[field]
})

export const readValue = Effect.fn("SharedValues.read")(function* (
  catalog: Catalog,
  ref: ValueReference,
  connections: Map<string, GroupConnection>,
  relayId?: string,
  appId?: string
) {
  const source = yield* requireSource(catalog, ref, relayId, appId)
  if (
    source.kind === "database" &&
    source.relayId &&
    brickConnectionTemplateNames.some((f) => f === ref.field)
  ) {
    return yield* connectedField(catalog.user, source.relayId, ref, connections)
  }
  if (
    source.kind === "app" &&
    (ref.field === "url" || ref.field === "domain") &&
    source.relayId
  ) {
    const { getWebRoutesHandler } = yield* Effect.promise(
      () => import("@/server/web-routes.server")
    )
    const relayId = source.relayId
    const state = yield* promiseEffect(() =>
      getWebRoutesHandler(
        { person: catalog.user, subject: relaySubject({ user: catalog.user }) },
        { relayId, resourceId: source.id, resourceType: "app" }
      )
    )
    const route = primaryWebRoute(state.routes, state.primaryRouteId)
    if (!route)
      return yield* new InvalidRequestError({
        message: "This App has no web route.",
      })
    if (ref.field === "domain") return route.hostname
    return webRouteUrl(route)
  }
  if (ref.field !== "value") {
    const result = catalog.output.get(ref.id)?.[ref.field]
    if (result === undefined) return yield* denied()
    return result
  }
  const db = yield* Database
  const [row] = yield* db.queryRows<RowDataPacket & { ciphertext: string }>(
    "shared_variable_read",
    `SELECT ciphertext FROM ${table()} WHERE id=?`,
    [ref.id]
  )
  if (!row) return yield* denied()
  return yield* Effect.try({
    try: () =>
      decryptWithKeyring(
        row.ciphertext,
        betterAuthSecrets(),
        "kiln-variable-" + ref.id
      ).plaintext,
    catch: (cause) =>
      new CredentialError({ operation: "read_variable", cause }),
  })
})

// Bind the ciphertext to the exact App assignment and source.
function fixedPurpose(link: LinkRow) {
  return [
    "kiln-environment",
    link.app_id,
    link.name,
    link.source_id,
    link.field,
  ].join(":")
}

export const freezeValue = Effect.fn("SharedValues.freeze")(function* (
  link: LinkRow,
  value: string
) {
  if (!appEnvironmentHolds(value))
    return yield* new InvalidRequestError({
      message: "The value must fit on one environment line.",
    })
  return yield* Effect.try({
    try: () =>
      encryptWithKeyring(value, betterAuthSecrets(), fixedPurpose(link)),
    catch: (cause) =>
      new CredentialError({ operation: "freeze_variable", cause }),
  })
})

export const linkedValue = Effect.fn("SharedValues.linkedValue")(function* (
  catalog: Catalog,
  link: LinkRow,
  relayId: string,
  connections: Map<string, GroupConnection>
) {
  const ref = { id: link.source_id, field: link.field }
  const ciphertext = link.fixed_value
  if (ciphertext === null)
    return yield* readValue(catalog, ref, connections, relayId, link.app_id)
  yield* requireSource(catalog, ref, relayId, link.app_id)
  return yield* Effect.try({
    try: () =>
      decryptWithKeyring(ciphertext, betterAuthSecrets(), fixedPurpose(link))
        .plaintext,
    catch: (cause) =>
      new CredentialError({ operation: "read_fixed_variable", cause }),
  })
})

type Change = z.infer<typeof variableChange>
export const changeVariable = operation<Change>()<
  { id: string },
  AppError,
  Database,
  { scope: Catalog["scopes"][number]; id: string | null }
>({
  name: "variable.change",
  doing: "Saving a variable",
  authorize: ({ input, user }) =>
    Effect.gen(function* () {
      const person = yield* signedIn(user)
      const db = yield* Database
      const target =
        input.action === "create"
          ? { scope_kind: input.scope.kind, scope_id: input.scope.id }
          : (yield* db.queryRows<
              RowDataPacket & Pick<VariableRow, "scope_kind" | "scope_id">
            >(
              "variable_scope",
              `SELECT scope_kind,scope_id FROM ${table()} WHERE id=?`,
              [input.id]
            ))[0]
      if (!target) return yield* denied()
      const { scopes } = yield* variableDirectory(person, [target])
      const scope = scopes.find(
        (s) => s.id === target.scope_id && s.kind === target.scope_kind
      )
      if (!scope) return yield* denied()
      return { scope, id: input.action === "create" ? null : input.id }
    }),
  locks: ({ context: { scope, id } }) => [
    exclusive(
      id ? "variable:" + id : "variables:" + scope.kind + "/" + scope.id
    ),
    ...(scope.kind === "app" && scope.relayId
      ? [
          lockAs(resourceKey("app", scope.relayId, scope.id), {
            part: "config",
          }),
        ]
      : scope.kind === "relay"
        ? [shared(relayKey(scope.id))]
        : scope.kind === "tag"
          ? [shared("tag:" + scope.id)]
          : scope.kind === "group"
            ? [shared(instanceGroupKey(scope.id))]
            : []),
  ],
  run: ({ input, context: { scope } }) =>
    Effect.gen(function* () {
      const db = yield* Database
      const now = yield* Clock.currentTimeMillis
      const links = databaseTable("value_link")
      if (input.action === "delete") {
        yield* db.transaction("variable_delete", (tx) =>
          Effect.gen(function* () {
            if (scope.kind === "app")
              yield* tx.execute(
                `DELETE FROM ${links} WHERE app_id=? AND source_id=?`,
                [scope.id, input.id]
              )
            const used = yield* tx.queryRows<RowDataPacket>(
              `SELECT 1 FROM ${links} l JOIN ${databaseTable("app")} a ON a.app_id=l.app_id WHERE l.source_id=? LIMIT 1`,
              [input.id]
            )
            if (used.length)
              return yield* new StateConflictError({
                message:
                  "Remove this variable from each App’s environment before deleting it.",
              })
            yield* tx.execute(`DELETE FROM ${table()} WHERE id=?`, [input.id])
            if (scope.kind === "group") yield* dropEmptyGroup(tx, scope.id)
          })
        )
        return { id: input.id }
      }
      // Notes are metadata. Only a value change should mark Apps for redeploy.
      if (input.action === "notes") {
        yield* db.execute(
          "variable_notes",
          `UPDATE ${table()} SET notes=? WHERE id=?`,
          [input.notes || null, input.id]
        )
        return { id: input.id }
      }
      if (scope.kind === "app") {
        if (!scope.relayId) return yield* denied()
        const app = yield* loadAppConfigEffect(scope.relayId, scope.id)
        if (!app) return yield* denied()
        if (!appEnvironmentHolds(input.value))
          return yield* new InvalidRequestError({
            message: "An App variable must fit on one environment line.",
          })
        if (input.action === "create") {
          const existing = yield* appValueLinks(scope.id)
          const current = appEnvironmentVariables(app.config.environment).get(
            input.name
          )
          if (
            existing.length >= 1024 ||
            existing.some((l) => l.name === input.name) ||
            (current !== undefined &&
              appVariableReference(current) !== input.name)
          )
            return yield* new StateConflictError({
              message: "Choose an unused environment name.",
            })
        }
      }
      const id = input.action === "create" ? crypto.randomUUID() : input.id
      const ciphertext = yield* Effect.try({
        try: () =>
          encryptWithKeyring(
            input.value,
            betterAuthSecrets(),
            "kiln-variable-" + id
          ),
        catch: (cause) =>
          new CredentialError({ operation: "save_variable", cause }),
      })
      if (input.action === "create") {
        const existing = yield* db.queryRows<RowDataPacket>(
          "variable_exists",
          `SELECT 1 FROM ${table()} WHERE scope_kind=? AND scope_id=? AND name=?`,
          [input.scope.kind, input.scope.id, input.name]
        )
        if (existing.length)
          return yield* new StateConflictError({
            message: "That scope already has a variable with this name.",
          })
        yield* db.transaction("variable_create", (tx) =>
          Effect.gen(function* () {
            if (
              scope.kind === "tag" ||
              scope.kind === "group" ||
              scope.kind === "relay"
            ) {
              const parent = databaseTable(
                scope.kind === "group" ? "instance_group" : scope.kind
              )
              const rows = yield* tx.queryRows<RowDataPacket>(
                `SELECT 1 FROM ${parent} WHERE id=? FOR UPDATE`,
                [scope.id]
              )
              if (!rows.length) return yield* denied()
            }
            yield* tx.execute(
              `INSERT INTO ${table()} (id,scope_kind,scope_id,name,ciphertext,notes,updated_at) VALUES (?,?,?,?,?,?,?)`,
              [
                id,
                scope.kind,
                scope.id,
                input.name,
                ciphertext,
                input.notes || null,
                now,
              ]
            )
            if (scope.kind === "app")
              yield* tx.execute(
                `INSERT INTO ${links} (app_id,name,source_id,field,installed,updated_at) VALUES(?,?,?,'value',0,?)`,
                [scope.id, input.name, id, now]
              )
          })
        )
      } else
        yield* db.execute(
          "variable_replace",
          `UPDATE ${table()} SET ciphertext=?,notes=NULLIF(COALESCE(?,notes),''),updated_at=? WHERE id=?`,
          [ciphertext, input.notes ?? null, now, id]
        )
      return { id }
    }),
  audit: ({ context }) => ({
    id: context.id ?? context.scope.id,
    kind: "variable",
  }),
})

export const revealValue = operation<z.infer<typeof pasteSchema>>()({
  name: "variable.reveal",
  doing: "Reading a value",
  authorize: ({ user }) => signedIn(user).pipe(Effect.flatMap(valueCatalog)),
  locks: ({ input }) => [
    shared(
      "variable:" + (input.field === "environment" ? input.source.id : input.id)
    ),
  ],
  run: ({ context, input }) =>
    Effect.gen(function* () {
      const connections = new Map<string, GroupConnection>()
      if (input.field === "environment") {
        const app = context.scopes.find(
          (s) => s.kind === "app" && s.id === input.id
        )
        if (!app?.relayId) return yield* denied()
        const link = (yield* appValueLinks(input.id)).find(
          (l) => l.name === input.name
        )
        if (
          !link ||
          link.source_id !== input.source.id ||
          link.field !== input.source.field
        )
          return yield* denied()
        return yield* linkedValue(context, link, app.relayId, connections)
      }
      if (input.field !== "yaml")
        return yield* readValue(context, input, connections)
      const source = yield* requireSource(context, {
        id: input.id,
        field: "password",
      })
      if (source.kind !== "database" || !source.relayId) return yield* denied()
      const relayId = source.relayId
      const login = yield* promiseEffect(() =>
        groupDatabaseConnection(relayId, source.id)
      )
      return [
        "address: " + JSON.stringify(login.host + ":" + login.port),
        ...(login.name ? ["database: " + JSON.stringify(login.name)] : []),
        "username: " + JSON.stringify(login.username),
        "password: " + JSON.stringify(login.password),
      ].join("\n")
    }),
  audit: ({ input }) => ({ id: input.id, kind: "variable" }),
})

export const readAlias = Effect.fn("SharedValues.readAlias")(function* (
  user: AuthenticatedUser,
  id: string
) {
  const db = yield* Database
  const [row] = yield* db.queryRows<
    RowDataPacket & {
      kind: string
      relay_id: string | null
      alias: string | null
    }
  >(
    "instance_alias_read",
    `SELECT d.kind,d.relay_id,a.alias FROM ${databaseTable("instance_id")} d
 LEFT JOIN ${databaseTable("instance_alias")} a ON a.instance_id=d.id WHERE d.id=?`,
    [id]
  )
  const kind = resourceKindSchema.safeParse(row?.kind)
  if (!kind.success || !row?.relay_id) return yield* denied()
  const member = { instanceId: id, kind: kind.data, relayId: row.relay_id }
  const can = yield* memberAccessEffect(user)
  if (!can(member, "read")) return yield* denied()
  return {
    alias: row.alias,
    canRename: can(member, "group"),
    kind: member.kind,
    relayId: member.relayId,
  }
})

export const changeAlias = operation<{ id: string; alias: string }>()<
  { id: string; alias: string },
  AppError,
  Database,
  { kind: "app" | "server" | "database"; relayId: string }
>({
  name: "instance.alias",
  doing: "Changing an instance alias",
  authorize: ({ input, user }) =>
    Effect.gen(function* () {
      const source = yield* readAlias(yield* signedIn(user), input.id)
      if (!source.canRename) return yield* denied()
      return { kind: source.kind, relayId: source.relayId }
    }),
  locks: ({ input, context }) => [
    exclusive(resourceKey(scopeType(context.kind), context.relayId, input.id)),
  ],
  run: ({ input }) =>
    Effect.gen(function* () {
      const db = yield* Database
      yield* db.execute(
        "alias_change",
        `INSERT INTO ${databaseTable("instance_alias")} (instance_id,alias) VALUES (?,?) ON DUPLICATE KEY UPDATE alias=?`,
        [input.id, input.alias, input.alias]
      )
      return input
    }),
  audit: ({ input, context }) => ({
    id: input.id,
    kind: scopeType(context.kind),
    relayId: context.relayId,
  }),
})

// Creation forms only need alias conflicts on readable instances. Avoid
// loading variable scopes, links, routes and deployment history here.
export const visibleAliases = Effect.fn("SharedValues.visibleAliases")(
  function* (user: AuthenticatedUser) {
    const can = yield* memberAccessEffect(user)
    const [aliases, apps, databases, servers] = yield* Effect.all(
      [
        instanceAliases(),
        listAppRecordsEffect(),
        listManagedDatabaseRecordsEffect(),
        listInstanceDirectoryEffect(),
      ],
      { concurrency: "unbounded" }
    )
    const visible: Array<{ id: string; alias: string }> = []
    const add = (
      kind: "app" | "database" | "server",
      id: string,
      relayId: string,
      name: string
    ) => {
      if (can({ kind, instanceId: id, relayId }, "read"))
        visible.push({ id, alias: aliases.get(id) ?? suggestedAlias(name) })
    }
    for (const app of apps) add("app", app.appId, app.relayId, app.name)
    for (const db of databases)
      add("database", db.databaseId, db.relayId, db.name)
    for (const server of servers)
      add("server", server.id, server.relayId, server.name)
    return visible
  }
)

// Creation has already succeeded. Warnings only describe resources this
// caller can see, including when using the CLI through a delegated grant.
export const aliasNotice = Effect.fn("SharedValues.aliasNotice")(
  function* (user: AuthenticatedUser, id: string) {
    const aliases = yield* instanceAliases()
    const alias = aliases.get(id)
    if (!alias) return {}
    const sources = yield* visibleAliases(user)
    const conflict = sources.some((s) => s.id !== id && s.alias === alias)
    return {
      alias,
      ...(conflict
        ? {
            aliasWarning:
              "Another instance uses " +
              alias +
              ". Choose a source when connecting.",
          }
        : {}),
    }
  },
  Effect.catch(() => Effect.succeed({}))
)

export const grantReferences = Effect.fn("SharedValues.grantReferences")(
  function* (
    catalog: Catalog,
    relayId: string,
    items: Readonly<SourceSelections>
  ) {
    const grants: InstalledLink[] = []
    const pinned = new Map<string, string>()
    for (const item of items) {
      const s = catalog.sources.find((s) => s.id === item.sourceId && s.alias)
      const field = s && sourceField(s, item.field)
      const prior = pinned.get(item.alias)
      if (!s || !field || (prior && prior !== s.id))
        return yield* new StateConflictError({
          message: "Choose one instance for " + item.alias + ".",
        })
      yield* requireSource(catalog, { id: s.id, field }, relayId)
      pinned.set(item.alias, s.id)
      grants.push({
        name: item.name,
        sourceId: s.id,
        alias: item.alias,
        field,
        manual: true,
      })
    }

    return grants
  }
)
