import { describe, expect, layer } from "@effect/vitest"
import { migratedInstanceId, migratedTunnelId } from "@workspace/contracts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"

import { databaseTableName } from "@/lib/database-config"
import { migrations } from "@/migrations"
import {
  describeMysql,
  dropAllTables,
  schemaBuildTimeout,
  testDatabaseClient,
} from "@/test/database"
import { insertRows } from "@/test/seed"

import { applyMigrations } from "./migrations"

describeMysql("network migrations", () => {
  // Drops and rebuilds tables, so it gets a database of its own.
  layer(testDatabaseClient(`${process.env.DB_NAME}_migrations_networks`))(
    (it) => {
      describe("a tailnet whose old ID is also a game server's", () => {
        const fingerprint = "r".repeat(43)
        const legacyNetwork = "5c".repeat(20)
        const ids = Effect.promise(async () => ({
          network: await migratedInstanceId({
            id: legacyNetwork,
            kind: "tailscale",
          }),
        }))
        const insertRelay = (id: string) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            yield* sql`INSERT INTO kiln_relay
              (id, name, hostname, browser_origin, relay_public_key, client_id,
               client_public_key, client_private_key_ciphertext, client_role,
               client_actions, created_at, updated_at)
            VALUES (${id}, 'Q02', 'q02.test', 'https://q02.test', 'key',
                    ${"c".repeat(43)}, 'key', 'x', 'full_access', '[]', 0, 0)`
          })
        // The network, its deployment, and the game server its container
        // shows up as, by what they're named in the database.
        const insertNetwork = (
          network: string,
          server: string,
          relay: string
        ) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            yield* sql`INSERT INTO kiln_tailscale_network
              (id, name, domain, created_at, updated_at)
            VALUES (${network}, 'Tailnet', 'kiln', 0, 0)`
            yield* sql`INSERT INTO kiln_tailscale_network_deployment
              (network_id, relay_id, deployment, cleanup_next_attempt_at,
               observed_at, updated_at)
            VALUES (${server}, ${relay}, ${JSON.stringify({ id: server })},
                    0, 0, 0)`
            yield* sql`INSERT INTO kiln_instance
              (relay_id, instance_id, created_at, updated_at)
            VALUES (${relay}, ${server}, 0, 0)`
          })
        const migratedNetwork = Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          const [deployment] = yield* sql<{
            deployment: unknown
            network_id: string
          }>`SELECT network_id, deployment
            FROM kiln_tailscale_network_deployment`
          const [instance] = yield* sql<{ instance_id: string }>`
          SELECT instance_id FROM kiln_instance`
          const [network] = yield* sql<{ id: string }>`
          SELECT id FROM kiln_tailscale_network`
          const parsed =
            typeof deployment?.deployment === "string"
              ? JSON.parse(deployment.deployment)
              : deployment?.deployment
          return {
            deploymentId: parsed?.id,
            deploymentNetwork: deployment?.network_id,
            instance: instance?.instance_id,
            network: network?.id,
          }
        })

        it.effect(
          "keeps the network's ID everywhere",
          () =>
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient
              const { network } = yield* ids
              yield* dropAllTables
              yield* applyMigrations(
                migrations.filter((migration) => migration.id <= 57)
              )
              yield* sql`SET FOREIGN_KEY_CHECKS = 0`
              yield* insertRelay(fingerprint)
              yield* insertNetwork(legacyNetwork, legacyNetwork, fingerprint)
              yield* sql`SET FOREIGN_KEY_CHECKS = 1`

              // Up to networks becoming tailnets, which keep the ID it gives.
              yield* applyMigrations(
                migrations.filter((migration) => migration.id <= 78)
              )

              expect(yield* migratedNetwork).toEqual({
                deploymentId: network,
                deploymentNetwork: network,
                instance: network,
                network,
              })
            }),
          schemaBuildTimeout
        )
      })

      // Kiln knows the Cloudflare records it made by their row's ID, so a
      // row that changes ID, or is lost, leaves records nothing deletes.
      it.effect(
        "keeps every address and web hostname, with its ID and record, as one table",
        () =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            yield* dropAllTables
            // As a Hearth left it while a game server's addresses and web
            // hostnames were two tables.
            yield* applyMigrations(
              migrations.filter((migration) => migration.id <= 74)
            )
            const relayId = "1".repeat(12)
            const serverId = "5".repeat(12)
            const appId = "a".repeat(12)
            yield* insertRows("domain_integration", {
              api_token_ciphertext: "token",
              blacklist_patterns: "[]",
              created_at: 1,
              id: "cloudflare",
              name: "Cloudflare",
              owner_id: null,
              provider: "cloudflare",
              updated_at: 1,
              zones: "[]",
            })
            yield* insertRows("domain_zone", {
              created_at: 1,
              domain: "kiln.test",
              enabled: 1,
              integration_id: "cloudflare",
              is_default: 1,
              updated_at: 1,
              zone_id: "z".repeat(32),
              zone_name: "kiln.test",
            })
            const address = (
              id: string,
              label: string,
              row: Record<string, unknown> = {}
            ) => ({
              address_record_id: `${id}-a`.padEnd(32, "0"),
              address_record_type: "A",
              created_at: 1,
              domain: "kiln.test",
              id: id.padEnd(36, "0"),
              instance_id: serverId,
              integration_id: "cloudflare",
              is_primary: 0,
              next_domain: null,
              next_vanity_label: null,
              srv_protocol: null,
              srv_record_id: null,
              srv_service: null,
              supports_srv: 0,
              public_host: "203.0.113.10",
              public_port: 25565,
              relay_id: relayId,
              status: "active",
              updated_at: 1,
              vanity_label: label,
              ...row,
            })
            yield* insertRows("instance_domain", [
              // Players join by name, and a rename is under way.
              address("primary", "deep-moon", {
                is_primary: 1,
                next_domain: "kiln.test",
                next_vanity_label: "new-moon",
                srv_protocol: "tcp",
                srv_record_id: "s".repeat(32),
                srv_service: "minecraft",
                supports_srv: 1,
              }),
              // Its web routes answer on these two as well.
              address("shared", "shared"),
              address("leaving", "leaving", { status: "removing" }),
            ])
            const hostname = (
              id: string,
              name: string,
              row: Record<string, unknown> = {}
            ) => ({
              created_at: 1,
              hostname: name,
              id: id.padEnd(36, "0"),
              integration_id: "cloudflare",
              is_generated: 0,
              proxied: 0,
              record_id: null,
              record_type: null,
              relay_id: relayId,
              resource_id: serverId,
              resource_type: "instance",
              routed: 1,
              target: null,
              status: "active",
              updated_at: 1,
              vanity_domain: "kiln.test",
              zone_id: "z".repeat(32),
              ...row,
            })
            yield* insertRows("web_hostname", [
              hostname("route-shared", "shared.kiln.test"),
              hostname("route-leaving", "leaving.kiln.test", {
                record_id: "w".repeat(32),
                record_type: "CNAME",
                status: "pending",
              }),
              hostname("route-own", "wiki.example.test", {
                proxied: 1,
                record_id: "o".repeat(32),
                record_type: "CNAME",
                target: "relay.example.test",
                vanity_domain: null,
              }),
              hostname("app", "quiet-lake.kiln.test", {
                is_generated: 1,
                record_id: "g".repeat(32),
                record_type: "CNAME",
                resource_id: appId,
                resource_type: "app",
                routed: 0,
              }),
            ])

            yield* applyMigrations(migrations)

            const rows = yield* sql<Record<string, unknown>>`
            SELECT id, hostname, resource_type, resource_id, zone_id,
                   vanity_domain, game, routed, is_generated,
                   next_hostname, next_vanity_domain, public_port,
                   supports_srv, srv_record_id, record_id, record_type,
                   target, proxied, status
              FROM ${sql(databaseTableName("instance_address"))}
             ORDER BY hostname
          `
            const kept = Object.fromEntries(
              rows.map((row) => [String(row.hostname), row])
            )
            expect(Object.keys(kept)).toEqual([
              "deep-moon.kiln.test",
              "leaving.kiln.test",
              "quiet-lake.kiln.test",
              "shared.kiln.test",
              "wiki.example.test",
            ])
            // A game server's address, its label still read from its name.
            expect(kept["deep-moon.kiln.test"]).toMatchObject({
              game: 1,
              id: "primary".padEnd(36, "0"),
              next_hostname: "new-moon.kiln.test",
              next_vanity_domain: "kiln.test",
              public_port: 25565,
              record_id: "primary-a".padEnd(32, "0"),
              record_type: "A",
              resource_id: serverId,
              resource_type: "instance",
              routed: 0,
              srv_record_id: "s".repeat(32),
              supports_srv: 1,
              target: "203.0.113.10",
              vanity_domain: "kiln.test",
              zone_id: "z".repeat(32),
            })
            // Its route on its own address: one row, the address's.
            expect(kept["shared.kiln.test"]).toMatchObject({
              game: 1,
              id: "shared".padEnd(36, "0"),
              record_id: "shared-a".padEnd(32, "0"),
              routed: 1,
            })
            // An address on its way out leaves the name to its route.
            expect(kept["leaving.kiln.test"]).toMatchObject({
              game: 0,
              id: "route-leaving".padEnd(36, "0"),
              record_id: "w".repeat(32),
              routed: 1,
              status: "pending",
            })
            expect(kept["wiki.example.test"]).toMatchObject({
              game: 0,
              id: "route-own".padEnd(36, "0"),
              proxied: 1,
              record_id: "o".repeat(32),
              target: "relay.example.test",
              vanity_domain: null,
            })
            expect(kept["quiet-lake.kiln.test"]).toMatchObject({
              game: 0,
              id: "app".padEnd(36, "0"),
              is_generated: 1,
              record_id: "g".repeat(32),
              resource_id: appId,
              resource_type: "app",
            })
            // The address players join by stays the game server's primary,
            // named by the one row that says which it is.
            expect(
              yield* sql<Record<string, unknown>>`
              SELECT instance_type, instance_id, address_kind, address_ref
                FROM ${sql(databaseTableName("instance_primary_address"))}
            `
            ).toEqual([
              {
                address_kind: "join",
                address_ref: "primary".padEnd(36, "0"),
                instance_id: serverId,
                instance_type: "instance",
              },
            ])
            const old = yield* sql<{ name: string }>`
            SELECT table_name AS name FROM information_schema.tables
             WHERE table_schema = DATABASE()
               AND table_name IN (${databaseTableName("instance_domain")},
                                  ${databaseTableName("web_hostname")})
          `
            expect(old).toEqual([])
          }),
        schemaBuildTimeout
      )

      // Each tailnet's node on a Relay becomes a tunnel with an ID
      // of its own, which the Relay works out the same way, and the network a
      // tailnet: the group of its tunnels, with what they share beside it.
      it.effect(
        "turns each network into a tailnet and each of its nodes into a tunnel",
        () =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            yield* dropAllTables
            yield* applyMigrations(
              migrations.filter((migration) => migration.id <= 78)
            )
            const networkId = "a".repeat(12)
            const relayId = "1".repeat(12)
            yield* insertRows("instance_id", {
              created_at: 1,
              id: networkId,
              kind: "tailscale",
            })
            yield* insertRows("tailscale_network", {
              created_at: 5,
              domain: "kiln",
              id: networkId,
              name: "Home",
              owner_id: "owner",
              updated_at: 6,
            })
            yield* insertRows("tailscale_network_deployment", {
              cleanup_next_attempt_at: 0,
              deployment: JSON.stringify({
                bindings: [],
                id: networkId,
                instance: { id: networkId, observedState: "running" },
                relayId,
                relayName: "Relay One",
              }),
              network_id: networkId,
              observed_at: 0,
              relay_id: relayId,
              updated_at: 0,
            })

            // Up to names moving to Hearth, which take the network's domain.
            yield* applyMigrations(
              migrations.filter((migration) => migration.id <= 80)
            )

            const tunnelId = yield* Effect.promise(() =>
              migratedTunnelId(networkId, relayId)
            )
            expect(
              yield* sql<Record<string, unknown>>`
              SELECT id, kind FROM ${sql(databaseTableName("instance_id"))}
               ORDER BY kind
            `
            ).toEqual([
              { id: networkId, kind: "group" },
              { id: tunnelId, kind: "tunnel" },
            ])
            expect(
              yield* sql<Record<string, unknown>>`
              SELECT id, name, created_by
                FROM ${sql(databaseTableName("instance_group"))}
            `
            ).toEqual([{ created_by: "owner", id: networkId, name: "Home" }])
            expect(
              yield* sql<Record<string, unknown>>`
              SELECT id, domain, owner_id
                FROM ${sql(databaseTableName("tailnet"))}
            `
            ).toEqual([{ domain: "kiln", id: networkId, owner_id: "owner" }])
            const [tunnel] = yield* sql<{
              id: string
              owner_id: string
              relay_id: string
              state: unknown
              tailnet_id: string
            }>`
            SELECT id, tailnet_id, relay_id, owner_id, state
              FROM ${sql(databaseTableName("tunnel"))}
          `
            expect(tunnel).toMatchObject({
              id: tunnelId,
              owner_id: "owner",
              relay_id: relayId,
              tailnet_id: networkId,
            })
            const state =
              typeof tunnel?.state === "string"
                ? JSON.parse(tunnel.state)
                : tunnel?.state
            expect(state).toMatchObject({
              id: tunnelId,
              observedState: "running",
              relayName: "Relay One",
              tailnetId: networkId,
            })
            expect(state).not.toHaveProperty("instance")
            expect(
              yield* sql<Record<string, unknown>>`
              SELECT instance_id, group_id, instance_kind, relay_id
                FROM ${sql(databaseTableName("instance_group_member"))}
            `
            ).toEqual([
              {
                group_id: networkId,
                instance_id: tunnelId,
                instance_kind: "tunnel",
                relay_id: relayId,
              },
            ])
            const old = yield* sql<{ name: string }>`
            SELECT table_name AS name FROM information_schema.tables
             WHERE table_schema = DATABASE()
               AND table_name IN (${databaseTableName("tailscale_network")},
                                  ${databaseTableName("tailscale_network_deployment")})
          `
            expect(old).toEqual([])
          }),
        schemaBuildTimeout
      )

      // Hearth keeps every name: a tailnet's domain is its first TLD, and the
      // hostname each member had on its tunnel is its generated name.
      it.effect(
        "moves a tailnet's domain and its members' hostnames to Hearth's names",
        () =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            yield* dropAllTables
            yield* applyMigrations(
              migrations.filter((migration) => migration.id <= 80)
            )
            const tailnetId = "a".repeat(12)
            const tunnelId = "b".repeat(12)
            const memberId = `instance:${"c".repeat(12)}`
            yield* insertRows("instance_group", {
              created_at: 1,
              created_by: "owner",
              id: tailnetId,
              name: "Home",
              updated_at: 1,
            })
            yield* insertRows("tailnet", {
              created_at: 1,
              domain: "kiln",
              id: tailnetId,
              updated_at: 1,
            })
            yield* insertRows("tunnel", {
              cleanup_next_attempt_at: 0,
              id: tunnelId,
              observed_at: 0,
              relay_id: "1".repeat(12),
              state: JSON.stringify({
                bindings: [
                  {
                    address: "10.165.55.10",
                    enabled: true,
                    hostname: "survival",
                    memberId,
                  },
                ],
                domain: "kiln",
                id: tunnelId,
                tailnetId,
              }),
              tailnet_id: tailnetId,
              updated_at: 0,
            })

            yield* applyMigrations(
              migrations.filter((migration) => migration.id <= 81)
            )

            expect(
              yield* sql<Record<string, unknown>>`
              SELECT tailnet_id, domain, position
                FROM ${sql(databaseTableName("tailnet_domain"))}
            `
            ).toEqual([{ domain: "kiln", position: 0, tailnet_id: tailnetId }])
            expect(
              yield* sql<Record<string, unknown>>`
              SELECT member_id, label, domain, generated_for
                FROM ${sql(databaseTableName("tunnel_name"))}
            `
            ).toEqual([
              {
                domain: "kiln",
                generated_for: memberId,
                label: "survival",
                member_id: memberId,
              },
            ])
            const [tunnel] = yield* sql<{ state: unknown }>`
            SELECT state FROM ${sql(databaseTableName("tunnel"))}
          `
            const state =
              typeof tunnel?.state === "string"
                ? JSON.parse(tunnel.state)
                : tunnel?.state
            expect(state).toMatchObject({
              bindings: [{ address: "10.165.55.10", enabled: true, memberId }],
              domains: ["kiln"],
            })
            expect(state).not.toHaveProperty("domain")
            expect(state.bindings[0]).not.toHaveProperty("hostname")
          }),
        schemaBuildTimeout
      )

      // A tailnet becomes a tunnel, one instance, and its Relays its gateways:
      // each table is renamed for what it keeps, the tunnel takes its name
      // from its group, which goes, and the directory and deployments name
      // each as what it is now.
      it.effect(
        "makes each tailnet a tunnel and each of its tunnels a gateway",
        () =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            yield* dropAllTables
            yield* applyMigrations(
              migrations.filter((migration) => migration.id <= 83)
            )
            const tailnetId = "a".repeat(12)
            const gatewayId = "b".repeat(12)
            const relayId = "1".repeat(12)
            const source = "https://bricks.example/bricks/tailscale.yml"
            yield* insertRows("instance_id", [
              { created_at: 1, id: tailnetId, kind: "group" },
              {
                created_at: 1,
                id: gatewayId,
                kind: "tunnel",
                relay_id: relayId,
              },
            ])
            yield* insertRows("instance_group", {
              created_at: 1,
              created_by: "owner",
              id: tailnetId,
              name: "Home",
              updated_at: 1,
            })
            yield* insertRows("tailnet", {
              created_at: 1,
              id: tailnetId,
              owner_id: "owner",
              updated_at: 1,
            })
            yield* insertRows("tailnet_domain", {
              domain: "kiln",
              position: 0,
              tailnet_id: tailnetId,
            })
            yield* insertRows("tunnel", {
              cleanup_next_attempt_at: 0,
              id: gatewayId,
              observed_at: 0,
              owner_id: "owner",
              relay_id: relayId,
              state: JSON.stringify({
                bindings: [],
                brick: { id: "tailscale", revision: 1, source },
                domains: ["kiln"],
                id: gatewayId,
                tailnetId,
              }),
              tailnet_id: tailnetId,
              updated_at: 0,
            })
            yield* insertRows("instance_group_member", {
              created_at: 1,
              group_id: tailnetId,
              instance_id: gatewayId,
              instance_kind: "tunnel",
              relay_id: relayId,
            })

            yield* applyMigrations(
              migrations.filter((migration) => migration.id <= 84)
            )

            expect(
              yield* sql<Record<string, unknown>>`
              SELECT id, name, owner_id, brick_source
                FROM ${sql(databaseTableName("tunnel"))}
            `
            ).toEqual([
              {
                brick_source: source,
                id: tailnetId,
                name: "Home",
                owner_id: "owner",
              },
            ])
            expect(
              yield* sql<Record<string, unknown>>`
              SELECT id, tunnel_id, relay_id
                FROM ${sql(databaseTableName("tunnel_gateway"))}
            `
            ).toEqual([
              { id: gatewayId, relay_id: relayId, tunnel_id: tailnetId },
            ])
            expect(
              yield* sql<Record<string, unknown>>`
              SELECT tunnel_id, domain
                FROM ${sql(databaseTableName("tunnel_domain"))}
            `
            ).toEqual([{ domain: "kiln", tunnel_id: tailnetId }])
            expect(
              yield* sql<Record<string, unknown>>`
              SELECT id, kind FROM ${sql(databaseTableName("instance_id"))}
               ORDER BY id
            `
            ).toEqual([
              { id: tailnetId, kind: "tunnel" },
              { id: gatewayId, kind: "gateway" },
            ])
            expect(
              yield* sql`SELECT id FROM ${sql(databaseTableName("instance_group"))}`
            ).toEqual([])
            expect(
              yield* sql`SELECT instance_id FROM ${sql(databaseTableName("instance_group_member"))}`
            ).toEqual([])
            const old = yield* sql<{ name: string }>`
            SELECT table_name AS name FROM information_schema.tables
             WHERE table_schema = DATABASE()
               AND table_name IN (${databaseTableName("tailnet")},
                                  ${databaseTableName("tailnet_domain")})
          `
            expect(old).toEqual([])
          }),
        schemaBuildTimeout
      )
      it.effect(
        "keeps each tunnel's TLDs, in order, as domains the tunnel writes",
        () =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            yield* dropAllTables
            yield* applyMigrations(
              migrations.filter((migration) => migration.id <= 86)
            )
            const tunnelId = "a".repeat(12)
            yield* insertRows("tunnel", {
              created_at: 1,
              id: tunnelId,
              name: "Home",
              updated_at: 1,
            })
            yield* insertRows("tunnel_domain", [
              { domain: "test", position: 1, tunnel_id: tunnelId },
              { domain: "kiln", position: 0, tunnel_id: tunnelId },
            ])

            yield* applyMigrations(migrations)

            expect(
              yield* sql<Record<string, unknown>>`
              SELECT domain, provider, tunnel_id, position, is_default
                FROM ${sql(databaseTableName("domain"))}
               ORDER BY position
            `
            ).toEqual([
              {
                domain: "kiln",
                is_default: 1,
                position: 0,
                provider: "tunnel",
                tunnel_id: tunnelId,
              },
              {
                domain: "test",
                is_default: 0,
                position: 1,
                provider: "tunnel",
                tunnel_id: tunnelId,
              },
            ])
            // Deleting the tunnel takes its domains.
            yield* sql`DELETE FROM ${sql(databaseTableName("tunnel"))}`
            expect(
              yield* sql`SELECT domain FROM ${sql(databaseTableName("domain"))}`
            ).toEqual([])
          }),
        schemaBuildTimeout
      )
    }
  )
})
