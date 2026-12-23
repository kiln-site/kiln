import { z } from "zod"

import { appServiceNameSchema } from "./app-keys.js"
import { instanceIdSchema } from "./instance-id.js"

/**
 * The log drain: where an installation keeps its logs for longer than the
 * containers that print them do. Hearth's database holds the one the
 * installation has, and sends every Relay what it needs to reach it; each
 * Relay runs a collector (Grafana Alloy) that sends the logs of its
 * containers, and of its machine, there itself. See docs/log-drain.md.
 */

// What Grafana Loki takes logs on.
export const LOKI_PUSH_PATH = "/loki/api/v1/push"
export const LOKI_PORT = 3100

// Nothing here has a use for a line break, and one in a credential would
// end the header it's sent in.
const line = (maximum: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(maximum)
    .refine((value) => !/[\p{Cc}\p{Cs}]/u.test(value), "Use one line of text")

const secret = line(4_096)

/**
 * An http or https address. Credentials have fields of their own, so an
 * address with some in it is refused rather than shown to whoever reads it.
 */
export const logDrainUrlSchema = line(2_048).refine((value) => {
  if (!URL.canParse(value)) return false
  const url = new URL(value)
  return (
    /^https?:$/u.test(url.protocol) &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  )
}, "Enter an http or https address with no credentials in it, such as https://loki.example.com")

const portSchema = z.number().int().min(1).max(65_535)
const tenantSchema = line(150)

/** An App that takes logs, and what on it does. */
const appDestinationSchema = z.object({
  appId: instanceIdSchema,
  kind: z.literal("app"),
  /** Null to use what its Brick is known to take logs on. */
  listener: z
    .object({ port: portSchema, service: appServiceNameSchema })
    .nullable(),
})

const lokiBase = {
  kind: z.literal("loki"),
  /** The Loki tenant (`X-Scope-OrgID`), for a Loki that has several. */
  tenantId: tenantSchema.nullable(),
  url: logDrainUrlSchema,
}

/** The drain as Hearth keeps it, credentials included. Never the browser's. */
export const logDrainSchema = z.object({
  destination: z.discriminatedUnion("kind", [
    appDestinationSchema,
    z.object({
      ...lokiBase,
      auth: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("none") }),
        z.object({
          kind: z.literal("basic"),
          password: secret,
          username: line(512),
        }),
        z.object({ kind: z.literal("bearer"), token: secret }),
      ]),
    }),
  ]),
  /** Whether containers Kiln doesn't manage send theirs too. */
  otherContainers: z.boolean(),
  /** Whether each Relay's machine sends its own logs too. */
  systemLogs: z.boolean(),
})
export type LogDrain = z.infer<typeof logDrainSchema>

/** Someone's change to it; a null secret keeps the one that's saved. */
export const logDrainWriteSchema = z.object({
  destination: z.discriminatedUnion("kind", [
    appDestinationSchema,
    z.object({
      ...lokiBase,
      auth: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("none") }),
        z.object({
          kind: z.literal("basic"),
          password: secret.nullable(),
          username: line(512),
        }),
        z.object({ kind: z.literal("bearer"), token: secret.nullable() }),
      ]),
    }),
  ]),
  otherContainers: z.boolean(),
  systemLogs: z.boolean(),
})
export type LogDrainWrite = z.infer<typeof logDrainWriteSchema>

/** What one Relay is to send its logs to. */
export const relayLogDrainSchema = z
  .object({
    address: z.discriminatedUnion("kind", [
      /** An App on this Relay, which it reaches over the App's own network. */
      z.object({
        appId: instanceIdSchema,
        kind: z.literal("app"),
        port: portSchema,
        service: appServiceNameSchema,
      }),
      z.object({ kind: z.literal("url"), url: logDrainUrlSchema }),
    ]),
    auth: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("none") }),
      z.object({
        kind: z.literal("basic"),
        password: secret,
        username: line(512),
      }),
      z.object({ kind: z.literal("bearer"), token: secret }),
    ]),
    /** Which saved drain it comes from, for `keep` to name. */
    configuration: line(100),
    /**
     * What the Relay's instances are called, so their logs are found by the
     * names people know them by.
     */
    instances: z
      .array(z.object({ id: instanceIdSchema, name: z.string().max(500) }))
      .max(20_000),
    otherContainers: z.boolean(),
    /** Loki's own push API, or OTLP over HTTP, which a collector takes. */
    protocol: z.enum(["loki", "otlp"]),
    systemLogs: z.boolean(),
    tenantId: tenantSchema.nullable(),
  })
  .refine(
    ({ auth, protocol, tenantId }) =>
      protocol === "loki" || (auth.kind !== "basic" && tenantId === null),
    "OTLP takes a bearer token or no credentials"
  )
export type RelayLogDrain = z.infer<typeof relayLogDrainSchema>

/** What Hearth sends a Relay (`relay.log-drain.write`); null for no drain. */
export const relayLogDrainWriteSchema = z.object({
  drain: relayLogDrainSchema.nullable(),
  /**
   * While Hearth can't tell an App's address, there's no drain to send. A
   * Relay that has one of this configuration goes on with it, and any other
   * it has is turned off.
   */
  keep: line(100).nullable(),
  /** The installation it belongs to; a Relay of another refuses it. */
  installationId: z.string().min(1).max(120),
})
export type RelayLogDrainWrite = z.infer<typeof relayLogDrainWriteSchema>

/** How a Relay's collector is getting on (`relay.log-drain.read`). */
export const relayLogDrainStatusSchema = z.object({
  /**
   * Lines in batches that were refused, in whole or in part, since the
   * collector started. It doesn't send those again.
   */
  dropped: z.number().nonnegative(),
  /** Why logs aren't arriving, for `failing`. */
  problem: z.string().max(500).nullable(),
  /** Lines delivered since the collector started. */
  sent: z.number().nonnegative(),
  /**
   * `waiting` is running with nothing to say yet: it has just started, or
   * nothing has printed anything.
   */
  state: z.enum(["off", "waiting", "sending", "failing"]),
  /** Where the machine's own logs come from. */
  systemLogs: z.enum(["off", "journal", "files", "unavailable"]),
})
export type RelayLogDrainStatus = z.infer<typeof relayLogDrainStatusSchema>
