import { createServerFn } from "@tanstack/react-start"
import { instanceIdSchema, tunnelIdSchema } from "@workspace/contracts"
import { z } from "zod"

import {
  getGatewayDeploymentsHandler,
  getTunnelDeploymentsHandler,
} from "@/server/app-deployments.server"

// A tunnel's deployments, each for one gateway or for every gateway of the
// tunnel at once. Its power and deploying it again are what every instance
// has (`server/instances.ts`), and its terminal and its logs go through the
// paths every kind shares, one gateway at a time.

const gatewayInputSchema = z.strictObject({ gatewayId: instanceIdSchema })
const tunnelInputSchema = z.strictObject({ tunnelId: tunnelIdSchema })
const beforeSchema = z
  .strictObject({ id: z.uuid(), startedAt: z.iso.datetime() })
  .optional()

/** One gateway's deployments, for whoever may read its logs. */
export const getGatewayDeployments = createServerFn({ method: "GET" })
  .validator(gatewayInputSchema.extend({ before: beforeSchema }))
  .handler(({ data }) => getGatewayDeploymentsHandler(data))

/** Every deployment of a tunnel's gateways the viewer may read the logs of. */
export const getTunnelDeployments = createServerFn({ method: "GET" })
  .validator(tunnelInputSchema.extend({ before: beforeSchema }))
  .handler(({ data }) => getTunnelDeploymentsHandler(data))
