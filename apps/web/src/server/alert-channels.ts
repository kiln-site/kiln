import { createServerFn } from "@tanstack/react-start"
import { z } from "zod"

import { listAlertChannelsEffect } from "@/effect/alert-channels"
import { runAppEffect } from "@/effect/runtime"
import {
  addAlertChannelSchema,
  alertMentionSchema,
  changeAlertChannelSchema,
  deleteAlertMentionSchema,
} from "@/lib/alert-channels"
import { runOperationPromise } from "@/operations/operation"
import {
  addAlertChannel,
  changeAlertChannel,
  deleteAlertChannel,
  deleteAlertMention,
  saveAlertMention,
  testAlertChannel,
} from "@/server/alert-channels.server"
import { requireEligibleResourceUser } from "@/server/auth"
import { requirePlatformAdministrator } from "@/server/platform-access.server"

const channelInput = z.strictObject({ id: z.uuid() })

/** Where alerts are sent for everyone, without the addresses. */
export const getAlertChannels = createServerFn({ method: "GET" }).handler(
  async () => {
    await requirePlatformAdministrator()
    return runAppEffect("alertChannels.list", listAlertChannelsEffect())
  }
)

export const connectAlertChannel = createServerFn({ method: "POST" })
  .validator(addAlertChannelSchema)
  .handler(async ({ data }) =>
    runOperationPromise(addAlertChannel, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const saveAlertChannel = createServerFn({ method: "POST" })
  .validator(changeAlertChannelSchema)
  .handler(async ({ data }) =>
    runOperationPromise(changeAlertChannel, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const sendAlertChannelTest = createServerFn({ method: "POST" })
  .validator(channelInput)
  .handler(async ({ data }) =>
    runOperationPromise(testAlertChannel, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const removeAlertChannel = createServerFn({ method: "POST" })
  .validator(channelInput)
  .handler(async ({ data }) =>
    runOperationPromise(deleteAlertChannel, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const keepAlertMention = createServerFn({ method: "POST" })
  .validator(alertMentionSchema)
  .handler(async ({ data }) =>
    runOperationPromise(saveAlertMention, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const removeAlertMention = createServerFn({ method: "POST" })
  .validator(deleteAlertMentionSchema)
  .handler(async ({ data }) =>
    runOperationPromise(deleteAlertMention, data, {
      user: await requireEligibleResourceUser(),
    })
  )
