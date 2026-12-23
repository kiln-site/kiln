import { Layer } from "effect"

import { deliverInvitation } from "@/lib/access-invitation-delivery"
import { deployAppOperation } from "@/lib/app-deployments.server"
import { githubSyncRunOperation } from "@/lib/github-sync.server"
import { emailNotifications } from "@/lib/notification-emails.server"
import { deleteResource, keepResource } from "@/lib/resource-deletion.server"
import { resourceMigration } from "@/lib/resource-migrations.server"
import { deleteTunnel } from "@/lib/tunnel-deletion.server"
import { rewriteTailscaleDns } from "@/lib/tunnel-dns.server"
import { pruneTunnelGateways } from "@/lib/tunnel-gateway-pruning.server"
import { scheduledKilnUpdate } from "@/server/schedule-kiln-update.server"

/**
 * Every workflow Hearth runs, registered with the engine when it starts. An
 * operation kind adds its handler here; one removed must stay until its
 * unfinished runs have drained.
 */
export const HearthWorkflows = Layer.mergeAll(
  scheduledKilnUpdate.layer,
  deliverInvitation.layer,
  emailNotifications.layer,
  deployAppOperation.layer,
  githubSyncRunOperation.layer,
  deleteResource.layer,
  keepResource.layer,
  resourceMigration.layer,
  deleteTunnel.layer,
  rewriteTailscaleDns.layer,
  pruneTunnelGateways.layer
)
