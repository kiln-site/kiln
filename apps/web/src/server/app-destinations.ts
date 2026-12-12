import { createServerFn } from "@tanstack/react-start"
import { Effect } from "effect"
import { z } from "zod"
import { instanceIdSchema } from "@workspace/contracts"
import { appDestinationSchema } from "@/lib/app-destination"
import {
  listAppDestinations,
  addAppDestination,
  forgetAppDestination,
} from "@/effect/app-destinations"
import { PermissionDeniedError } from "@/effect/errors"
import { runAppEffect } from "@/effect/runtime"
import { reserveInstanceId } from "@/lib/instance-ids.server"
import { promiseEffect } from "@/effect/promise"
import { hasPlatformPermission } from "@/lib/access-control"
import { exclusive } from "@/operations/lanes"
import {
  operation,
  runOperationPromise,
  signedIn,
} from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"

export const getAppDestinations = createServerFn({ method: "GET" }).handler(
  async () => {
    const user = await requireEligibleResourceUser()
    const { setResponseHeader } = await import("@tanstack/react-start/server")
    setResponseHeader("Cache-Control", "no-store")
    return runAppEffect("appDestinations.list", listAppDestinations(user.id))
  }
)

const createDestination = operation<z.infer<typeof appDestinationSchema>>()({
  name: "appDestination.create",
  doing: "Verifying an App destination",
  authorize: ({ user, input }) =>
    Effect.gen(function* () {
      const person = yield* signedIn(user)
      if (
        input.allowPrivateNetwork &&
        !hasPlatformPermission(person, "platform.backups.manage-storage")
      )
        return yield* new PermissionDeniedError({
          message:
            "Private network access requires storage management permission",
        })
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

const forgetDestination = operation<{ id: string }>()({
  name: "appDestination.forget",
  doing: "Forgetting an App destination",
  authorize: ({ user }) => signedIn(user),
  locks: ({ context }) => [exclusive(`app-destinations:${context.id}`)],
  run: ({ context, input }) => forgetAppDestination(context.id, input.id),
  audit: ({ input }) => ({ id: input.id, kind: "app-destination" }),
})
export const deleteAppDestination = createServerFn({ method: "POST" })
  .validator(z.strictObject({ id: instanceIdSchema }))
  .handler(async ({ data }) =>
    runOperationPromise(forgetDestination, data, {
      user: await requireEligibleResourceUser(),
    })
  )
