import { randomUUID } from "node:crypto"

import { Effect } from "effect"

import {
  addAlertChannelEffect,
  changeAlertChannelEffect,
  deleteAlertChannelEffect,
  deleteAlertMentionEffect,
  publishAlertChannelChange,
  saveAlertMentionEffect,
  testAlertChannelEffect,
} from "@/effect/alert-channels"
import type {
  AddAlertChannel,
  AlertMention,
  ChangeAlertChannel,
} from "@/lib/alert-channels"
import { exclusive, partKey } from "@/operations/lanes"
import { operation, platformAdministrator } from "@/operations/operation"

// Whoever is in a channel reads every alert sent there, whatever they may see
// in Kiln, so only those who run it choose where alerts go. The audit says
// that a channel changed, never its address.

const channelKey = (id: string) => `alert-channel:${id}`
const settingsLock = ({ id }: { id: string }) => [
  exclusive(partKey(channelKey(id), "settings")),
]
const audited = ({ input }: { input: { id: string } }) => ({
  id: input.id,
  kind: "alert-channel",
})

export const addAlertChannel = operation<AddAlertChannel>()({
  name: "alertChannel.add",
  doing: "Adding an alert channel",
  authorize: ({ user }) =>
    platformAdministrator(user).pipe(
      Effect.map((person) => ({ id: randomUUID(), person }))
    ),
  locks: () => [exclusive("alert-channels")],
  run: ({ context, input }) =>
    addAlertChannelEffect(context.id, context.person.id, input),
  audit: ({ context }) => ({ id: context.id, kind: "alert-channel" }),
  publish: publishAlertChannelChange,
})

export const changeAlertChannel = operation<ChangeAlertChannel>()({
  name: "alertChannel.change",
  doing: "Changing this alert channel",
  authorize: ({ user }) => platformAdministrator(user),
  locks: ({ input }) => settingsLock(input),
  run: ({ input }) => changeAlertChannelEffect(input),
  audit: audited,
  publish: publishAlertChannelChange,
})

export const testAlertChannel = operation<{ id: string }>()({
  name: "alertChannel.test",
  doing: "Testing this alert channel",
  authorize: ({ user }) => platformAdministrator(user),
  locks: ({ input }) => settingsLock(input),
  run: ({ input }) => testAlertChannelEffect(input.id),
  audit: audited,
  publish: publishAlertChannelChange,
})

export const deleteAlertChannel = operation<{ id: string }>()({
  name: "alertChannel.delete",
  doing: "Deleting this alert channel",
  authorize: ({ user }) => platformAdministrator(user),
  locks: ({ input }) => [exclusive(channelKey(input.id))],
  run: ({ input }) => deleteAlertChannelEffect(input.id),
  audit: audited,
  publish: publishAlertChannelChange,
})

const mentionLock = ({ input }: { input: { id: string } }) => [
  exclusive(`alert-mention:${input.id}`),
]
const auditedMention = ({ input }: { input: { id: string } }) => ({
  id: input.id,
  kind: "alert-mention",
})

export const saveAlertMention = operation<AlertMention>()({
  name: "alertMention.save",
  doing: "Saving this mention",
  authorize: ({ user }) => platformAdministrator(user),
  locks: mentionLock,
  run: ({ input }) => saveAlertMentionEffect(input),
  audit: auditedMention,
  publish: publishAlertChannelChange,
})

export const deleteAlertMention = operation<{ id: string }>()({
  name: "alertMention.delete",
  doing: "Deleting this mention",
  authorize: ({ user }) => platformAdministrator(user),
  locks: mentionLock,
  run: ({ input }) => deleteAlertMentionEffect(input.id),
  audit: auditedMention,
  publish: publishAlertChannelChange,
})
