import { createServerFn } from "@tanstack/react-start"
import { appIdSchema, relayIdSchema } from "@workspace/contracts"
import { z } from "zod"

import { runAppEffect } from "@/effect/runtime"
import {
  appRegistryLoginIdsSchema,
  createRegistryLoginSchema,
  updateRegistryLoginSchema,
} from "@/lib/registry-logins"
import { runOperationPromise } from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import {
  appRegistryLoginsFor,
  changeAppRegistryLogins,
  createRegistryLogin,
  deleteRegistryLogin,
  listRegistryLoginsFor,
  updateRegistryLogin,
} from "@/server/registry-logins.server"

const appInputSchema = z.strictObject({
  appId: appIdSchema,
  relayId: relayIdSchema,
})

/** The saved logins the viewer may use or manage, without passwords. */
export const getRegistryLogins = createServerFn({ method: "GET" }).handler(
  async () => {
    const user = await requireEligibleResourceUser()
    return runAppEffect("registryLogins.list", listRegistryLoginsFor(user))
  }
)

export const addRegistryLogin = createServerFn({ method: "POST" })
  .validator(createRegistryLoginSchema)
  .handler(async ({ data }) =>
    runOperationPromise(createRegistryLogin, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const changeRegistryLogin = createServerFn({ method: "POST" })
  .validator(updateRegistryLoginSchema)
  .handler(async ({ data }) =>
    runOperationPromise(updateRegistryLogin, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const removeRegistryLogin = createServerFn({ method: "POST" })
  .validator(z.strictObject({ id: z.uuid() }))
  .handler(async ({ data }) =>
    runOperationPromise(deleteRegistryLogin, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const getAppRegistryLogins = createServerFn({ method: "GET" })
  .validator(appInputSchema)
  .handler(async ({ data }) =>
    appRegistryLoginsFor(await requireEligibleResourceUser(), data)
  )

export const updateAppRegistryLogins = createServerFn({ method: "POST" })
  .validator(
    appInputSchema.extend({ registryLogins: appRegistryLoginIdsSchema })
  )
  .handler(async ({ data }) =>
    runOperationPromise(changeAppRegistryLogins, data, {
      user: await requireEligibleResourceUser(),
    })
  )
