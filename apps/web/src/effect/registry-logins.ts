import {
  registryLabel,
  registryLoginSchema,
  type RegistryLogin,
} from "@workspace/contracts"
import type { RowDataPacket } from "mysql2/promise"
import { Clock, Effect } from "effect"

import { decryptWithKeyring, encryptWithKeyring } from "../../keyring.mjs"
import { Database, type DatabaseTransaction } from "@/effect/database"
import {
  CredentialError,
  InvalidRequestError,
  ResourceNotFoundError,
  StateConflictError,
} from "@/effect/errors"
import { databaseTable } from "@/lib/database-config"
import { betterAuthSecrets } from "@/lib/environment"
import type {
  AppRegistryLoginView,
  CreateRegistryLogin,
  RegistryLoginView,
  UpdateRegistryLogin,
} from "@/lib/registry-logins"

// Saved logins for private registries. Each is offered to the Apps of the
// Relays it names, or of every Relay, and an App uses the ones picked for
// it, one for each registry. Using one again waits on its row, which taking
// it from a Relay or deleting it holds, so no App keeps one it lost.

interface LoginRow extends RowDataPacket {
  id: string
  name: string
  registry: string
  username: string
  password_ciphertext: string
  all_relays: number
  created_by: string
  updated_at: number
}

/** The lane a login is changed in, shared by what picks it. */
export const registryLoginKey = (id: string) => `registry-login:${id}`

const logins = () => databaseTable("registry_login")
const loginRelays = () => databaseTable("registry_login_relay")
const picks = () => databaseTable("app_registry_login")
const apps = () => databaseTable("app")

const holes = (values: ReadonlyArray<unknown>) =>
  values.map(() => "?").join(", ")

// Sealed for its own registry, so a password never opens as another's.
const purpose = (id: string, registry: string) =>
  `kiln-registry-login:${id}:${registry}`

const seal = (id: string, registry: string, password: string) =>
  Effect.try({
    try: () =>
      encryptWithKeyring(password, betterAuthSecrets(), purpose(id, registry)),
    catch: (cause) =>
      CredentialError.make({ cause, operation: "encrypt_registry_login" }),
  })

const open = (
  row: LoginRow
): Effect.Effect<RegistryLogin, InvalidRequestError> =>
  Effect.try({
    try: () =>
      registryLoginSchema.parse({
        password: decryptWithKeyring(
          row.password_ciphertext,
          betterAuthSecrets(),
          purpose(row.id, row.registry)
        ).plaintext,
        registry: row.registry,
        username: row.username,
      }),
    // What it held stays out of the message, and out of any log.
    catch: () =>
      new InvalidRequestError({
        message: `The ${registryLabel(row.registry)} login "${row.name}" can't be read. Save its password again.`,
      }),
  })

const notFound = () =>
  new ResourceNotFoundError({
    message: "This registry login no longer exists.",
    resource: "registry-login",
  })

/** Who sees which logins: administrators all, others as they may use them. */
export interface RegistryLoginViewer {
  admin: boolean
  /** The Relays whose Apps they may manage, every one of them. */
  relayIds: ReadonlyArray<string>
  userId: string
}

/**
 * Whether a person may change or delete a login. Whoever added it may while
 * they manage the Apps of every Relay it's offered to. After that, or once
 * those Relays are gone, its password may be one an administrator saved,
 * which they could otherwise read by offering it to a Relay of their own.
 */
export const managesLogin = (
  login: {
    allRelays: boolean
    createdBy: string
    relayIds: ReadonlyArray<string>
  },
  viewer: RegistryLoginViewer
) =>
  viewer.admin ||
  (login.createdBy === viewer.userId &&
    !login.allRelays &&
    login.relayIds.length > 0 &&
    login.relayIds.every((id) => viewer.relayIds.includes(id)))

export const listRegistryLoginsEffect = Effect.fn("registryLogins.list")(
  function* (viewer: RegistryLoginViewer) {
    const database = yield* Database
    // Read before the Relays: a login changed in between is then listed with
    // its old revision, and an edit made from it is refused.
    const rows = yield* database.queryRows<LoginRow>(
      "registry_logins",
      `SELECT id, name, registry, username, all_relays, created_by, updated_at
         FROM ${logins()} ORDER BY name, id`
    )
    const [relays, used] = yield* Effect.all(
      [
        database.queryRows<
          RowDataPacket & { login_id: string; relay_id: string }
        >(
          "registry_login_relays",
          `SELECT login_id, relay_id FROM ${loginRelays()} ORDER BY relay_id`
        ),
        database.queryRows<
          RowDataPacket & { login_id: string; relay_id: string; apps: number }
        >(
          "registry_login_apps",
          `SELECT p.login_id, a.relay_id, COUNT(*) AS apps
             FROM ${picks()} p JOIN ${apps()} a ON a.app_id = p.app_id
            GROUP BY p.login_id, a.relay_id`
        ),
      ],
      { concurrency: 2 }
    )
    const theirs = new Set(viewer.relayIds)
    return rows.flatMap((row): Array<RegistryLoginView> => {
      const allRelays = Boolean(row.all_relays)
      const offered = relays.flatMap((relay) =>
        relay.login_id === row.id ? [relay.relay_id] : []
      )
      const canManage = managesLogin(
        { allRelays, createdBy: row.created_by, relayIds: offered },
        viewer
      )
      const relayIds = canManage
        ? offered
        : offered.filter((id) => theirs.has(id))
      if (!canManage && relayIds.length === 0 && !(allRelays && theirs.size)) {
        return []
      }
      return [
        {
          allRelays,
          appCount: used.reduce(
            (total, entry) =>
              entry.login_id === row.id &&
              (canManage || theirs.has(entry.relay_id))
                ? total + Number(entry.apps)
                : total,
            0
          ),
          canManage,
          id: row.id,
          name: row.name,
          registry: row.registry,
          relayIds,
          revision: Number(row.updated_at),
          username: row.username,
        },
      ]
    })
  }
)

/** What deciding who may change a login takes, or a failure without it. */
export const registryLoginAccessEffect = Effect.fn("registryLogins.access")(
  function* (id: string) {
    const database = yield* Database
    const [[row], relays] = yield* Effect.all([
      database.queryRows<LoginRow>(
        "registry_login",
        `SELECT all_relays, created_by, name FROM ${logins()} WHERE id = ?`,
        [id]
      ),
      database.queryRows<RowDataPacket & { relay_id: string }>(
        "registry_login_scope",
        `SELECT relay_id FROM ${loginRelays()} WHERE login_id = ?`,
        [id]
      ),
    ])
    if (!row) return yield* notFound()
    return {
      allRelays: Boolean(row.all_relays),
      createdBy: row.created_by,
      relayIds: relays.map((relay) => relay.relay_id),
    }
  }
)

const saveRelays = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  id: string,
  relays: CreateRegistryLogin["relays"]
) {
  yield* tx.execute(`DELETE FROM ${loginRelays()} WHERE login_id = ?`, [id])
  if (relays === "all") return
  // One removed meanwhile is left out, so its ID never waits for another.
  const kept = yield* tx.queryRows<RowDataPacket & { id: string }>(
    `SELECT id FROM ${databaseTable("relay")}
      WHERE id IN (${holes(relays)}) LOCK IN SHARE MODE`,
    [...relays]
  )
  if (kept.length === 0)
    return yield* new InvalidRequestError({
      message: "Choose at least one Relay that still exists.",
    })
  yield* tx.execute(
    `INSERT INTO ${loginRelays()} (login_id, relay_id)
     VALUES ${kept.map(() => "(?, ?)").join(", ")}`,
    kept.flatMap((relay) => [id, relay.id])
  )
})

export const createRegistryLoginEffect = Effect.fn("registryLogins.create")(
  function* (id: string, createdBy: string, input: CreateRegistryLogin) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    const ciphertext = yield* seal(id, input.registry, input.password)
    yield* database.transaction("registry_login_create", (tx) =>
      Effect.gen(function* () {
        yield* tx.execute(
          `INSERT INTO ${logins()}
             (id, name, registry, username, password_ciphertext, all_relays,
              created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            input.name,
            input.registry,
            input.username,
            ciphertext,
            input.relays === "all",
            createdBy,
            now,
            now,
          ]
        )
        yield* saveRelays(tx, id, input.relays)
      })
    )
    return { id }
  }
)

/**
 * Changes what is named of a login, keeping the rest as it's saved now. Apps
 * on a Relay it's no longer offered to stop using it, and it answers how
 * many did.
 */
export const updateRegistryLoginEffect = Effect.fn("registryLogins.update")(
  function* (input: UpdateRegistryLogin) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    return yield* database.transaction("registry_login_update", (tx) =>
      Effect.gen(function* () {
        const [row] = yield* tx.queryRows<LoginRow>(
          `SELECT * FROM ${logins()} WHERE id = ? FOR UPDATE`,
          [input.id]
        )
        if (!row) return yield* notFound()
        const saved = Number(row.updated_at)
        if (input.revision !== undefined && input.revision !== saved)
          return yield* new StateConflictError({
            message:
              "This login changed while you were editing it. Close this and open it again to see how it is now.",
          })
        const { password, relays, username = row.username } = input
        if (password === undefined && username !== row.username)
          return yield* new InvalidRequestError({
            message: "Enter the password for the new username.",
          })
        yield* tx.execute(
          `UPDATE ${logins()}
              SET name = ?, username = ?, password_ciphertext = ?,
                  all_relays = ?, updated_at = ?
            WHERE id = ?`,
          [
            input.name ?? row.name,
            username,
            password === undefined
              ? row.password_ciphertext
              : yield* seal(row.id, row.registry, password),
            relays === undefined ? row.all_relays : relays === "all",
            // Never the one before, however soon it follows.
            Math.max(now, saved + 1),
            row.id,
          ]
        )
        if (relays === undefined) return { detached: 0 }
        yield* saveRelays(tx, row.id, relays)
        if (relays === "all") return { detached: 0 }
        const { affectedRows } = yield* tx.execute(
          `DELETE p FROM ${picks()} p JOIN ${apps()} a ON a.app_id = p.app_id
            WHERE p.login_id = ? AND a.relay_id NOT IN (
              SELECT relay_id FROM ${loginRelays()} WHERE login_id = ?)`,
          [row.id, row.id]
        )
        return { detached: affectedRows }
      })
    )
  }
)

/** Deletes a login, and says how many Apps stopped using it. */
export const deleteRegistryLoginEffect = Effect.fn("registryLogins.delete")(
  function* (id: string) {
    const database = yield* Database
    return yield* database.transaction("registry_login_delete", (tx) =>
      Effect.gen(function* () {
        const [row] = yield* tx.queryRows<LoginRow>(
          `SELECT id FROM ${logins()} WHERE id = ? FOR UPDATE`,
          [id]
        )
        if (!row) return { detached: 0 }
        const { affectedRows } = yield* tx.execute(
          `DELETE FROM ${picks()} WHERE login_id = ?`,
          [id]
        )
        yield* tx.execute(`DELETE FROM ${loginRelays()} WHERE login_id = ?`, [
          id,
        ])
        yield* tx.execute(`DELETE FROM ${logins()} WHERE id = ?`, [id])
        return { detached: affectedRows }
      })
    )
  }
)

/** The logins an App uses, without their passwords. */
export const listAppRegistryLoginsEffect = Effect.fn("apps.registryLogins")(
  function* (relayId: string, appId: string) {
    const database = yield* Database
    const rows = yield* database.queryRows<LoginRow>(
      "app_registry_logins",
      `SELECT l.id, l.name, l.registry, l.username
         FROM ${picks()} p
         JOIN ${apps()} a ON a.app_id = p.app_id AND a.relay_id = ?
         JOIN ${logins()} l ON l.id = p.login_id
        WHERE p.app_id = ? ORDER BY l.registry`,
      [relayId, appId]
    )
    return rows.map(
      ({ id, name, registry, username }): AppRegistryLoginView => ({
        id,
        name,
        registry,
        username,
      })
    )
  }
)

// The logins named, held so none is taken away meanwhile. Each must be
// offered to the Relay's Apps, one for each registry.
const usableLogins = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  relayId: string,
  ids: ReadonlyArray<string>
) {
  const wanted = [...new Set(ids)].sort()
  if (wanted.length === 0) return []
  const rows = yield* tx.queryRows<LoginRow>(
    `SELECT l.id, l.name, l.registry FROM ${logins()} l
      WHERE l.id IN (${holes(wanted)})
        AND (l.all_relays = 1 OR EXISTS (
          SELECT 1 FROM ${loginRelays()} r
           WHERE r.login_id = l.id AND r.relay_id = ?))
      ORDER BY l.id LOCK IN SHARE MODE`,
    [...wanted, relayId]
  )
  if (rows.length !== wanted.length)
    return yield* new InvalidRequestError({
      message: "Choose registry logins available on this App's Relay.",
    })
  const registries = new Set<string>()
  for (const { registry } of rows) {
    if (registries.has(registry))
      return yield* new InvalidRequestError({
        message: `An App can use one login for ${registryLabel(registry)}.`,
      })
    registries.add(registry)
  }
  return rows
})

/**
 * Refuses logins a new App on a Relay couldn't use, before anything is made
 * for it.
 */
export const requireUsableLoginsEffect = Effect.fn("registryLogins.usable")(
  function* (relayId: string, ids: ReadonlyArray<string> = []) {
    if (ids.length === 0) return
    const database = yield* Database
    yield* database.transaction("registry_logins_usable", (tx) =>
      usableLogins(tx, relayId, ids)
    )
  }
)

/**
 * Has an App use exactly the logins named, inside the transaction that
 * makes or holds the App. The caller has checked who asks may use them.
 */
export const pickRegistryLogins = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  relayId: string,
  appId: string,
  ids: ReadonlyArray<string>
) {
  const rows = yield* usableLogins(tx, relayId, ids)
  yield* tx.execute(`DELETE FROM ${picks()} WHERE app_id = ?`, [appId])
  if (rows.length === 0) return
  yield* tx.execute(
    `INSERT INTO ${picks()} (app_id, registry, login_id)
     VALUES ${rows.map(() => "(?, ?, ?)").join(", ")}`,
    rows.flatMap((row) => [appId, row.registry, row.id])
  )
})

/** Whether using exactly the logins named would change what an App uses. */
export const changesAppRegistryLoginsEffect = Effect.fn(
  "apps.registryLogins.changes"
)(function* (relayId: string, appId: string, ids: ReadonlyArray<string>) {
  const used = yield* listAppRegistryLoginsEffect(relayId, appId)
  const wanted = new Set(ids)
  return wanted.size !== used.length || used.some(({ id }) => !wanted.has(id))
})

/**
 * The IDs of the logins an App uses that another Relay's Apps may use too,
 * for a copy of it made there.
 */
export const registryLoginsForCopyEffect = Effect.fn(
  "apps.registryLogins.forCopy"
)(function* (appId: string, relayId: string) {
  const database = yield* Database
  const rows = yield* database.queryRows<LoginRow>(
    "app_registry_logins_copy",
    `SELECT l.id FROM ${picks()} p JOIN ${logins()} l ON l.id = p.login_id
      WHERE p.app_id = ?
        AND (l.all_relays = 1 OR EXISTS (
          SELECT 1 FROM ${loginRelays()} r
           WHERE r.login_id = l.id AND r.relay_id = ?))
      ORDER BY l.registry`,
    [appId, relayId]
  )
  return rows.map(({ id }) => id)
})

/**
 * The logins Apps on a Relay use, passwords and all, by App, to send with a
 * request about them. Each opens on its own: what its App can't be sent
 * fails there.
 */
export const openAppRegistryLoginsEffect = Effect.fn(
  "apps.registryLogins.open"
)(function* (relayId: string, appIds: ReadonlyArray<string>) {
  const opened = new Map<
    string,
    Array<{
      login: Effect.Effect<RegistryLogin, InvalidRequestError>
      registry: string
    }>
  >()
  if (appIds.length === 0) return opened
  const database = yield* Database
  const rows = yield* database.queryRows<LoginRow & { app_id: string }>(
    "app_registry_logins_open",
    `SELECT p.app_id, l.*
       FROM ${picks()} p
       JOIN ${apps()} a ON a.app_id = p.app_id AND a.relay_id = ?
       JOIN ${logins()} l ON l.id = p.login_id
      WHERE p.app_id IN (${holes(appIds)})
        AND (l.all_relays = 1 OR EXISTS (
          SELECT 1 FROM ${loginRelays()} r
           WHERE r.login_id = l.id AND r.relay_id = a.relay_id))
      ORDER BY p.app_id, l.registry`,
    [relayId, ...appIds]
  )
  for (const row of rows) {
    const app = opened.get(row.app_id) ?? []
    app.push({ login: open(row), registry: row.registry })
    opened.set(row.app_id, app)
  }
  return opened
})

/**
 * Forgets what a removed Relay's Apps used, and that it was offered any
 * login, inside the transaction that removes it.
 */
export const forgetRelayRegistryLogins = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  relayId: string
) {
  yield* tx.execute(
    `DELETE p FROM ${picks()} p JOIN ${apps()} a ON a.app_id = p.app_id
      WHERE a.relay_id = ?`,
    [relayId]
  )
  yield* tx.execute(`DELETE FROM ${loginRelays()} WHERE relay_id = ?`, [
    relayId,
  ])
})
