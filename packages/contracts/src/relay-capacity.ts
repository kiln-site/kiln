import { z } from "zod"

import { resourceTypeSchema } from "./instance-kind.js"
import { observedResourceLimitsSchema } from "./resource-limits.js"

// How a Relay's node capacity stands (`relay.capacity.read`), counted the
// way the Relay checks every limit it's asked for. Memory and disk limits
// are reserved: each counts against the node's pool, running or stopped,
// and no limit counts nothing. CPU is shared, so a CPU limit only has to
// fit the node's cores.

const bytes = z.number().int().nonnegative()

/** Memory or disk: the node's, what limits may assign, and what's left. */
const relayReservedCapacitySchema = z.object({
  /** The node's whole memory, or its data filesystem's size. */
  totalBytes: bytes,
  /** What no limit may assign, kept for Kiln and the OS. */
  reservedBytes: bytes,
  /** What limits may assign together: the total less the reserve. */
  poolBytes: bytes,
  /** What every instance's limits hold now. */
  allocatedBytes: bytes,
  allocatedRunningBytes: bytes,
  allocatedStoppedBytes: bytes,
  /** What a new instance, or a raised limit, can still be given. */
  assignableBytes: bytes,
})

/** One instance's limits as the node counts them. */
export const relayCapacityInstanceSchema = z.object({
  kind: resourceTypeSchema,
  id: z.string().min(1),
  /** Whether it runs now. A stopped instance holds its limits too. */
  running: z.boolean(),
  /** The limits that count; an App's are its containers' together. */
  limits: observedResourceLimitsSchema,
  /**
   * A game server's limits saved for its next restart. Until then it holds
   * the larger of these and the ones it runs with.
   */
  pendingLimits: observedResourceLimitsSchema.nullable(),
})

export const relayCapacitySchema = z.object({
  memory: relayReservedCapacitySchema,
  disk: relayReservedCapacitySchema,
  cpu: z.object({
    cores: z.number().int().positive(),
    /** The most any one CPU limit may be. */
    limitMillis: z.number().int().positive(),
    /** Every CPU limit together, which may exceed the node's cores. */
    allocatedMillis: z.number().int().nonnegative(),
  }),
  instances: z.array(relayCapacityInstanceSchema),
})

export type RelayCapacity = z.infer<typeof relayCapacitySchema>
export type RelayCapacityInstance = z.infer<typeof relayCapacityInstanceSchema>
