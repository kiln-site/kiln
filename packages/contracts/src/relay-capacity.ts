import { z } from "zod"

import { resourceTypeSchema } from "./instance-kind.js"
import { observedResourceLimitsSchema } from "./resource-limits.js"

const bytes = z.number().int().nonnegative()

/** Memory or disk: what limits may assign, what they hold, and what's left. */
const relayReservedCapacitySchema = z.object({
  /** What limits may assign together: the total less the reserve. */
  poolBytes: bytes,
  /** What every instance's limits hold now. */
  allocatedBytes: bytes,
  /** What a new instance, or a raised limit, can still be given. */
  assignableBytes: bytes,
})

/** One instance's limits as the node counts them. */
export const relayCapacityInstanceSchema = z.object({
  kind: resourceTypeSchema,
  id: z.string().min(1),
  /** The limits that count; an App's are its containers' together. */
  limits: observedResourceLimitsSchema,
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
