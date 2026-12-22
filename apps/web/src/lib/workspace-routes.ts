/** The layout routes whose component is their pages' frame; see workspaceLayout. */
export const workspaceRoutes = {
  app: "/_app/app/$appId",
  automations: "/_app/automations",
  database: "/_app/db/$databaseId",
  relay: "/_app/relay/$relayId",
  server: "/_app/server/$serverId",
  tunnel: "/_app/tunnel/$tunnelId",
} as const
