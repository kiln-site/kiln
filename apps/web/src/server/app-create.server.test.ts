import { generateKeyPairSync, randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { afterAll, beforeAll, vi } from "vite-plus/test"

import { instanceAliases } from "@/effect/instance-aliases"
import { deploymentValues } from "@/server/shared-values.server"
import {
  appEnvironmentVariables,
  brickSchema,
  relayCatalogSchema,
} from "@workspace/contracts"

import {
  saveBrickCatalogEffect,
  setBrickCatalogVisibilityEffect,
} from "@/effect/brick-catalogs"
import { saveCustomBrickEffect } from "@/effect/custom-bricks"
import { loadAppConfigEffect } from "@/effect/managed-apps"
import { createManagedDatabaseRecordEffect } from "@/effect/managed-databases"
import { ExternalServiceError } from "@/effect/errors"
import { disposeAppRuntime } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { betterAuthSecrets } from "@/lib/environment"
import type { AccessPermission } from "@/lib/permissions"
import { runOperation } from "@/operations/operation"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertGrant,
  insertRelay,
  insertRows,
  insertUser,
  selectRows,
} from "@/test/seed"

vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)
afterAll(() => disposeAppRuntime())

// The Relay control channel is the only external boundary here. It keeps
// each new instance's job.
const relay = vi.hoisted(() => ({
  jobs: [] as Array<string>,
}))

vi.mock("@/lib/relay-connection", () => ({
  relayConnectionSnapshot: () => undefined,
  relayRpc: async (
    _relay: unknown,
    operation: string,
    payload: Record<string, unknown>
  ) => {
    switch (operation) {
      case "app.provision.prepare":
        relay.jobs.push(String(payload.id))
        return {
          connectedDatabaseIds: [],
          containers: [],
          dataDirectory: `/srv/kiln/apps/${String(payload.id)}`,
          deployment: null,
          hostname: `app-${String(payload.id)}`,
          id: payload.id,
          network: `kiln-app-${String(payload.id)}`,
          observedState: "provisioning",
          savedDatabaseIds: [],
          status: "Waiting for Hearth",
        }
      default:
        return {}
    }
  },
}))
vi.mock("@/lib/realtime-source.server", () => ({
  publishRealtimeChange: () => undefined,
}))
// Catalogs are fetched over the network. This is Kiln's own, with its
// Bricks as the repository has them.
vi.mock("@/server/brick-catalogs.server", async () => {
  const { readFileSync } = await import("node:fs")
  const { Result } = await import("effect")
  const { brickSchema, parseYaml } = await import("@workspace/contracts")
  const parse = (text: string) =>
    Result.getOrThrow(parseYaml(text)) as Record<string, unknown>
  const bricks = ["mysql", "postgres", "docker-image", "compose"].map((id) =>
    brickSchema.parse({
      ...parse(
        readFileSync(
          new URL(`../../../bricks/current/${id}.yml`, import.meta.url),
          "utf8"
        )
      ),
      source: `https://bricks.test/${id}.yml`,
    })
  )
  // An App Brick that publishes a port on its Relay.
  const mail = brickSchema.parse({
    format: "kiln.brick/v2",
    kind: "app",
    metadata: {
      id: "mail",
      name: "Mail",
      summary: "An example.",
      author: "Kiln",
    },
    deploy: {
      type: "image",
      image: "ghcr.io/acme/mail:1",
      ports: [{ name: "smtp", port: 25, expose: "public", host: 2525 }],
    },
    source: "https://bricks.test/mail.yml",
  })
  // An App Brick that carries the Compose file it runs.
  const stack = brickSchema.parse({
    format: "kiln.brick/v2",
    kind: "app",
    metadata: {
      id: "stack",
      name: "Stack",
      summary: "An example.",
      author: "Kiln",
    },
    inputs: [{ key: "key", label: "Key", type: "secret", generate: true }],
    deploy: {
      type: "compose",
      compose: "services:\n  web:\n    image: ghcr.io/acme/site:1\n",
      env: { SECRET_KEY: "{{ key }}" },
    },
    source: "https://bricks.test/stack.yml",
  })
  return {
    defaultBrickCatalog: async () => ({
      bricks: [
        ...bricks,
        mail,
        stack,
        brickSchema.parse({
          ...mail,
          alias: "mailer",
          source: "https://bricks.test/bound.yml",
          metadata: { ...mail.metadata, id: "bound" },
          deploy: {
            type: "image",
            image: "ghcr.io/acme/mail:1",
            env: { DB_PASS: "{{ store.password }}" },
          },
        }),
      ],
    }),
  }
})
vi.mock("@/server/web-hostname-access.server", () => ({
  generateAppHostnameBestEffort: () => Promise.resolve(),
}))

import { encryptWithKeyring } from "../../keyring.mjs"
import {
  createAppFor,
  createAppOperation,
  withNewAppIdsEffect,
  type CreateAppInput,
} from "./app-create.server"

// GitHub, for a public repository of another account: any installation's
// token reads it, and none is given a token to deploy it.
const github = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.pathname === "/repos/elsewhere/public") {
    return Response.json({
      default_branch: "main",
      full_name: "elsewhere/public",
      html_url: "https://github.com/elsewhere/public",
      id: 100,
      private: false,
    })
  }
  if (url.pathname.endsWith("/access_tokens")) {
    const asked = init?.body ? await new Response(init.body).text() : ""
    return asked.includes("repository_ids")
      ? Response.json(
          {
            message:
              "There is at least one repository that does not exist or is not accessible to the parent installation.",
          },
          { status: 422 }
        )
      : Response.json({
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          token: "installation-token",
        })
  }
  return Response.json({ message: "Not Found" }, { status: 404 })
})

// Effect's fetch client keeps the first `fetch` it sees.
beforeAll(() => {
  vi.stubGlobal("fetch", github)
})

afterAll(() => {
  vi.unstubAllGlobals()
})

const connectionId = "11111111-1111-4111-8111-111111111111"
// Alice's GitHub source, installed on her account for the repositories she
// selected.
const insertGitHubConnection = Effect.suspend(() => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  return insertRows("github_connection", {
    id: connectionId,
    owner_user_id: "alice",
    app_id: 4242,
    app_slug: "kiln-test",
    app_name: "Kiln test",
    app_url: "https://github.com/apps/kiln-test",
    app_owner_login: "alice",
    client_id: "Iv1.test",
    credentials_ciphertext: encryptWithKeyring(
      JSON.stringify({
        clientSecret: "client-secret",
        privateKey: privateKey.export({ format: "pem", type: "pkcs1" }),
        webhookSecret: null,
      }),
      betterAuthSecrets(),
      "kiln-github-app-credentials"
    ),
    webhook_active: true,
    installation_id: 777,
    account_login: "alice",
    account_type: "User",
    repository_selection: "selected",
    suspended: false,
    trust_maintainers: false,
    created_at: 0,
    updated_at: 0,
  })
})

const relayId = "1".repeat(12)
const otherRelayId = "2".repeat(12)
const database = "d".repeat(12)

const person = (id: string): AuthenticatedUser => ({
  email: `${id}@example.test`,
  emailVerified: true,
  emailVerifiedAt: "2026-01-01T00:00:00.000Z",
  id,
  isDevelopmentBypass: false,
  name: id,
  role: "user",
  status: "enabled",
  twoFactorEnabled: false,
})

const allow = (
  userId: string,
  permissions: ReadonlyArray<AccessPermission>,
  relay = relayId
) =>
  Effect.gen(function* () {
    const id = randomUUID()
    yield* insertGrant({
      id,
      relayId: relay,
      resourceId: relay,
      resourceType: "relay",
      state: "active",
      userId,
    })
    yield* insertRows(
      "access_selection",
      permissions.map((permission) => ({
        access_id: id,
        selection_kind: "permission",
        selection_key: permission,
      }))
    )
  })

// Bob's, so that all alice may do with it is what the grant gives.
const seedDatabase = (id: string, relay: string, name: string) =>
  createManagedDatabaseRecordEffect({
    brickId: "postgres",
    brickSource: "https://bricks.test/postgres.yml",
    createdBy: "bob",
    databaseId: id,
    databaseName: "kiln_main",
    engine: "postgres",
    internalPort: 5432,
    name,
    password: "the-password",
    relayId: relay,
    username: "kiln_user",
  })

const seed = (permissions: ReadonlyArray<AccessPermission>) =>
  Effect.gen(function* () {
    yield* resetDatabase
    relay.jobs.length = 0
    yield* insertRelay(relayId, { enabled: 1 })
    yield* insertUser("alice", { emailVerifiedAt: new Date(0) })
    yield* insertUser("bob")
    yield* allow("alice", permissions)
    yield* seedDatabase(database, relayId, "Shared")
  })

const createApp = (
  input: Partial<
    Pick<
      CreateAppInput,
      | "alias"
      | "references"
      | "brick"
      | "database"
      | "registryLogins"
      | "variables"
    >
  > & {
    name?: string
  },
  user = person("alice")
) =>
  withNewAppIdsEffect(
    {
      brick: "https://bricks.test/compose.yml",
      idempotencyKey: crypto.randomUUID(),
      name: "Blog",
      relayId,
      ...input,
    },
    user
  ).pipe(
    Effect.flatMap((ids) => runOperation(createAppOperation, ids, { user }))
  )

const apps = selectRows<{ app_id: string }>("app")

describeMysql("Creating an App with a database", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "requires selection and source access for an App Brick, including when its own alias is overridden",
      () =>
        Effect.gen(function* () {
          const request = {
            brick: "https://bricks.test/bound.yml",
            alias: "local-mail",
          }
          const references = [
            {
              name: "DB_PASS",
              alias: "store",
              field: "password",
              sourceId: database,
            },
          ]
          yield* seed(["app.create", "app.manage", "database.read"])
          assert.isTrue(
            yield* Effect.isFailure(createApp({ ...request, references }))
          )
          yield* seed([
            "app.create",
            "app.manage",
            "database.read",
            "database.credentials.read",
          ])
          assert.isTrue(yield* Effect.isFailure(createApp(request)))
          assert.isEmpty(yield* apps)
          const created = yield* createApp({ ...request, references })
          const app = yield* loadAppConfigEffect(relayId, created.id)
          assert.equal((yield* instanceAliases()).get(created.id), "local-mail")
          assert.include(app?.config.environment ?? "", "{{ store.password }}")
          const sent = yield* deploymentValues(relayId, created.id, app!.config)
          assert.equal(
            appEnvironmentVariables(sent.environment).get("DB_PASS"),
            "the-password"
          )
        })
    )
    it.effect("won't copy credentials someone can't read", () =>
      Effect.gen(function* () {
        yield* seed(["app.create", "app.manage", "database.network.write"])

        const refused = yield* createApp({
          database: { id: database, kind: "existing" },
        }).pipe(Effect.flip)

        assert.isDefined(refused)
        assert.deepStrictEqual(yield* apps, [])
        assert.deepStrictEqual(relay.jobs, [])
      })
    )

    it.effect("won't connect a database someone can't change", () =>
      Effect.gen(function* () {
        yield* seed(["app.create", "app.manage", "database.credentials.read"])

        yield* createApp({
          database: { id: database, kind: "existing" },
        }).pipe(Effect.flip)

        assert.deepStrictEqual(yield* apps, [])
        assert.deepStrictEqual(relay.jobs, [])
      })
    )

    it.effect("won't reach a database on another Relay", () =>
      Effect.gen(function* () {
        yield* seed([
          "app.create",
          "app.manage",
          "database.credentials.read",
          "database.network.write",
        ])
        const elsewhere = "f".repeat(12)
        yield* insertRelay(otherRelayId, { enabled: 1 })
        yield* seedDatabase(elsewhere, otherRelayId, "Elsewhere")

        yield* createApp({
          database: { id: elsewhere, kind: "existing" },
        }).pipe(Effect.flip)

        assert.deepStrictEqual(yield* apps, [])
        assert.deepStrictEqual(relay.jobs, [])
      })
    )

    // Any image an App runs can come from a private registry, and its owner
    // reads its logs, so even the plainest App takes configuring Apps.
    it.effect("makes no database for an App whose login it can't use", () =>
      Effect.gen(function* () {
        yield* seed(["app.create", "app.manage", "database.create"])
        const refused = yield* createApp({
          database: {
            brick: "https://bricks.test/postgres.yml",
            kind: "new",
          },
          registryLogins: [randomUUID()],
        }).pipe(Effect.flip)
        assert.include(String(refused), "registry logins available")
        assert.deepStrictEqual(relay.jobs, [])
        assert.lengthOf(yield* selectRows("database"), 1)
      })
    )

    it.effect("won't make an App for someone who may only create Apps", () =>
      Effect.gen(function* () {
        yield* seed(["app.create"])
        const refused = yield* createApp({}).pipe(Effect.flip)
        assert.include(String(refused), "permission")
        assert.lengthOf(yield* apps, 0)

        yield* seed(["app.manage"])
        yield* createApp({}).pipe(Effect.flip)
        assert.lengthOf(yield* apps, 0)

        yield* seed(["app.create", "app.manage"])
        yield* createApp({})
        assert.lengthOf(yield* apps, 1)
      })
    )

    it.effect("installs the file a Brick carries as the App's own", () =>
      Effect.gen(function* () {
        const stack = {
          brick: "https://bricks.test/stack.yml",
          name: "Stack",
        }

        yield* seed(["app.create", "app.manage"])
        const created = yield* createApp(stack)
        const app = yield* loadAppConfigEffect(relayId, created.id)
        assert.deepInclude(app?.config, {
          compose: "services:\n  web:\n    image: ghcr.io/acme/site:1\n",
          sourceType: "compose",
        })
        // Its answer reaches the file as a variable, never written in it.
        assert.match(app?.config.environment ?? "", /^SECRET_KEY=\S+\n$/u)
        assert.isTrue(app?.brick?.written)
        // It has all it needs to deploy: no source is still to be chosen.
        assert.isTrue(created.deployable)
      })
    )

    // GitHub lets the repository be read, so only asking for what a
    // deployment needs says the source can't deploy it.
    it.effect(
      "makes no App from a repository its GitHub source doesn't include",
      () =>
        Effect.gen(function* () {
          yield* seed(["app.create", "app.manage"])
          yield* insertGitHubConnection

          const refused = yield* Effect.tryPromise({
            try: () =>
              createAppFor(
                { user: person("alice") },
                {
                  brick: "https://bricks.test/compose.yml",
                  idempotencyKey: randomUUID(),
                  name: "Blog",
                  relayId,
                  source: {
                    connectionId,
                    kind: "repository",
                    repository: "elsewhere/public",
                  },
                }
              ),
            catch: (cause) => cause,
          }).pipe(Effect.flip)

          assert.strictEqual(
            refused instanceof ExternalServiceError && refused.refusal,
            "not_included"
          )
          assert.deepStrictEqual(yield* apps, [])
          assert.deepStrictEqual(relay.jobs, [])
        })
    )
  })
})

// Someone else's catalog, as Hearth keeps one that was added: an App Brick
// that carries its Compose file, by the ID Kiln's own Compose Brick has.
const read = "b".repeat(40)
const billys = `https://raw.githubusercontent.com/billy/bricks/${read}/compose.yml`
const addCatalog = (owner: string, community: boolean) =>
  Effect.gen(function* () {
    const id = yield* saveBrickCatalogEffect({
      ownerUserId: owner,
      revisionSha: read,
      revisionUrl: `https://github.com/billy/bricks/blob/${read}/catalog.yml`,
      snapshot: relayCatalogSchema.parse({
        format: "kiln.catalog/v1",
        name: "Billy's",
        bricks: [
          {
            format: "kiln.brick/v2",
            kind: "app",
            metadata: {
              id: "compose",
              name: "Billy's stack",
              summary: "An example.",
              author: "Billy",
            },
            deploy: {
              type: "compose",
              compose: "services:\n  web:\n    image: ghcr.io/billy/site:1\n",
            },
            source: billys,
          },
        ],
      }),
      snapshotSha256: "0".repeat(64),
      source: "https://github.com/billy/bricks",
    })
    if (community) {
      yield* setBrickCatalogVisibilityEffect({
        catalogId: id,
        community: true,
        publishedBy: owner,
      })
    }
  })

describeMysql("Installing an App from another catalog", () => {
  layer(TestDatabase)((it) => {
    it.effect("takes a catalog the person sees: theirs, or one published", () =>
      Effect.gen(function* () {
        yield* seed(["app.create", "app.manage"])
        yield* addCatalog("bob", false)

        const refused = yield* createApp({ brick: billys }).pipe(Effect.flip)
        assert.include(String(refused), "in your catalogs")
        assert.deepStrictEqual(yield* apps, [])
        assert.deepStrictEqual(relay.jobs, [])

        yield* resetDatabase
        yield* seed(["app.create", "app.manage"])
        yield* addCatalog("bob", true)
        yield* createApp({ brick: billys })
        assert.lengthOf(yield* apps, 1)
      })
    )

    // A Brick saved from a link of one's own is in no catalog: only whoever
    // saved it installs from it, and only while they may use such Bricks.
    it.effect(
      "takes a Brick its installer saved from a link, and follows it",
      () =>
        Effect.gen(function* () {
          const mine = "https://bricks.test/alice/site.yml"
          const saved = brickSchema.parse({
            format: "kiln.brick/v2",
            kind: "app",
            metadata: {
              id: "site",
              name: "Site",
              summary: "An example.",
              author: "Alice",
            },
            deploy: {
              type: "compose",
              compose: "services:\n  web:\n    image: ghcr.io/alice/site:1\n",
            },
            source: mine,
          })
          const may = (id: string): AuthenticatedUser => ({
            ...person(id),
            role: "relay_creator",
          })
          yield* seed(["app.create", "app.manage"])
          yield* allow("bob", ["app.create", "app.manage"])
          yield* saveCustomBrickEffect("alice", saved)

          // Bob may use Bricks of his own, and this isn't one.
          const others = yield* createApp({ brick: mine }, may("bob")).pipe(
            Effect.flip
          )
          assert.include(String(others), "in your catalogs")
          // Nor is it hers to use once she may not use any.
          const revoked = yield* createApp({ brick: mine }).pipe(Effect.flip)
          assert.include(String(revoked), "in your catalogs")
          assert.deepStrictEqual(yield* apps, [])

          // One saved from a link Kiln wouldn't take now, at a commit on
          // GitHub that a fork's could be, is nobody's to install.
          const atCommit = `https://raw.githubusercontent.com/kiln-site/kiln/${"f".repeat(40)}/site.yml`
          yield* saveCustomBrickEffect("alice", { ...saved, source: atCommit })
          const untrusted = yield* createApp(
            { brick: atCommit },
            may("alice")
          ).pipe(Effect.flip)
          assert.include(String(untrusted), "in your catalogs")
          assert.deepStrictEqual(yield* apps, [])

          const created = yield* createApp({ brick: mine }, may("alice"))
          const app = yield* loadAppConfigEffect(relayId, created.id)
          assert.include(app?.config.compose, "ghcr.io/alice/site:1")
          assert.deepInclude(app?.brick, {
            name: "Site",
            source: mine,
            written: true,
          })
        })
    )
  })
})
