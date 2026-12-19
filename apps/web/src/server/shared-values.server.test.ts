import { emptyLimits } from "@/lib/backup-limits"
import {
  listTagRetention,
  setTagRetention,
} from "./backup-tag-retention.server"
import { scheduleTargetKey } from "@workspace/contracts/schedules"
import { Database } from "@/effect/database"
import { waitingSchedule } from "@/lib/schedule-tags"
import { insertSchedule } from "@/server/schedule-deployment.server"
import { saveTagSelection } from "@/server/schedule-tags.server"
import { changeTags, listTags } from "@/server/tags.server"
import { transferResourceOwnershipEffect } from "@/lib/platform-access"
import { changeAppConfig } from "@/server/app-access"
import {
  createInstanceGroupEffect,
  addInstanceGroupMemberEffect,
  removeInstanceGroupMemberEffect,
  loadInstanceGroupEffect,
} from "@/effect/instance-groups"
import { deletePersistedRelay } from "@/lib/relay-registry"
import { appValueLinks, requireEmptyVariableScope } from "@/effect/value-links"
import { assert, layer } from "@effect/vitest"
import { appEnvironmentVariables, defaultAppConfig } from "@workspace/contracts"
import { Effect } from "effect"
import { afterAll, vi } from "vite-plus/test"
import {
  createAppRecordEffect,
  loadAppConfigEffect,
  deleteAppRecordEffect,
} from "@/effect/managed-apps"
import {
  createManagedDatabaseRecordEffect,
  rotateManagedDatabaseCredentialEffect,
} from "@/effect/managed-databases"
import { disposeAppRuntime } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { aliasCandidates, type ValueSource } from "@/lib/shared-values"
import { it as test } from "vite-plus/test"
import { runOperation } from "@/operations/operation"
import {
  changeLink,
  deploymentValues,
  valueLibrary,
  variableTable,
} from "@/server/shared-values.server"
import {
  changeAlias,
  readAlias,
  visibleAliases,
  changeVariable,
  revealValue,
} from "@/server/value-catalog.server"
import { askCliApi, insertCliCredential } from "@/test/cli-api"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertGrant,
  insertRows,
  insertUser,
  insertRelay,
  selectRows,
} from "@/test/seed"

vi.hoisted(() => vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`))
afterAll(() => disposeAppRuntime())
const alice: AuthenticatedUser = {
  id: "alice",
  name: "Alice",
  email: "alice@example.test",
  emailVerified: true,
  emailVerifiedAt: "2026-01-01T00:00:00.000Z",
  status: "enabled",
  role: "admin",
  isDevelopmentBypass: false,
  twoFactorEnabled: false,
}
const bob: AuthenticatedUser = { ...alice, id: "bob", role: "user" }
const relayId = "123456789abc",
  appId = "456789123abc"
const seed = Effect.gen(function* () {
  yield* resetDatabase
  yield* insertRelay(relayId, { enabled: 1 })
  yield* insertUser("alice", { role: "admin", emailVerifiedAt: new Date(0) })
  yield* insertUser("bob", { emailVerifiedAt: new Date(0) })
  yield* createAppRecordEffect({
    appId,
    relayId,
    name: "Stats",
    createdBy: alice.id,
  })
})

const giveBobAppManagement = Effect.gen(function* () {
  const accessId = crypto.randomUUID()
  yield* insertGrant({
    id: accessId,
    userId: bob.id,
    resourceType: "relay",
    resourceId: relayId,
    relayId,
  })
  yield* insertRows("access_selection", {
    access_id: accessId,
    selection_kind: "permission",
    selection_key: "app.manage",
  })
})

describeMysql("Shared values", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "enforces CLI tag write access and filters lists by visible membership",
      () =>
        Effect.gen(function* () {
          yield* seed
          const { token } = yield* insertCliCredential(alice.id)
          const read = yield* insertCliCredential(alice.id, {
            mode: "read_only",
          })
          const other = yield* insertCliCredential(bob.id)
          const create = { action: "create", name: "Production", instances: [] }
          const add = { ...create, action: "add", instances: [appId] }
          const post = (token: string, body: unknown) =>
            askCliApi("/tags", { token, method: "POST", body })
          assert.equal((yield* post(token, create)).status, 200)
          assert.equal((yield* post(read.token, add)).status, 403)
          assert.equal((yield* post(other.token, add)).status, 403)
          assert.deepStrictEqual(
            (yield* askCliApi("/instances?tag=production", { token })).body
              ?.instances,
            []
          )
          assert.equal((yield* post(token, add)).status, 200)
          assert.include(
            (yield* askCliApi("/instances?tag=production", {
              token: read.token,
            })).text,
            appId
          )
          assert.deepStrictEqual(
            (yield* askCliApi("/tags", { token: other.token })).body?.tags,
            []
          )
        })
    )
    it.effect(
      "keeps backup retention across tag renames and refuses deletion until cleared",
      () =>
        Effect.gen(function* () {
          yield* seed
          const { id } = yield* runOperation(
            changeTags,
            { action: "create", name: "Weekly" },
            { user: alice }
          )
          yield* runOperation(
            setTagRetention,
            { id, policy: { ...emptyLimits, retentionDays: 14 } },
            { user: alice }
          )
          yield* runOperation(
            changeTags,
            { action: "edit", id, name: "Protected" },
            { user: alice }
          )
          const remove = runOperation(
            changeTags,
            { action: "delete", id },
            { user: alice }
          )
          assert.isTrue(yield* Effect.isFailure(remove))
          const [tag] = (yield* listTags(alice)).tags
          assert.equal((yield* listTagRetention())[id]?.retentionDays, 14)
          assert.equal(tag?.name, "Protected")
          yield* runOperation(
            setTagRetention,
            { id, policy: emptyLimits },
            { user: alice }
          )
          yield* remove
          assert.deepStrictEqual((yield* listTags(alice)).tags, [])
        })
    )
    it.effect(
      "requires membership even for an already linked tag variable",
      () =>
        Effect.gen(function* () {
          yield* seed
          const { id } = yield* runOperation(
            changeTags,
            { action: "create", name: "production" },
            { user: alice }
          )
          const { id: variable } = yield* runOperation(
            changeVariable,
            {
              action: "create",
              name: "TOKEN",
              scope: { kind: "tag", id },
              value: "tag-secret",
            },
            { user: alice }
          )
          const link = runOperation(
            changeLink,
            {
              appId,
              relayId,
              name: "TOKEN",
              source: { id: variable, field: "value" },
            },
            { user: alice }
          )
          const add = {
            action: "assign" as const,
            subjects: [appId],
            add: [id],
            remove: [],
          }
          assert.isTrue(
            yield* Effect.isFailure(
              runOperation(changeTags, add, { user: bob })
            )
          )
          assert.isTrue(yield* Effect.isFailure(link))
          yield* runOperation(changeTags, add, { user: alice })
          yield* link
          const deploy = deploymentValues(relayId, appId, defaultAppConfig)
          assert.equal(
            appEnvironmentVariables((yield* deploy).environment).get("TOKEN"),
            "tag-secret"
          )
          assert.isTrue(
            yield* Effect.isFailure(
              runOperation(
                changeTags,
                { action: "delete", id },
                { user: alice }
              )
            )
          )
          yield* runOperation(
            changeTags,
            { ...add, add: [], remove: [id] },
            { user: alice }
          )
          assert.isTrue(yield* Effect.isFailure(deploy))
        })
    )

    it.effect(
      "only exposes tagged tunnels to people who can see the tunnel",
      () =>
        Effect.gen(function* () {
          yield* seed
          const tunnelId = "tunnel123456"
          const at = Date.now()
          yield* insertRows("tunnel", {
            created_at: at,
            id: tunnelId,
            name: "Home",
            owner_id: alice.id,
            updated_at: at,
          })
          const { id } = yield* runOperation(
            changeTags,
            { action: "create", name: "Home" },
            { user: alice }
          )
          yield* runOperation(
            changeTags,
            { action: "assign", subjects: [tunnelId], add: [id], remove: [] },
            { user: alice }
          )
          assert.deepStrictEqual((yield* listTags(bob)).tags, [])
          assert.deepStrictEqual(
            (yield* listTags(alice)).tags[0]?.members.map((m) => m.instanceId),
            [tunnelId]
          )
          yield* insertRows("tunnel_gateway", {
            cleanup_next_attempt_at: at,
            id: "abc123456789",
            observed_at: at,
            owner_id: alice.id,
            relay_id: relayId,
            state: "{}",
            tunnel_id: tunnelId,
            updated_at: at,
          })
          const accessId = crypto.randomUUID()
          yield* insertGrant({
            id: accessId,
            relayId,
            userId: bob.id,
            resourceType: "relay",
            resourceId: relayId,
          })
          yield* insertRows("access_selection", {
            access_id: accessId,
            selection_kind: "permission",
            selection_key: "instance.read",
          })
          assert.deepStrictEqual(
            (yield* listTags(bob)).tags[0]?.members.map((m) => m.instanceId),
            [tunnelId]
          )
          yield* runOperation(
            changeTags,
            { action: "assign", subjects: [tunnelId], add: [], remove: [id] },
            { user: alice }
          )
          assert.deepStrictEqual((yield* listTags(bob)).tags, [])
        })
    )

    it.effect(
      "keeps direct targets and overlapping selectors as schedules gain and lose matches",
      () =>
        Effect.gen(function* () {
          yield* seed
          const tag = (name: string) =>
            runOperation(
              changeTags,
              { action: "create", name },
              { user: alice }
            ).pipe(Effect.map((row) => row.id))
          const one = yield* tag("one")
          const two = yield* tag("two")
          const change = (add: string[], remove: string[]) =>
            runOperation(
              changeTags,
              { action: "assign", subjects: [appId], add, remove },
              { user: alice }
            )
          const db = yield* Database
          const target = {
            id: appId,
            relayId,
            kind: "app" as const,
            name: "Stats",
          }
          const create = (direct: boolean) =>
            db.transaction("tags.seed", (tx) =>
              Effect.gen(function* () {
                const schedule = waitingSchedule.parse({
                  id: crypto.randomUUID(),
                  name: "Daily",
                  enabled: true,
                  cron: "daily",
                  revision: 1,
                  targets: direct ? [target] : [],
                  actions: [
                    {
                      id: crypto.randomUUID(),
                      type: "backup",
                      name: "Nightly",
                      mode: "full",
                      destination: { kind: "local" },
                    },
                  ],
                })
                yield* insertSchedule(tx, schedule, alice.id, Date.now())
                yield* saveTagSelection(
                  tx,
                  schedule,
                  [one, two],
                  direct ? [scheduleTargetKey(target)] : [],
                  alice.id
                )
                return schedule.id
              })
            )
          const live = yield* create(false)
          const explicit = yield* create(true)
          yield* runOperation(
            changeTags,
            { action: "assign", subjects: [relayId], add: [one], remove: [] },
            { user: alice }
          )
          const [tagged] = (yield* listTags(alice)).tags
          assert.deepStrictEqual(
            tagged?.members.map((m) => m.instanceId),
            [relayId]
          )
          assert.deepStrictEqual((yield* listTags(bob)).tags, [])
          // A grant scoped to the Relay includes relay.read.
          yield* giveBobAppManagement
          assert.deepStrictEqual(
            (yield* listTags(bob)).tags.map((t) =>
              t.members.map((m) => m.instanceId)
            ),
            [[relayId]]
          )
          assert.deepStrictEqual(
            (yield* selectRows<{ schedule_id: string }>("schedule_target")).map(
              (r) => r.schedule_id
            ),
            [explicit]
          )
          yield* change([one, two], [])
          const ids = selectRows<{ schedule_id: string }>(
            "schedule_target"
          ).pipe(
            Effect.map((rows) =>
              rows
                .map((row) => row.schedule_id)
                .sort((a, b) => a.localeCompare(b))
            )
          )
          assert.deepStrictEqual(yield* ids, [live, explicit].sort())
          yield* change([], [one])
          assert.deepStrictEqual(yield* ids, [live, explicit].sort())
          yield* change([], [two])
          assert.deepStrictEqual(yield* ids, [explicit])
          assert.deepStrictEqual(
            (yield* listTags(alice)).tags.map(
              (t) => t.members.filter((m) => m.kind === "app").length
            ),
            [0, 0]
          )
          yield* change([two], [])
          assert.deepStrictEqual(yield* ids, [live, explicit].sort())
        })
    )

    it.effect(
      "keeps scoped variables accessible when the last member leaves and blocks Relay retirement before it begins",
      () =>
        Effect.gen(function* () {
          yield* seed
          const id = "aaaaaaaaaaaa"
          yield* createInstanceGroupEffect({
            id,
            name: "Pinewood",
            createdBy: alice.id,
          })
          yield* addInstanceGroupMemberEffect(id, {
            instanceId: appId,
            kind: "app",
            relayId,
          })
          const variable = yield* runOperation(
            changeVariable,
            {
              action: "create",
              scope: { kind: "group", id },
              name: "GROUP_KEY",
              value: "secret",
            },
            { user: alice }
          )
          assert.isTrue(
            yield* Effect.isFailure(requireEmptyVariableScope("group", id))
          )
          yield* removeInstanceGroupMemberEffect(appId)
          assert.equal(
            yield* runOperation(
              revealValue,
              { id: variable.id, field: "value" },
              { user: alice }
            ),
            "secret"
          )
          yield* runOperation(
            changeVariable,
            { action: "delete", id: variable.id },
            { user: alice }
          )
          assert.isNull(yield* loadInstanceGroupEffect(id))
          yield* runOperation(
            changeVariable,
            {
              action: "create",
              scope: { kind: "relay", id: relayId },
              name: "RELAY_KEY",
              value: "secret",
            },
            { user: alice }
          )
          assert.isTrue(
            yield* Effect.isFailure(
              Effect.tryPromise(() => deletePersistedRelay(relayId))
            )
          )
          assert.equal(
            (yield* selectRows<{ enabled: number }>("relay"))[0]?.enabled,
            1
          )
        })
    )
    it.effect(
      "refuses both ways of granting a source the App owner cannot use",
      () =>
        Effect.gen(function* () {
          yield* seed
          const other = "bbbbbbbbbbbb"
          yield* createAppRecordEffect({
            appId: other,
            relayId,
            createdBy: bob.id,
            name: "Bob's App",
          })
          yield* giveBobAppManagement
          assert.isTrue(
            (yield* valueLibrary(bob)).scopes.some(
              (s) => s.kind === "app" && s.id === other
            )
          )
          const saved = yield* runOperation(
            changeVariable,
            {
              action: "create",
              scope: { kind: "relay", id: relayId },
              name: "NETWORK",
              value: "secret",
            },
            { user: alice }
          )
          const grant = {
            name: "NETWORK",
            source: { id: saved.id, field: "value" as const },
          }
          assert.isTrue(
            yield* Effect.isFailure(
              runOperation(
                changeLink,
                { appId: other, relayId, ...grant },
                { user: alice }
              )
            )
          )
          assert.isTrue(
            yield* Effect.isFailure(
              runOperation(
                changeAppConfig,
                {
                  appId: other,
                  relayId,
                  config: { environment: "NETWORK={{ var.NETWORK }}" },
                  environmentEdits: { release: [], approve: [grant] },
                },
                { user: alice }
              )
            )
          )
          assert.isEmpty(yield* appValueLinks(other))
        })
    )
    it.effect(
      "saves an edited environment and its grants together and refuses stale or unauthorized replacements",
      () =>
        Effect.gen(function* () {
          yield* seed
          const saved = yield* runOperation(
            changeVariable,
            {
              action: "create",
              scope: { kind: "relay", id: relayId },
              name: "NETWORK",
              value: "pinewood",
            },
            { user: alice }
          )
          const secret = yield* runOperation(
            changeVariable,
            {
              action: "create",
              scope: { kind: "personal", id: bob.id },
              name: "PRIVATE",
              value: "private",
            },
            { user: bob }
          )
          const grant = (id: string) => ({
            name: "NETWORK",
            source: { id, field: "value" as const },
          })
          const save = (
            environment: string,
            release: { name: string; sourceId: string; revision: number }[],
            approve: ReturnType<typeof grant>[] = []
          ) =>
            runOperation(
              changeAppConfig,
              {
                appId,
                relayId,
                config: { environment },
                environmentEdits: { release, approve },
              },
              { user: alice }
            )
          const text = "NETWORK={{ var.NETWORK }}"
          yield* save(text, [], [grant(saved.id)])
          const [link] = yield* appValueLinks(appId)
          const previous = {
            name: "NETWORK",
            sourceId: saved.id,
            revision: Number(link!.updated_at),
          }
          const rendered = Effect.gen(function* () {
            const app = yield* loadAppConfigEffect(relayId, appId)
            const config = yield* deploymentValues(relayId, appId, app!.config)
            return appEnvironmentVariables(config.environment).get("NETWORK")
          })
          assert.equal(yield* rendered, "pinewood")
          assert.isTrue(
            yield* Effect.isFailure(
              save("NETWORK=broken", [
                { ...previous, revision: previous.revision - 1 },
              ])
            )
          )
          assert.isTrue(
            yield* Effect.isFailure(save(text, [previous], [grant(secret.id)]))
          )
          assert.equal(yield* rendered, "pinewood")
          yield* save("NETWORK=local", [previous])
          assert.equal(yield* rendered, "local")
          assert.isEmpty(yield* appValueLinks(appId))
        })
    )
    it.effect(
      "pins a field through alias collisions, renames and deletion, without granting other fields",
      () =>
        Effect.gen(function* () {
          yield* seed
          const first = "666666666666",
            second = "777777777777"
          for (const id of [first, second]) {
            yield* createAppRecordEffect({
              appId: id,
              relayId,
              createdBy: alice.id,
              name: "Proxy " + id,
            })
            yield* runOperation(
              changeAlias,
              { id, alias: "velocity" },
              { user: alice }
            )
          }
          assert.isTrue(yield* Effect.isFailure(readAlias(bob, first)))
          assert.isEmpty(yield* visibleAliases(bob))
          assert.lengthOf(
            (yield* visibleAliases(alice)).filter(
              (s) => s.alias === "velocity"
            ),
            2
          )
          assert.isTrue(
            yield* Effect.isFailure(
              runOperation(
                changeAlias,
                { id: first, alias: "hijacked" },
                { user: bob }
              )
            )
          )
          assert.equal((yield* readAlias(alice, first)).alias, "velocity")
          const deploy = (field: string) =>
            deploymentValues(relayId, appId, {
              ...defaultAppConfig,
              environment:
                "COPY={{ velocity." +
                field +
                " }}\nME={{ self.id }}\nOWNER={{ account.id }}\nNODE={{ relay.id }}",
            })
          assert.isTrue(yield* Effect.isFailure(deploy("id")))
          const grant = (id: string, name: string) =>
            runOperation(
              changeLink,
              { appId, relayId, name, source: { id, field: "id" } },
              { user: alice }
            )
          yield* grant(first, "PROXY")
          yield* grant(first, "ALSO_PROXY")
          assert.isTrue(yield* Effect.isFailure(grant(second, "OTHER")))
          assert.isTrue(yield* Effect.isFailure(deploy("name")))
          yield* runOperation(
            changeAlias,
            { id: first, alias: "new-name" },
            { user: alice }
          )
          const env = appEnvironmentVariables((yield* deploy("id")).environment)
          assert.equal(env.get("COPY"), first)
          assert.equal(env.get("NODE"), relayId)
          assert.equal(env.get("ME"), appId)
          assert.equal(env.get("OWNER"), alice.id)
          yield* deleteAppRecordEffect(relayId, first)
          assert.isTrue(yield* Effect.isFailure(deploy("id")))
        })
    )
    it.effect(
      "keeps App variables private to their App and applies them without a second step",
      () =>
        Effect.gen(function* () {
          yield* seed
          const other = "bbbbbbbbbbbb"
          yield* createAppRecordEffect({
            appId: other,
            relayId,
            name: "Other",
            createdBy: alice.id,
          })
          const input = {
            action: "create",
            scope: { kind: "app", id: appId },
            name: "TOKEN",
            value: "app-secret",
          } as const
          assert.isTrue(
            yield* Effect.isFailure(
              runOperation(changeVariable, input, { user: bob })
            )
          )
          const { id } = yield* runOperation(changeVariable, input, {
            user: alice,
          })
          const ref = { id, field: "value" as const }
          const token = (target: string) =>
            deploymentValues(relayId, target, defaultAppConfig).pipe(
              Effect.map((config) =>
                appEnvironmentVariables(config.environment).get("TOKEN")
              )
            )
          assert.equal(yield* token(appId), "app-secret")
          assert.isUndefined(yield* token(other))
          assert.notInclude(JSON.stringify(yield* valueLibrary(bob)), id)
          assert.isTrue(
            yield* Effect.isFailure(
              runOperation(revealValue, ref, { user: bob })
            )
          )
          assert.isTrue(
            yield* Effect.isFailure(
              runOperation(
                changeLink,
                { relayId, appId: other, name: "TOKEN", source: ref },
                { user: alice }
              )
            )
          )
          assert.isTrue(
            yield* Effect.isFailure(
              runOperation(
                changeLink,
                { relayId, appId, name: "TOKEN", source: null },
                { user: alice }
              )
            )
          )
          yield* runOperation(
            changeVariable,
            { action: "replace", id, value: "updated" },
            { user: alice }
          )
          assert.equal(yield* token(appId), "updated")
          yield* runOperation(
            changeVariable,
            { action: "delete", id },
            { user: alice }
          )
          assert.isUndefined(yield* token(appId))
          yield* runOperation(changeVariable, input, { user: alice })
          yield* deleteAppRecordEffect(relayId, appId)
          assert.isEmpty(yield* selectRows("shared_variable"))
          assert.isEmpty(yield* selectRows("value_link"))
        })
    )
    it.effect(
      "lists authorized metadata over a read-only CLI link and edits notes without rotating the value",
      () =>
        Effect.gen(function* () {
          yield* seed
          const { token } = yield* insertCliCredential(alice.id, {
            mode: "read_only",
          })
          const list = askCliApi("/variables", { token })
          const save = (user: AuthenticatedUser, notes: string) =>
            runOperation(
              changeVariable,
              {
                action: "create",
                name: "ENDPOINT",
                scope: { kind: "personal", id: user.id },
                value: "secret-endpoint",
                notes,
              },
              { user }
            )
          const { id } = yield* save(alice, "Telemetry 📈\nメトリクス")
          yield* save(bob, "Private to Bob")
          const listed = yield* list
          assert.equal(listed.status, 200)
          assert.deepStrictEqual(listed.body, {
            variables: [
              {
                id,
                name: "ENDPOINT",
                scope: { kind: "personal", id: alice.id, label: "Personal" },
                reference: "{{ var.ENDPOINT }}",
                notes: "Telemetry 📈\nメトリクス",
              },
            ],
          })
          const edit = { action: "notes" as const, id, notes: "Updated" }
          assert.isTrue(
            yield* Effect.isFailure(
              runOperation(changeVariable, edit, { user: bob })
            )
          )
          yield* runOperation(changeVariable, edit, { user: alice })
          assert.include((yield* list).text, "Updated")
          const reveal = runOperation(
            revealValue,
            { id, field: "value" },
            { user: alice }
          )
          assert.equal(yield* reveal, "secret-endpoint")
          yield* runOperation(
            changeVariable,
            { action: "replace", id, value: "rotated" },
            { user: alice }
          )
          assert.include((yield* list).text, "Updated")
          yield* runOperation(
            changeVariable,
            { ...edit, notes: "" },
            { user: alice }
          )
          assert.notInclude((yield* list).text, "Updated")
          assert.equal(yield* reveal, "rotated")
        })
    )
    it.effect(
      "requires an explicit Personal grant per App and rechecks ownership on deploy",
      () =>
        Effect.gen(function* () {
          yield* seed
          const { id } = yield* runOperation(
            changeVariable,
            {
              action: "create",
              scope: { kind: "personal", id: alice.id },
              name: "TOKEN",
              value: "unique-secret",
            },
            { user: alice }
          )
          const ref = { id, field: "value" as const }
          assert.notInclude(
            JSON.stringify(yield* valueLibrary(alice)),
            "unique-secret"
          )
          assert.notInclude(
            JSON.stringify(yield* selectRows("shared_variable")),
            "unique-secret"
          )
          assert.notInclude(JSON.stringify(yield* valueLibrary(bob)), id)
          assert.isTrue(
            yield* Effect.isFailure(
              runOperation(revealValue, ref, { user: bob })
            )
          )
          assert.equal(
            yield* runOperation(revealValue, ref, { user: alice }),
            "unique-secret"
          )
          const other = "bbbbbbbbbbbb"
          yield* createAppRecordEffect({
            appId: other,
            relayId,
            createdBy: alice.id,
            name: "Other",
          })
          const deploy = (target: string) =>
            deploymentValues(relayId, target, defaultAppConfig).pipe(
              Effect.map((config) =>
                appEnvironmentVariables(config.environment).get("TOKEN")
              )
            )
          const grant = { name: "TOKEN", source: ref }
          yield* runOperation(
            changeLink,
            { appId, relayId, ...grant },
            { user: alice }
          )
          assert.equal(yield* deploy(appId), "unique-secret")
          assert.isUndefined(yield* deploy(other))
          yield* runOperation(
            changeVariable,
            { action: "replace", id, value: "rotated" },
            { user: alice }
          )
          assert.equal(yield* deploy(appId), "rotated")
          assert.include((yield* valueLibrary(alice)).personalAppIds, appId)
          yield* runOperation(
            changeLink,
            { appId, relayId, ...grant, updateOnDeploy: false },
            { user: alice }
          )
          assert.equal(yield* deploy(appId), "rotated")

          yield* giveBobAppManagement
          // Bob can manage this App but cannot reveal Alice's Personal value.
          assert.isTrue(
            yield* Effect.isFailure(
              runOperation(
                revealValue,
                {
                  id: appId,
                  field: "environment",
                  ...grant,
                },
                { user: bob }
              )
            )
          )
          const transfer = transferResourceOwnershipEffect(alice, {
            resourceType: "app",
            resourceId: appId,
            relayId,
            userId: bob.id,
          })
          assert.include((yield* Effect.flip(transfer)).message, "TOKEN")
          assert.equal(yield* deploy(appId), "rotated")
          yield* runOperation(
            changeLink,
            { appId, relayId, name: "TOKEN", source: null },
            { user: alice }
          )
          yield* transfer
          assert.notInclude((yield* valueLibrary(alice)).personalAppIds, appId)
          assert.isUndefined(yield* deploy(appId))
          assert.isTrue(
            yield* Effect.isFailure(
              runOperation(
                changeLink,
                { appId, relayId, ...grant },
                { user: alice }
              )
            )
          )
          assert.isTrue(
            yield* Effect.isFailure(
              runOperation(
                changeAppConfig,
                {
                  appId,
                  relayId,
                  config: { environment: "TOKEN={{ var.TOKEN }}" },
                  environmentEdits: { release: [], approve: [grant] },
                },
                { user: alice }
              )
            )
          )
          assert.isEmpty(yield* appValueLinks(appId))
          yield* runOperation(
            changeVariable,
            { action: "delete", id },
            { user: alice }
          )
        })
    )
    it.effect(
      "uses the new login after rotation without exposing it through discovery or stale app settings",
      () =>
        Effect.gen(function* () {
          yield* seed
          const databaseId = "bbbbbbbbbbbb"
          yield* createManagedDatabaseRecordEffect({
            brickId: "mysql",
            brickSource: "https://bricks.test/mysql.yml",
            createdBy: alice.id,
            databaseId,
            databaseName: "kiln_main",
            engine: "mysql",
            internalPort: 3306,
            name: "Pinewood",
            password: "original",
            relayId,
            username: "kiln_user",
          })
          const field = { id: databaseId, field: "password" as const }
          assert.isTrue(
            yield* Effect.isFailure(
              runOperation(
                revealValue,
                { id: databaseId, field: "yaml" },
                { user: bob }
              )
            )
          )
          yield* runOperation(
            changeLink,
            { appId, relayId, name: "DB_PASS", source: field },
            { user: alice }
          )
          const recipeId = "cccccccccccc"
          yield* createAppRecordEffect({
            appId: recipeId,
            relayId,
            name: "Recipe",
            createdBy: alice.id,
            environment: "DB_PASS=old-install-snapshot",
            installedLinks: [
              {
                name: "DB_PASS",
                sourceId: databaseId,
                field: "password",
                alias: "main",
              },
            ],
          })
          assert.isTrue(
            yield* Effect.isFailure(
              runOperation(
                changeAppConfig,
                {
                  appId: recipeId,
                  relayId,
                  config: {
                    environment:
                      "DB_PASS=old-install-snapshot\nCOPY={{ var.COPY }}",
                  },
                  environmentEdits: {
                    release: [],
                    approve: [
                      {
                        name: "COPY",
                        source: { id: appId, field: "id" },
                        alias: "main",
                      },
                    ],
                  },
                },
                { user: alice }
              )
            )
          )
          const recipe = {
            appId: recipeId,
            relayId,
            name: "DB_PASS",
            source: field,
          }
          yield* runOperation(
            changeLink,
            { ...recipe, updateOnDeploy: false },
            { user: alice }
          )
          yield* rotateManagedDatabaseCredentialEffect(
            relayId,
            databaseId,
            'new:#"pass'
          )
          const sent = yield* deploymentValues(relayId, appId, defaultAppConfig)
          assert.equal(
            appEnvironmentVariables(sent.environment).get("DB_PASS"),
            'new:#"pass'
          )
          const config = (yield* loadAppConfigEffect(relayId, recipeId))!.config
          const recipePassword = deploymentValues(
            relayId,
            recipeId,
            config
          ).pipe(
            Effect.map((c) =>
              appEnvironmentVariables(c.environment).get("DB_PASS")
            )
          )
          yield* runOperation(
            changeLink,
            { ...recipe, name: "LIVE_PASS", alias: "main" },
            { user: alice }
          )
          // Run this again after the two copies agree.
          const copied = deploymentValues(relayId, recipeId, {
            ...config,
            environment: "COPY={{ main.password }}",
          })
          assert.isTrue(yield* Effect.isFailure(copied))
          assert.equal(yield* recipePassword, "original")
          yield* runOperation(
            changeLink,
            { ...recipe, updateOnDeploy: true },
            { user: alice }
          )
          assert.equal(yield* recipePassword, 'new:#"pass')
          assert.equal(
            appEnvironmentVariables((yield* copied).environment).get("COPY"),
            'new:#"pass'
          )
          yield* deleteAppRecordEffect(relayId, recipeId)
          const block = yield* runOperation(
            revealValue,
            { id: databaseId, field: "yaml" },
            { user: alice }
          )
          assert.include(block, "password: " + JSON.stringify('new:#"pass'))
          assert.notInclude(JSON.stringify(yield* valueLibrary(alice)), "new:#")
          yield* deleteAppRecordEffect("cccccccccccc", appId)
          assert.lengthOf((yield* valueLibrary(alice)).links, 1)
        })
    )
    it.effect(
      "keeps a private copy across rotations until the App resumes updates",
      () =>
        Effect.gen(function* () {
          yield* seed
          const { id } = yield* runOperation(
            changeVariable,
            {
              action: "create",
              scope: { kind: "relay", id: relayId },
              name: "TOKEN",
              value: "private-original",
            },
            { user: alice }
          )
          const source = { id, field: "value" as const }
          const link = { appId, relayId, name: "APP_TOKEN", source }
          yield* runOperation(changeLink, link, { user: alice })
          const updates = (updateOnDeploy: boolean, user = alice) =>
            runOperation(changeLink, { ...link, updateOnDeploy }, { user })
          const read = (user: AuthenticatedUser) =>
            runOperation(
              revealValue,
              {
                id: appId,
                name: link.name,
                field: "environment",
                source,
              },
              { user }
            )
          const deployed = deploymentValues(
            relayId,
            appId,
            defaultAppConfig
          ).pipe(
            Effect.map((config) =>
              appEnvironmentVariables(config.environment).get(link.name)
            )
          )
          assert.isTrue(yield* Effect.isFailure(updates(false, bob)))
          yield* updates(false)
          yield* runOperation(
            changeVariable,
            { action: "replace", id, value: "rotated" },
            { user: alice }
          )
          yield* updates(false)
          assert.equal(yield* deployed, "private-original")
          assert.equal(yield* read(alice), "private-original")
          assert.isTrue(yield* Effect.isFailure(read(bob)))
          assert.notInclude(
            JSON.stringify(yield* selectRows("value_link")),
            "private-original"
          )
          const library = yield* valueLibrary(alice)
          assert.notInclude(JSON.stringify(library), "private-original")
          assert.isFalse(library.links[0]?.updateOnDeploy)
          yield* updates(true)
          assert.equal(yield* read(alice), "rotated")
          assert.equal(yield* deployed, "rotated")
          assert.isTrue((yield* valueLibrary(alice)).links[0]?.updateOnDeploy)
        })
    )
    it.effect(
      "resolves the selected source at deploy and protects it until its App is gone",
      () =>
        Effect.gen(function* () {
          yield* seed
          const { id } = yield* runOperation(
            changeVariable,
            {
              action: "create",
              scope: { kind: "relay", id: relayId },
              name: "TOKEN",
              value: "original",
            },
            { user: alice }
          )
          const source = { id, field: "value" as const }
          assert.isTrue(
            yield* Effect.isFailure(
              runOperation(revealValue, source, { user: bob })
            )
          )
          yield* runOperation(
            changeLink,
            { appId, relayId, name: "API_TOKEN", source },
            { user: alice }
          )
          const deploy = deploymentValues(relayId, appId, defaultAppConfig)
          assert.equal(
            appEnvironmentVariables((yield* deploy).environment).get(
              "API_TOKEN"
            ),
            "original"
          )
          yield* runOperation(
            changeVariable,
            { action: "replace", id, value: "rotated" },
            { user: alice }
          )
          assert.equal(
            appEnvironmentVariables((yield* deploy).environment).get(
              "API_TOKEN"
            ),
            "rotated"
          )
          assert.notInclude(
            (yield* loadAppConfigEffect(relayId, appId))?.config.environment ??
              "",
            "rotated"
          )
          assert.equal((yield* valueLibrary(alice)).links[0]?.appName, "Stats")
          const table = yield* variableTable(alice)
          assert.deepEqual(
            table.sources.map((s) => s.id),
            [id]
          )
          assert.equal(table.links[0]?.appName, "Stats")
          assert.isTrue(table.links[0]?.pending)
          assert.notInclude(JSON.stringify(table), "rotated")
          // Management of the linked App alone doesn't grant the Relay variable.
          yield* giveBobAppManagement
          const hidden = yield* variableTable(bob)
          assert.isEmpty(hidden.sources)
          assert.isEmpty(hidden.links)
          const remove = runOperation(
            changeVariable,
            { action: "delete", id },
            { user: alice }
          )
          assert.isTrue(yield* Effect.isFailure(remove))
          yield* deleteAppRecordEffect(relayId, appId)
          yield* remove
          assert.isTrue(
            yield* Effect.isFailure(
              runOperation(revealValue, source, { user: alice })
            )
          )
        })
    )
  })
})

test("ranks visible matches by membership, then Relay, without breaking ties or overriding a pin", () => {
  const source = (id: string, groupId: string, node: string): ValueSource => ({
    kind: "server",
    id,
    label: id,
    context: "Game server",
    fields: ["host"],
    groupId,
    relayId: node,
    alias: "velocity",
  })
  const own = source("owner", "mine", "local")
  const one = source("one", "mine", "remote")
  const two = source("two", "mine", "local")
  const other = source("three", "else", "local")
  const remote = source("four", "else", "remote")
  const all = [own, one, two, other, remote]
  const choose = (sources: ValueSource[], pin?: string) =>
    aliasCandidates(
      sources,
      { id: own.id, relayId: "local" },
      "velocity",
      "host",
      pin
    )
  assert.deepEqual(choose(all), [one, two])
  assert.deepEqual(choose([own, other, remote]), [other])
  assert.deepEqual(choose([own, remote]), [remote])
  assert.deepEqual(choose(all, remote.id), [remote])
  assert.deepEqual(choose(all, "deleted"), [])
})
