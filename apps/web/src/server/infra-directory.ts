import { instanceIdSchema } from "@workspace/contracts"
import { z } from "zod"
import { createServerFn } from "@tanstack/react-start"
import { getRequest, setResponseHeader } from "@tanstack/react-start/server"
import { Schema } from "effect"

import { runAppEffect } from "@/effect/runtime"
import { serverSelectionLimit } from "@/lib/server-navigation"
import { requireEligibleResourceUser } from "@/server/auth"
import {
  readInfraRelayOptions,
  readInfraServerDirectory,
  readServerNavigation,
} from "@/server/infra-directory.server"

export const getInfraServerDirectory = createServerFn({
  method: "GET",
})
  .validator(z.array(instanceIdSchema).max(serverSelectionLimit).optional())
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    setResponseHeader("Cache-Control", "no-store")
    return runAppEffect(
      "Infra.directory.servers",
      readInfraServerDirectory(user, data),
      { signal: getRequest().signal }
    )
  })

const serverNavigationInput = Schema.decodeUnknownSync(
  Schema.Union([
    Schema.Struct({ serverId: Schema.String }),
    Schema.Struct({ selectedServerId: Schema.NullOr(Schema.String) }),
  ])
)

/**
 * The game server the sidebar opens and how many the user can reach. Pages
 * load this instead of the whole directory, so their HTML does not grow with
 * every game server the user can see.
 */
export const getServerNavigation = createServerFn({ method: "GET" })
  .validator(serverNavigationInput)
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    setResponseHeader("Cache-Control", "no-store")
    return runAppEffect("Infra.navigation", readServerNavigation(user, data), {
      signal: getRequest().signal,
    })
  })

export const getInfraRelayOptions = createServerFn({ method: "GET" })
  .validator(Schema.decodeUnknownSync(Schema.Literals(["app", "database"])))
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    setResponseHeader("Cache-Control", "no-store")
    return runAppEffect("Infra.directory", readInfraRelayOptions(user, data), {
      signal: getRequest().signal,
    })
  })
