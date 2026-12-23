import { z } from "zod"

/**
 * Relays watching Kiln (docs/kiln-watch.md). Hearth can't say that it's down,
 * so it hands some Relays what to say in its place: push messages for its
 * administrators' devices, already encrypted and signed, that a Relay sends
 * as they are once Kiln has stopped answering it.
 */

/** Why a Relay says Kiln isn't working. */
export const kilnOutageKindSchema = z.enum([
  /** Hearth's own container, beside this Relay, isn't working. */
  "stopped",
  /** Kiln's address doesn't answer this Relay as it did. */
  "unreachable",
])
export type KilnOutageKind = z.infer<typeof kilnOutageKindSchema>

/** One push message for one device, as its push service takes it. */
export const kilnSealedPushSchema = z
  .object({
    /** Base64. Only the device can read it. */
    body: z.string().min(1).max(8_192),
    headers: z.record(z.string().max(100), z.string().max(2_048)),
  })
  .strict()
export type KilnSealedPush = z.infer<typeof kilnSealedPushSchema>

const device = {
  endpoint: z.url({ protocol: /^https$/u }).max(2_048),
}

/** How many devices a Relay is given messages for. */
export const kilnWatchDeviceLimit = 100

export const kilnWatchSchema = z
  .object({
    /** Hearth runs in a container beside this Relay. */
    besideHearth: z.boolean(),
    devices: z
      .array(
        z
          .object({
            ...device,
            stopped: kilnSealedPushSchema,
            unreachable: kilnSealedPushSchema,
          })
          .strict()
      )
      .max(kilnWatchDeviceLimit),
    /** When push services stop taking the messages, in Hearth's time. */
    expiresAt: z.number().int(),
    /** Where people open Kiln. */
    url: z.url({ protocol: /^https?$/u }).max(2_048),
  })
  .strict()
export type KilnWatch = z.infer<typeof kilnWatchSchema>

const installationId = z.string().min(1).max(120)

/** What Hearth sends a Relay (`relay.kiln-watch.write`); null to not watch. */
export const relayKilnWatchWriteSchema = z
  .object({ installationId, watch: kilnWatchSchema.nullable() })
  .strict()
export type RelayKilnWatchWrite = z.infer<typeof relayKilnWatchWriteSchema>

/** Hearth is stopping, as for an update, and means to be back shortly. */
export const relayKilnWatchHoldSchema = z.object({ installationId }).strict()
export type RelayKilnWatchHold = z.infer<typeof relayKilnWatchHoldSchema>

/** Messages to send now (`relay.kiln-watch.test`), to see that they arrive. */
export const relayKilnWatchTestSchema = z
  .object({
    installationId,
    pushes: z
      .array(kilnSealedPushSchema.extend(device).strict())
      .min(1)
      .max(kilnWatchDeviceLimit),
  })
  .strict()
export type RelayKilnWatchTest = z.infer<typeof relayKilnWatchTestSchema>

export const relayKilnWatchTestResultSchema = z
  .object({ delivered: z.number().int().nonnegative() })
  .strict()

/** An outage a Relay told of, or would have, had anyone's device been set up. */
export const kilnOutageSchema = z
  .object({
    /** What was wrong, in a line. */
    detail: z.string().min(1).max(200),
    id: z.uuid(),
    kind: kilnOutageKindSchema,
    since: z.number().int(),
    /** When Kiln answered again, or null while it doesn't. */
    until: z.number().int().nullable(),
  })
  .strict()
export type KilnOutage = z.infer<typeof kilnOutageSchema>

/** Asks how Kiln looks, which only its own Hearth may. */
export const relayKilnWatchReadSchema = z.object({ installationId }).strict()
export type RelayKilnWatchRead = z.infer<typeof relayKilnWatchReadSchema>

/** How Kiln looks from a Relay (`relay.kiln-watch.read`). */
export const relayKilnWatchStatusSchema = z
  .object({
    /** The Relay's clock, which its other times go by. */
    at: z.number().int(),
    /**
     * Whether Kiln's address has answered this Relay, so that it would notice
     * when it doesn't.
     */
    addressKnown: z.boolean(),
    /** Its newest outage, if it had one. */
    outage: kilnOutageSchema.nullable(),
    /** What's wrong, for `blind` and `down`. */
    problem: z.string().max(200).nullable(),
    /**
     * `blind` is watching without being able to tell. `recovering` is Kiln
     * working again, but not for long enough to say that its outage is over.
     */
    state: z.enum([
      "off",
      "waiting",
      "watching",
      "blind",
      "down",
      "recovering",
    ]),
  })
  .strict()
export type RelayKilnWatchStatus = z.infer<typeof relayKilnWatchStatusSchema>
