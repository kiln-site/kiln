import { createServerFn } from "@tanstack/react-start"
import { Effect } from "effect"
import { z } from "zod"
import { instanceIdSchema } from "@workspace/contracts"
import { appDestinationSchema, type RelayScope } from "@/lib/app-destination"
import {
  changeAppDestination,
  destinationAccess,
  listAppDestinations,
  addAppDestination,
  forgetAppDestination,
  forgetAppStorage,
} from "@/effect/app-destinations"
import type { AuthenticatedUser } from "@/lib/auth-session"
import type { Database } from "@/effect/database"
import {
  PermissionDeniedError,
  type CredentialError,
  type DatabaseError,
  type InvalidRequestError,
  type BackupStorageError,
} from "@/effect/errors"
import { runAppEffect } from "@/effect/runtime"
import { reserveInstanceId } from "@/lib/instance-ids.server"
import { promiseEffect } from "@/effect/promise"
import {
  hasPlatformPermission,
  isPlatformAdmin,
  listUserGrantsEffect,
  requireRelayPermissionEffect,
} from "@/lib/access-control"
import { exclusive } from "@/operations/lanes"
import {
  operation,
  runOperationPromise,
  signedIn,
} from "@/operations/operation"
import { grantHasPermission } from "@/lib/permissions"
import { requireEligibleResourceUser } from "@/server/auth"

export const getAppDestinations = createServerFn({ method: "GET" }).handler(
  async () => {
    const user = await requireEligibleResourceUser()
    const { setResponseHeader } = await import("@tanstack/react-start/server")
    setResponseHeader("Cache-Control", "no-store")
    return runAppEffect(
      "appDestinations.list",
      listAppDestinations(user.id, isPlatformAdmin(user))
    )
  }
)

const authorizeStorage = Effect.fnUntraced(function* (
  person: AuthenticatedUser,
  input: { relayScope: RelayScope; allowPrivateNetwork: boolean }
) {
  if (input.relayScope === "platform") {
    if (!isPlatformAdmin(person))
      return yield* new PermissionDeniedError({
        message: "Only administrators can manage platform destinations.",
      })
  } else if (input.relayScope === "account") {
    if (!isPlatformAdmin(person)) {
      const grants = yield* listUserGrantsEffect(person.id)
      if (
        !grants.some(
          (g) =>
            g.resourceType === "relay" && grantHasPermission(g, "app.manage")
        )
      )
        return yield* new PermissionDeniedError({
          message: "You need App management access on a Relay.",
        })
    }
  } else {
    for (const relayId of input.relayScope)
      yield* requireRelayPermissionEffect({
        user: person,
        relayId,
        permission: "app.manage",
      })
  }
  if (
    input.allowPrivateNetwork &&
    !hasPlatformPermission(person, "platform.backups.manage-storage")
  )
    return yield* new PermissionDeniedError({
      message: "Private network access requires storage management permission",
    })
})

const createDestination = operation<z.infer<typeof appDestinationSchema>>()({
  name: "appDestination.create",
  doing: "Verifying an App destination",
  authorize: ({ user, input }) =>
    Effect.gen(function* () {
      const person = yield* signedIn(user)
      yield* authorizeStorage(person, input)
      return {
        owner: person.id,
        id: yield* promiseEffect(() => reserveInstanceId("destination")),
      }
    }),
  locks: ({ context }) => [exclusive(`app-destinations:${context.owner}`)],
  run: ({ context, input }) =>
    addAppDestination(context.owner, context.id, input),
  audit: ({ context }) => ({ id: context.id, kind: "app-destination" }),
})

export const createAppDestination = createServerFn({ method: "POST" })
  .validator(appDestinationSchema)
  .handler(async ({ data }) =>
    runOperationPromise(createDestination, data, {
      user: await requireEligibleResourceUser(),
    })
  )

// Owners may erase an unused saved key even after losing Relay access.
// The transaction refuses to remove any connection an App still holds.
const forgetDestination = operation<{ id: string }>()({
  name: "appDestination.forget",
  doing: "Forgetting an App destination",
  authorize: ({ user }) => signedIn(user),
  locks: ({ input }) => [exclusive(`app-destinations:${input.id}`)],
  run: ({ context, input }) =>
    forgetAppDestination(context.id, input.id, isPlatformAdmin(context)),
  audit: ({ input }) => ({ id: input.id, kind: "app-destination" }),
})
export const deleteAppDestination = createServerFn({ method: "POST" })
  .validator(z.strictObject({ id: instanceIdSchema }))
  .handler(async ({ data }) =>
    runOperationPromise(forgetDestination, data, {
      user: await requireEligibleResourceUser(),
    })
  )

const forgetStorage = operation<{ id: string }>()({
  name: "appStorage.forget",
  doing: "Forgetting unused App storage",
  authorize: ({ user }) => signedIn(user),
  locks: ({ context }) => [exclusive(`app-destinations:${context.id}`)],
  run: ({ context, input }) => forgetAppStorage(context.id, input.id),
  audit: ({ input }) => ({ id: input.id, kind: "app-storage" }),
})

export const forgetUnusedStorage = createServerFn({ method: "POST" })
  .validator(z.strictObject({ id: z.string().regex(/^[a-f0-9]{32}$/u) }))
  .handler(async ({ data }) =>
    runOperationPromise(forgetStorage, data, {
      user: await requireEligibleResourceUser(),
    })
  )

const changeSchema = z.strictObject({
  id: instanceIdSchema,
  change: z.union([
    z.strictObject({ enabled: z.boolean() }),
    appDestinationSchema.pick({ accessKeyId: true, secretAccessKey: true }),
  ]),
})
const changeDestination = operation<z.infer<typeof changeSchema>>()<
  { synced: boolean },
  | CredentialError
  | DatabaseError
  | InvalidRequestError
  | PermissionDeniedError
  | BackupStorageError,
  Database,
  AuthenticatedUser
>({
  name: "appDestination.change",
  doing: "Updating App storage access",
  authorize: ({ user, input }) =>
    Effect.gen(function* () {
      const person = yield* signedIn(user)
      const required = yield* destinationAccess(
        person.id,
        input.id,
        input.change
      )
      if (required) yield* authorizeStorage(person, required)
      return person
    }),
  locks: ({ input }) => [exclusive(`app-destinations:${input.id}`)],
  run: ({ context, input }) =>
    changeAppDestination(
      context.id,
      input.id,
      input.change,
      isPlatformAdmin(context)
    ),
  audit: ({ input }) => ({ id: input.id, kind: "app-destination" }),
})
export const updateAppDestination = createServerFn({ method: "POST" })
  .validator(changeSchema)
  .handler(async ({ data }) =>
    runOperationPromise(changeDestination, data, {
      user: await requireEligibleResourceUser(),
    })
  )
