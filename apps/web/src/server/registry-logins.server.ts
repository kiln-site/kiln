import { randomUUID } from "node:crypto"

import { Effect } from "effect"

import type { Database } from "@/effect/database"
import {
  PermissionDeniedError,
  type CredentialError,
  type DatabaseError,
  type InvalidRequestError,
  type ResourceNotFoundError,
} from "@/effect/errors"
import {
  createRegistryLoginEffect,
  deleteRegistryLoginEffect,
  listAppRegistryLoginsEffect,
  listRegistryLoginsEffect,
  managesLogin,
  registryLoginAccessEffect,
  saveAppRegistryLoginsEffect,
  updateRegistryLoginEffect,
  type RegistryLoginViewer,
} from "@/effect/registry-logins"
import { runAppEffect } from "@/effect/runtime"
import {
  isPlatformAdmin,
  listUserGrantsEffect,
  requireRelayPermission,
  requireRelayPermissionEffect,
} from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { grantHasPermission } from "@/lib/permissions"
import type {
  CreateRegistryLogin,
  RegistryLoginView,
  UpdateRegistryLogin,
} from "@/lib/registry-logins"
import { exclusive, shared } from "@/operations/lanes"
import { operation, signedIn } from "@/operations/operation"
import { publishAppChange } from "@/server/app-access"
import { resourceOperation } from "@/server/resource-operation.server"

// Who may do what with saved registry logins. Managing Apps on a Relay is
// access to all of it, so whoever may there may save a login for it and use
// one offered to it. Nobody is ever sent a password back.

const loginKey = (id: string) => `registry-login:${id}`

const viewerFor = Effect.fnUntraced(function* (
  user: AuthenticatedUser
): Effect.fn.Return<RegistryLoginViewer, DatabaseError, Database> {
  const admin = isPlatformAdmin(user)
  const grants = admin ? [] : yield* listUserGrantsEffect(user.id)
  return {
    admin,
    relayIds: grants.flatMap((grant) =>
      grant.resourceType === "relay" && grantHasPermission(grant, "app.manage")
        ? [grant.relayId]
        : []
    ),
    userId: user.id,
  }
})

export const listRegistryLoginsFor = Effect.fnUntraced(function* (
  user: AuthenticatedUser
): Effect.fn.Return<Array<RegistryLoginView>, DatabaseError, Database> {
  return yield* listRegistryLoginsEffect(yield* viewerFor(user))
})

// Offering a login to a Relay's Apps takes managing them all; to every
// Relay's, administering Kiln.
const requireOffering = Effect.fnUntraced(function* (
  user: AuthenticatedUser,
  relays: CreateRegistryLogin["relays"]
) {
  if (relays === "all") {
    if (isPlatformAdmin(user)) return
    return yield* new PermissionDeniedError({
      message: "Only administrators can offer a login to every Relay.",
    })
  }
  for (const relayId of relays) {
    yield* requireRelayPermissionEffect({
      permission: "app.manage",
      relayId,
      user,
    })
  }
})

// Checked again once its lane is held: until then an administrator can still
// change its password and whose Apps it's offered to.
const requireManaging = Effect.fnUntraced(function* (
  user: AuthenticatedUser,
  id: string
) {
  const login = yield* registryLoginAccessEffect(id)
  if (!managesLogin(login, yield* viewerFor(user))) {
    return yield* new PermissionDeniedError({
      message:
        "Only an administrator can change this login, or whoever added it while they manage Apps on all its Relays.",
    })
  }
})

export const createRegistryLogin = operation<CreateRegistryLogin>()<
  { id: string },
  CredentialError | DatabaseError | InvalidRequestError | PermissionDeniedError,
  Database,
  { id: string; person: AuthenticatedUser }
>({
  name: "registryLogin.create",
  doing: "Saving a registry login",
  authorize: ({ input, user }) =>
    signedIn(user).pipe(
      Effect.tap((person) => requireOffering(person, input.relays)),
      Effect.map((person) => ({ id: randomUUID(), person }))
    ),
  locks: ({ context }) => [exclusive(`registry-logins:${context.person.id}`)],
  run: ({ context, input }) =>
    createRegistryLoginEffect(context.id, context.person.id, input),
  audit: ({ context }) => ({ id: context.id, kind: "registry-login" }),
})

type Changing =
  | CredentialError
  | DatabaseError
  | InvalidRequestError
  | PermissionDeniedError
  | ResourceNotFoundError

export const updateRegistryLogin = operation<UpdateRegistryLogin>()<
  { detached: number },
  Changing,
  Database,
  AuthenticatedUser
>({
  name: "registryLogin.update",
  doing: "Changing this registry login",
  authorize: ({ input, user }) =>
    Effect.gen(function* () {
      const person = yield* signedIn(user)
      yield* requireManaging(person, input.id)
      if (input.relays) yield* requireOffering(person, input.relays)
      return person
    }),
  locks: ({ input }) => [exclusive(loginKey(input.id))],
  run: ({ context, input }) =>
    requireManaging(context, input.id).pipe(
      Effect.andThen(updateRegistryLoginEffect(input))
    ),
  audit: ({ input }) => ({ id: input.id, kind: "registry-login" }),
})

export const deleteRegistryLogin = operation<{ id: string }>()<
  { detached: number },
  Changing,
  Database,
  AuthenticatedUser
>({
  name: "registryLogin.delete",
  doing: "Deleting this registry login",
  authorize: ({ input, user }) =>
    signedIn(user).pipe(
      Effect.tap((person) => requireManaging(person, input.id))
    ),
  locks: ({ input }) => [exclusive(loginKey(input.id))],
  run: ({ context, input }) =>
    requireManaging(context, input.id).pipe(
      Effect.andThen(deleteRegistryLoginEffect(input.id))
    ),
  audit: ({ input }) => ({ id: input.id, kind: "registry-login" }),
})

/** The logins an App uses, for those who may change them. */
export async function appRegistryLoginsFor(
  user: AuthenticatedUser,
  app: { appId: string; relayId: string }
) {
  await requireRelayPermission({ ...app, permission: "app.manage", user })
  return runAppEffect(
    "apps.registryLogins",
    listAppRegistryLoginsEffect(app.relayId, app.appId)
  )
}

// Which logins an App's next deployment pulls with. Managing an App is
// managing every App on its Relay, which is who a login there is offered to.
export const changeAppRegistryLogins = resourceOperation({
  kind: "app",
  id: (input: {
    appId: string
    registryLogins: ReadonlyArray<string>
    relayId: string
  }) => input.appId,
  name: "app.registryLogins.update",
  lock: { part: "config" },
  alsoLocks: (input) =>
    [...new Set(input.registryLogins)].map((id) => shared(loginKey(id))),
  doing: "Changing this App's registry logins",
  permission: () => "app.manage",
  run: async (_user, { appId, registryLogins, relayId }) => {
    const changed = await runAppEffect(
      "apps.registryLogins.change",
      Effect.gen(function* () {
        const used = (yield* listAppRegistryLoginsEffect(relayId, appId)).map(
          ({ id }) => id
        )
        const wanted = new Set(registryLogins)
        if (wanted.size === used.length && used.every((id) => wanted.has(id))) {
          return false
        }
        yield* saveAppRegistryLoginsEffect(relayId, appId, registryLogins)
        return true
      })
    )
    if (changed) publishAppChange(relayId, false)
    return { changed }
  },
  changed: ({ changed }) => changed,
})
