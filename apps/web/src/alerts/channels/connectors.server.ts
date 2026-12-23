import { discordConnector } from "@/alerts/channels/discord.server"
import type { AlertConnector } from "@/alerts/channels/connector"
import { webhookConnector } from "@/alerts/channels/webhook.server"
import type { AlertChannelType } from "@/lib/alert-channels"

// Each only ever gets an address its own schema read, so what kind of address
// it takes needn't be known here.
const connectors = {
  discord: discordConnector as AlertConnector,
  webhook: webhookConnector as AlertConnector,
} satisfies Record<AlertChannelType, AlertConnector>

export const alertConnector = (type: AlertChannelType): AlertConnector =>
  connectors[type]
