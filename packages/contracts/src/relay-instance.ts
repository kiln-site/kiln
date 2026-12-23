import { z } from "zod"

import {
  brickIdSchema,
  brickInputValueSchema,
  brickSourceSchema,
} from "./brick-recipe.js"
import {
  databaseIdSchema,
  instanceIdSchema,
  relayIdSchema,
} from "./instance-id.js"
import { resourceKindSchema } from "./instance-kind.js"
import { relayInstanceLifecycleEventSchema } from "./instance-lifecycle.js"
import { MAXIMUM_PORT_NAME_LENGTH } from "./instance-limits.js"
import { relayInstanceStateReasonSchema } from "./instance-state-reason.js"
import { resourceLimitsSchema } from "./resource-limits.js"

// What a Relay reports of a game server and of its node, which Hearth's
// browser code reads on every page.

export const relayObservedStateSchema = z
  .enum([
    "offline",
    "stopped",
    "provisioning",
    "starting",
    "running",
    "stopping",
    "failed",
  ])
  .transform((state) => (state === "offline" ? ("stopped" as const) : state))

export const relayDesiredStateSchema = z.enum(["stopped", "running"])

// Every kind of instance provisions through the same steps: it waits for
// Hearth to claim it, waits its turn, prepares its storage and network,
// pulls its image, creates its container, and finishes setting up.
export const provisioningKindSchema = resourceKindSchema

export const provisioningWorkPhaseSchema = z.enum([
  "preparing",
  "pulling_image",
  "creating_container",
  "finalizing",
])

export const provisioningPhaseSchema = z.enum([
  "awaiting_claim",
  "queued",
  ...provisioningWorkPhaseSchema.options,
  "failed",
])

export const provisioningStateSchema = z
  .object({
    attempt: z.number().int().nonnegative(),
    error: z.string().max(2_048).nullable(),
    failedPhase: provisioningWorkPhaseSchema.optional(),
    phase: provisioningPhaseSchema,
  })
  .strict()

export const relayInstanceProvisioningSchema = provisioningStateSchema

export const relayInstanceRecoverySchema = z
  .object({
    attempt: z.number().int().nonnegative(),
    exitCode: z.number().int().nullable(),
    maxAttempts: z.number().int().nonnegative(),
    nextAttemptAt: z.string().datetime().nullable(),
    oomKilled: z.boolean(),
    phase: z.enum(["pending", "restarting", "failed"]),
    reason: z.enum([
      "clean_exit",
      "process_exit",
      "out_of_memory",
      "start_failed",
    ]),
    runtimeMs: z.number().int().nonnegative().nullable(),
  })
  .strict()

// A v1 variable's value and a v2 input's are the same thing.
export const brickVariableValueSchema = brickInputValueSchema
export const DEFAULT_INSTANCE_DISK_LIMIT_BYTES = 5 * 1024 ** 3

const relayDiskLimitBytesSchema = z
  .number()
  .int()
  .nonnegative()
  .transform((bytes) =>
    bytes === 0 ? DEFAULT_INSTANCE_DISK_LIMIT_BYTES : bytes
  )
  .default(DEFAULT_INSTANCE_DISK_LIMIT_BYTES)

export const brickVariableValuesSchema = z.record(
  z.string().regex(/^[a-z][a-z0-9_]{0,47}$/u),
  brickVariableValueSchema
)

export const relayInstanceResourcesSchema = z.object({
  sampledAt: z.string().datetime(),
  cpu: z.object({
    capacityPercent: z.number().positive().default(100),
    percent: z.number().nonnegative(),
  }),
  memory: z.object({
    totalBytes: z.number().nonnegative(),
    usedBytes: z.number().nonnegative(),
    percent: z.number().nonnegative(),
  }),
  storage: z.object({
    totalBytes: z.number().nonnegative(),
    usedBytes: z.number().nonnegative().nullable(),
    percent: z.number().nonnegative().nullable(),
    nodeTotalBytes: z.number().nonnegative().default(0),
    nodeUsedBytes: z.number().nonnegative().default(0),
    nodePercent: z.number().nonnegative().default(0),
  }),
  network: z
    .object({
      receivedBytes: z.number().nonnegative(),
      sentBytes: z.number().nonnegative(),
      receivedBytesPerSecond: z.number().nonnegative(),
      sentBytesPerSecond: z.number().nonnegative(),
    })
    .optional(),
})

// What the Relay applied; `null` means no limit.
export const relayInstanceLimitsSchema = z.object({
  cpuMillis: z.number().int().positive().nullable().default(null),
  diskBytes: relayDiskLimitBytesSchema.nullable(),
  memoryBytes: z
    .number()
    .int()
    .nonnegative()
    .nullable()
    .transform((bytes) => (bytes === 0 ? null : bytes)),
})

export const relayInstancePortIdSchema = z
  .string()
  .regex(
    /^(?:primary|brick-[a-z0-9][a-z0-9-]{0,31}|[a-f0-9]{8})$/u,
    "Port allocation ID is invalid"
  )

export const relayInstancePortNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAXIMUM_PORT_NAME_LENGTH)

export const relayInstancePortProtocolSchema = z.enum(["tcp", "udp", "both"])

const relayInstancePortConfigurationSchema = z
  .object({
    internalPort: z.number().int().min(1).max(65_535),
    name: relayInstancePortNameSchema,
    protocol: relayInstancePortProtocolSchema,
  })
  .strict()

export const relayInstancePortInputSchema = relayInstancePortConfigurationSchema
  .extend({
    externalPort: z.number().int().min(1).max(65_535).optional(),
    id: relayInstancePortIdSchema.optional(),
    leaseId: z
      .string()
      .regex(/^[a-f0-9]{32}$/u)
      .optional(),
  })
  .superRefine((input, context) => {
    if ((input.externalPort === undefined) !== (input.leaseId === undefined)) {
      context.addIssue({
        code: "custom",
        message: "Public port reservations must include their lease",
        path: [input.externalPort === undefined ? "externalPort" : "leaseId"],
      })
    }
  })

export const relayInstancePendingPrimaryPortSchema =
  relayInstancePortConfigurationSchema.extend({
    id: z.literal("primary"),
  })

export const relayInstancePortMetadataSchema =
  relayInstancePortConfigurationSchema.extend({
    id: relayInstancePortIdSchema,
    kind: z.enum(["primary", "brick", "custom"]),
  })

export const relayInstancePortAllocationSchema =
  relayInstancePortMetadataSchema.extend({
    externalPort: z.number().int().min(1).max(65_535),
  })

function relayInstancePortArraySchema<
  Port extends z.ZodType<{
    id?: string
    internalPort: number
    protocol: string
  }>,
>(port: Port) {
  return z
    .array(port)
    .min(1)
    .max(16)
    .superRefine((ports, context) => {
      const ids = new Set<string>()
      const bindings = new Set<string>()
      for (const [index, allocation] of ports.entries()) {
        if (allocation.id) {
          if (ids.has(allocation.id)) {
            context.addIssue({
              code: "custom",
              message: "Port allocation IDs must be unique",
              path: [index, "id"],
            })
          }
          ids.add(allocation.id)
        }
        const protocols =
          allocation.protocol === "both"
            ? ["tcp", "udp"]
            : [allocation.protocol]
        for (const protocol of protocols) {
          const binding = `${protocol}:${allocation.internalPort}`
          if (bindings.has(binding)) {
            context.addIssue({
              code: "custom",
              message: "Internal port and protocol combinations must be unique",
              path: [index, "internalPort"],
            })
          }
          bindings.add(binding)
        }
      }
    })
}

export const relayInstancePortInputsSchema = relayInstancePortArraySchema(
  relayInstancePortInputSchema
)

export const relayInstancePortMetadataListSchema = relayInstancePortArraySchema(
  relayInstancePortMetadataSchema
)

export const relayInstancePortAllocationsSchema = relayInstancePortArraySchema(
  relayInstancePortAllocationSchema
)

export const relaySavedDatabaseConnectionSchema = z.object({
  databaseId: databaseIdSchema,
  relayId: relayIdSchema,
})

export const relayInstanceSchema = z.object({
  id: instanceIdSchema,
  name: z.string().min(1),
  game: z.string().min(1),
  implementation: z.string().min(1),
  version: z.string().min(1),
  javaVersion: z.string().min(1),
  connectAddress: z.string().min(1),
  service: z.string().min(1),
  directory: z.string().min(1),
  // The server's folder on the Relay's host. Absent from older Relays.
  hostDirectory: z.string().min(1).optional(),
  desiredState: relayDesiredStateSchema,
  observedState: relayObservedStateSchema,
  stateReason: relayInstanceStateReasonSchema.nullable().default(null),
  databaseConnectionWarnings: z.array(z.string()).optional(),
  savedDatabaseConnections: z
    .array(relaySavedDatabaseConnectionSchema)
    .optional(),
  recovery: relayInstanceRecoverySchema.nullable().default(null),
  lifecycle: z.array(relayInstanceLifecycleEventSchema).default([]),
  containerId: z.string().nullable(),
  status: z.string(),
  brickId: brickIdSchema.optional(),
  brickFormat: z.string().min(1).optional(),
  // Which revision of its Brick's recipe it was installed from.
  brickRevision: z.number().int().min(1).optional(),
  // What its Brick says it is. Anything that depends on what an instance is
  // reads these, never its Brick's ID or how its network is set up.
  brickKind: z.enum(["game-server", "database", "app"]).optional(),
  brickType: z.string().min(1).max(32).optional(),
  // Whether its Brick says its console completes commands.
  brickConsoleCompletion: z.boolean().optional(),
  // As containers are labelled and backups record it. It follows from the
  // type: `minecraft-backend` for `minecraft`, `direct` for anything else.
  brickNetworkMode: z.enum(["direct", "minecraft-backend"]).optional(),
  brickPrimaryPort: z.number().int().min(1).max(65_535).optional(),
  brickPrimaryPortProtocol: relayInstancePortProtocolSchema.optional(),
  brickSupportsSrv: z.boolean().default(false),
  brickSource: brickSourceSchema.optional(),
  brickSnapshotSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  publicHost: z.string().min(1).max(253).optional(),
  publicPort: z.number().int().min(1).max(65_535).optional(),
  pendingPrimaryPort: relayInstancePendingPrimaryPortSchema.optional(),
  ports: relayInstancePortAllocationsSchema.or(z.tuple([])).default([]),
  variables: brickVariableValuesSchema.optional(),
  managedByRelay: z.boolean().default(false),
  // Limits saved since its container was made, which it takes when it next
  // restarts. Absent when `limits` are the ones saved.
  pendingLimits: resourceLimitsSchema.optional(),
  limits: relayInstanceLimitsSchema.default({
    cpuMillis: null,
    diskBytes: DEFAULT_INSTANCE_DISK_LIMIT_BYTES,
    memoryBytes: null,
  }),
  resources: relayInstanceResourcesSchema.nullable().default(null),
  provisioning: relayInstanceProvisioningSchema.optional(),
})

export const relayNodeCapabilitySchema = z.enum([
  "schedule-continue-on-failure",
  "tailscale-stacks",
  "tailscale-staged-removal",
])

/**
 * The phase of an update that waits for what its Relay would cut off
 * (`relayWorkSchema`). Its Relay carries on as usual until it's over.
 */
export const updateWaitingPhase = "waitForWork"

/** The longest an update or a restart waits for that, however long it takes. */
export const longestWorkWaitMs = 10 * 60_000

/**
 * A Hearth or Relay update a Relay ran, from its own records. Its result
 * outlives the Hearth that asked for it, so a Hearth replaced mid-update
 * learns how it went from the Relay instead of the lost reply.
 */
export const relaySystemUpdateSchema = z.object({
  id: z.uuid(),
  component: z.enum(["hearth", "relay"]),
  error: z.string().max(2_000).nullable(),
  finishedAt: z.string().datetime().nullable(),
  phase: z.string().max(100).optional(),
  /** The Hearth request that started it, when Hearth named one. */
  requestId: z.uuid().optional(),
  startedAt: z.string().datetime(),
  status: z.enum(["failed", "running", "succeeded"]),
  version: z.string().min(1).max(100),
})

/** What a Relay may wait to begin until its work finishes. */
export const relayWorkWaitBeforeSchema = z.enum([
  "update",
  "restart",
  "hostRestart",
])

/**
 * What a Relay would cut off by restarting: deployments of any kind, an
 * instance's first included, and restores.
 */
export const relayWorkSchema = z.object({
  deployments: z.number().int().nonnegative(),
  restores: z.number().int().nonnegative(),
  /** What waits for them to finish, and until when at the latest. */
  wait: z
    .object({
      before: relayWorkWaitBeforeSchema,
      until: z.string().datetime(),
    })
    .nullable(),
})

export const relayNodeSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  version: z.string().min(1),
  capabilities: z.array(relayNodeCapabilitySchema).default([]),
  canProvisionInstances: z.boolean().default(true),
  platform: z.string().min(1),
  arch: z.string().min(1),
  uptimeSeconds: z.number().nonnegative().nullable().default(null),
  startedAt: z.string().datetime().nullable().default(null),
  /**
   * When the node itself booted, to the minute. Absent from Relays that
   * predate it. `startedAt` and `uptimeSeconds` are the Relay's own.
   */
  bootedAt: z.string().datetime().optional(),
  cpu: z.object({
    cores: z.number().int().positive(),
    /** One-minute load as a percentage of all cores, not 100% per core. */
    loadPercent: z.number().min(0),
    /**
     * Like "AMD EPYC 7763 64-Core Processor". Absent when the CPU doesn't
     * say, and from Relays that predate it.
     */
    model: z.string().min(1).max(200).optional(),
  }),
  memory: z.object({
    /**
     * What instances' limits may assign, after what's left for Kiln and the
     * OS. Absent from Relays that predate it, which an update reaches.
     */
    assignableBytes: z.number().nonnegative().optional(),
    totalBytes: z.number().nonnegative(),
    usedBytes: z.number().nonnegative(),
    /**
     * The ceiling on the node's workloads together. Absent from Relays that
     * predate it, which an update reaches.
     */
    workloadLimit: z
      .object({
        /** The limit in force, or null when workloads have none. */
        limitBytes: z.number().nonnegative().nullable(),
        /** The limit the node's reserve asks for. */
        targetBytes: z.number().nonnegative(),
        /** Running workloads outside it, which it doesn't hold. */
        outsideCount: z.number().int().nonnegative(),
      })
      .optional(),
  }),
  storage: z.object({
    totalBytes: z.number().nonnegative(),
    usedBytes: z.number().nonnegative(),
    /** Present only when the backing partition is much larger than the filesystem. */
    largerPartitionBytes: z.number().int().positive().optional(),
  }),
  docker: z.object({
    available: z.boolean(),
    version: z.string().nullable(),
  }),
  /**
   * The host's operating system as Docker reports it, like "Ubuntu 24.04.1
   * LTS". Absent when Docker can't say, and from Relays that predate it.
   */
  operatingSystem: z.string().min(1).max(200).optional(),
  connectedAt: z.string().datetime(),
  /**
   * The Relay's own usage, sampled like a server's: its container's CPU and
   * memory, and everything Kiln keeps in the Relay's data directory measured
   * against the node's disk. Absent until the first sample, and from Relays
   * that predate it.
   */
  relayResources: relayInstanceResourcesSchema.optional(),
  /**
   * The latest update of each container this Relay updates (itself, and
   * Hearth when it shares the Docker host), running or finished. Absent from
   * Relays that predate it.
   */
  updates: z.array(relaySystemUpdateSchema).max(8).optional(),
  /**
   * What a restart of the Relay would cut off now. Absent from Relays that
   * predate it, which an update reaches.
   */
  work: relayWorkSchema.optional(),
})

export type RelayDesiredState = z.infer<typeof relayDesiredStateSchema>
export type BrickVariableValue = z.infer<typeof brickVariableValueSchema>
export type RelayInstanceProvisioning = z.infer<
  typeof relayInstanceProvisioningSchema
>
export type ProvisioningKind = z.infer<typeof provisioningKindSchema>
export type ProvisioningPhase = z.infer<typeof provisioningPhaseSchema>
export type ProvisioningWorkPhase = z.infer<typeof provisioningWorkPhaseSchema>
export type ProvisioningState = z.infer<typeof provisioningStateSchema>
export type RelayObservedState = z.infer<typeof relayObservedStateSchema>
export type RelayInstanceRecovery = z.infer<typeof relayInstanceRecoverySchema>
export type RelayInstanceResources = z.infer<
  typeof relayInstanceResourcesSchema
>
export type RelayInstanceLimits = z.infer<typeof relayInstanceLimitsSchema>
export type RelayInstancePortInput = z.infer<
  typeof relayInstancePortInputSchema
>
export type RelayInstancePendingPrimaryPort = z.infer<
  typeof relayInstancePendingPrimaryPortSchema
>
export type RelayInstancePortProtocol = z.infer<
  typeof relayInstancePortProtocolSchema
>
export type RelayInstancePortMetadata = z.infer<
  typeof relayInstancePortMetadataSchema
>
export type RelayInstancePortAllocation = z.infer<
  typeof relayInstancePortAllocationSchema
>
export type RelayInstance = z.infer<typeof relayInstanceSchema>
export type RelayNode = z.infer<typeof relayNodeSchema>
export type RelayWork = z.infer<typeof relayWorkSchema>
export type RelayWorkWait = NonNullable<RelayWork["wait"]>
export type RelaySystemUpdate = z.infer<typeof relaySystemUpdateSchema>
