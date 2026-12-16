import { tunnelIdSchema } from "@workspace/contracts"
import { requireTunnelVisible } from "@/server/tunnel-access.server"
import { applyInstallTags } from "@/server/tags.server"
// The tunnels' server functions; what they run is in `tunnels.server.ts`.

import { reserveInstanceId } from "@/lib/instance-ids.server"
import { runAppEffect } from "@/effect/runtime"
import { verifyTailscaleOAuthCredentialEffect } from "@/effect/tailscale-api"
import { loadTunnelNameEffect } from "@/effect/tunnel-names"
import { type TailscaleOAuthCredential } from "@/effect/tunnels"
import { runOperationPromise } from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import { tunnelBricks } from "@/server/tunnel-bricks.server"
import { createServerFn } from "@tanstack/react-start"
import {
  approveTunnelHttpsOperation,
  approveTunnelHttpsSchema,
  addTunnelAliasOperation,
  configureTailscaleIntegrationOperation,
  configureTailscaleIntegrationSchema,
  connectTunnelOperation,
  createTunnelOperation,
  createTunnelSchema,
  inspectTailscaleControlPlane,
  loadTunnelCredential,
  loadTunnels,
  previewTailscaleIntegrationSchema,
  readHearthRoot,
  readTunnels,
  primaryTunnelNameSchema,
  removeTunnelAliasOperation,
  removeTunnelAliasSchema,
  removeTunnelOperation,
  removeTunnelSchema,
  renameTunnelMemberOperation,
  requireCompleteGatewayList,
  requireTunnelCreator,
  requireTailscaleAdministrator,
  saveTunnelOperation,
  saveTunnelSchema,
  setPrimaryTunnelNameOperation,
  syncTailscaleIntegrationOperation,
  syncTailscaleIntegrationSchema,
  tunnelAliasSchema,
  tunnelConnectionSchema,
  tunnelRenameSchema,
} from "@/server/tunnels.server"

export type {
  GatewayOverview,
  TunnelMemberName,
  TunnelOverview,
  TunnelsResult,
} from "@/server/tunnels.server"

export const getTunnelRoot = createServerFn({ method: "GET" })
  .validator(tunnelIdSchema)
  .handler(async ({ data: id }) => {
    await requireTunnelVisible(await requireEligibleResourceUser(), {
      id,
      kind: "tunnel",
    })
    return readHearthRoot()
  })

export const getTunnels = createServerFn({ method: "GET" }).handler(async () =>
  readTunnels(await requireEligibleResourceUser())
)

// The Bricks a gateway can be made from, for whoever is asked which.
export const getTunnelBricks = createServerFn({ method: "GET" }).handler(
  async () => {
    await requireEligibleResourceUser()
    return tunnelBricks()
  }
)

export const createTunnel = createServerFn({ method: "POST" })
  .validator(createTunnelSchema)
  .handler(async ({ data }) => {
    const user = requireTunnelCreator(await requireEligibleResourceUser())
    const id = await reserveInstanceId("tunnel")
    const { tags, ...created } = await runOperationPromise(
      createTunnelOperation,
      { ...data, id },
      { user }
    )
    return {
      ...created,
      ...(await applyInstallTags({ user }, [
        { id, tags, tagIds: data.tagIds },
      ])),
    }
  })

export const configureTailscaleIntegration = createServerFn({ method: "POST" })
  .validator(configureTailscaleIntegrationSchema)
  .handler(async ({ data }) =>
    runOperationPromise(configureTailscaleIntegrationOperation, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const previewTailscaleIntegration = createServerFn({ method: "POST" })
  .validator(previewTailscaleIntegrationSchema)
  .handler(async ({ data }) => {
    await requireTailscaleAdministrator()
    const result = await loadTunnels()
    requireCompleteGatewayList(result.unavailableRelays)
    const stack = result.tunnels.find(({ id }) => id === data.id)
    if (!stack) throw new Error("Tunnel not found")
    const verified = await runAppEffect(
      "tailscale.oauth.verify",
      verifyTailscaleOAuthCredentialEffect(data.clientId, data.clientSecret, [
        data.tag,
      ])
    )
    const credential = {
      ...verified,
      clientSecret: data.clientSecret,
    } satisfies TailscaleOAuthCredential
    return {
      credential: verified,
      inspection: await inspectTailscaleControlPlane(
        credential,
        { ...stack, domains: data.domains },
        stack.domains
      ),
    }
  })

export const getTailscaleIntegrationStatus = createServerFn({ method: "GET" })
  .validator(syncTailscaleIntegrationSchema)
  .handler(async ({ data }) => {
    await requireTailscaleAdministrator()
    const [credential, result] = await Promise.all([
      loadTunnelCredential(data.id),
      loadTunnels(),
    ])
    requireCompleteGatewayList(result.unavailableRelays)
    const stack = result.tunnels.find(({ id }) => id === data.id)
    if (!stack) throw new Error("Tunnel not found")
    return {
      inspection: await inspectTailscaleControlPlane(credential, stack),
      result,
    }
  })

export const syncTailscaleIntegration = createServerFn({ method: "POST" })
  .validator(syncTailscaleIntegrationSchema)
  .handler(async ({ data }) =>
    runOperationPromise(syncTailscaleIntegrationOperation, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const approveTunnelHttps = createServerFn({ method: "POST" })
  .validator(approveTunnelHttpsSchema)
  .handler(async ({ data }) =>
    runOperationPromise(approveTunnelHttpsOperation, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const saveTunnel = createServerFn({ method: "POST" })
  .validator(saveTunnelSchema)
  .handler(async ({ data }) =>
    runOperationPromise(saveTunnelOperation, data, {
      user: await requireEligibleResourceUser(),
    })
  )

/**
 * Connects a game server, an App's service or a database to a tunnel, or
 * disconnects it. It connects through the tunnel's gateway on its Relay,
 * made as it connects if the tunnel has none there, which waits on
 * Tailscale; the gateway goes when the last thing on its Relay leaves. It
 * takes changing the member's network and managing the tunnel.
 */
export const connectToTunnel = createServerFn({ method: "POST" })
  .validator(tunnelConnectionSchema)
  .handler(async ({ data }) =>
    runOperationPromise(connectTunnelOperation, data, {
      user: await requireEligibleResourceUser(),
    })
  )

/**
 * Renames the name a connected member was given as it connected. Its
 * aliases stay. It takes `instance.tunnel.rename` on the member.
 */
export const renameTunnelMember = createServerFn({ method: "POST" })
  .validator(tunnelRenameSchema)
  .handler(async ({ data }) =>
    runOperationPromise(renameTunnelMemberOperation, data, {
      user: await requireEligibleResourceUser(),
    })
  )

/** Gives a connected member another name in its tunnel. */
export const addTunnelAlias = createServerFn({ method: "POST" })
  .validator(tunnelAliasSchema)
  .handler(async ({ data }) =>
    runOperationPromise(addTunnelAliasOperation, data, {
      user: await requireEligibleResourceUser(),
    })
  )

/** Takes away one of a member's aliases. Its generated name stays. */
export const removeTunnelAlias = createServerFn({ method: "POST" })
  .validator(removeTunnelAliasSchema)
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    const name = await runAppEffect(
      "tunnelNames.load",
      loadTunnelNameEffect(data.id)
    )
    if (!name) throw new Error("That name is gone")
    return runOperationPromise(
      removeTunnelAliasOperation,
      { ...data, tunnelId: name.tunnelId },
      { user }
    )
  })

/**
 * Makes one of a game server's or an App's names in a tunnel its primary
 * address, in place of its join address or domain. A database has none.
 */
export const setPrimaryTunnelName = createServerFn({ method: "POST" })
  .validator(primaryTunnelNameSchema)
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    const name = await runAppEffect(
      "tunnelNames.load",
      loadTunnelNameEffect(data.id)
    )
    if (!name) throw new Error("That name is gone")
    return runOperationPromise(
      setPrimaryTunnelNameOperation,
      { ...data, tunnelId: name.tunnelId },
      { user }
    )
  })

export const removeTunnel = createServerFn({ method: "POST" })
  .validator(removeTunnelSchema)
  .handler(async ({ data }) =>
    runOperationPromise(removeTunnelOperation, data, {
      user: await requireEligibleResourceUser(),
    })
  )
