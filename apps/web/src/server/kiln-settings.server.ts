import {
  kilnSetting,
  kilnSettings,
  kilnSettingsAgree,
  relayInstallationSchema,
  relaySettingsAnswerSchema,
  type KilnSettingWrite,
} from "@workspace/contracts"
import { Effect } from "effect"

import { heartbeatState, wakeHeartbeat } from "@/alerts/heartbeat.server"
import type { HeartbeatState } from "@/alerts/heartbeat.server"
import { kilnInstallationId } from "@/effect/installation"
import {
  keepRelaySettingsAnswer,
  kilnSettingsForRelays,
  relaySettingsAnswers,
  reloadKilnSettings,
  saveKilnSetting as saveSetting,
} from "@/effect/kiln-settings"
import { promiseEffect } from "@/effect/promise"
import {
  forkAppEffect,
  runAppEffect,
  telemetryDefaults,
} from "@/effect/runtime"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import type { PersistedRelay } from "@/lib/relay-registry"
import { savedSettings } from "@/lib/settings"
import { outsideOperation } from "@/operations/current"
import { exclusive, settingsKey } from "@/operations/lanes"
import {
  operation,
  platformAdministrator,
  runOperation,
  runOperationPromise,
} from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import { requirePlatformAdministrator } from "@/server/platform-access.server"

// Kiln's Settings page. The installation's settings table is what Kiln runs
// with: a save is checked, written to it, and sent to every connected Relay
// of the installation, and a Relay is sent them all when it joins. Beside
// them Hearth keeps where each Relay stands, as it answers: the settings its
// own container sets otherwise, and the ones it takes up when it restarts.
// See docs/kiln-settings.md.

/** One setting as the table and the Relays' answers have it. */
export interface KilnSettingState {
  readonly name: string
  /** As the installation has it: null when unset, and always for a secret. */
  readonly value: string | null
  /** Whether it has a value, which a secret's `value` doesn't say. */
  readonly set: boolean
  /** What applies while it's unset, if anything does. */
  readonly fallback: string | null
  /** Whether Hearth takes its value up only when it next starts. */
  readonly restart: boolean
  /** Relays whose own containers set it otherwise, with what each has. */
  readonly differs: ReadonlyArray<{
    readonly relay: string
    readonly relayId: string
    readonly value: string | null
  }>
  /** Relays that take its value up only when they next start. */
  readonly restarting: ReadonlyArray<{
    readonly relay: string
    readonly relayId: string
  }>
}

/** The Relays a change wasn't taken by, each with why. */
export interface KilnSettingsSent {
  readonly refused: ReadonlyArray<string>
}

const enabledRelays = () =>
  promiseEffect(async () => {
    const { listPersistedRelays } = await import("@/lib/relay-registry")
    return (await listPersistedRelays()).filter((relay) => relay.enabled)
  })

const connectedRelays = () =>
  Effect.gen(function* () {
    const { relayConnected } = yield* promiseEffect(
      () => import("@/lib/relay-connection")
    )
    return (yield* enabledRelays()).filter((relay) => relayConnected(relay.id))
  })

const settingStates = Effect.fn("KilnSettings.list")(function* () {
  // A paused Relay takes no changes, so where it stood says nothing now.
  const [relays, answers] = yield* Effect.all([
    enabledRelays(),
    relaySettingsAnswers(),
  ])
  const standing = relays.flatMap((relay) => {
    const answer = answers.get(relay.id)
    return answer ? [{ answer, relay }] : []
  })
  // The table is what Kiln runs with: a setting with no row is unset.
  const saved = savedSettings()
  return kilnSettings.map((setting): KilnSettingState => {
    const value = saved?.rows.get(setting.name) ?? null
    return {
      name: setting.name,
      value: setting.kind === "secret" ? null : value,
      set: value !== null,
      // A build's own telemetry target is what an unset one means.
      fallback:
        (setting.kind === "secret"
          ? undefined
          : telemetryDefaults[setting.name]?.trim()) ||
        setting.fallback ||
        null,
      restart:
        Boolean(setting.hearth && setting.restart) &&
        !kilnSettingsAgree(setting, saved?.started.get(setting.name), value),
      differs: standing.flatMap(({ answer, relay }) =>
        answer.differs
          .filter(({ name }) => name === setting.name)
          .map((differing) => ({
            relay: relay.name,
            relayId: relay.id,
            value: differing.value,
          }))
      ),
      restarting: standing
        .filter(({ answer }) => answer.restart.includes(setting.name))
        .map(({ relay }) => ({ relay: relay.name, relayId: relay.id })),
    }
  })
})

/** Every setting, for a platform administrator's Settings page. */
export async function kilnSettingStates(): Promise<Array<KilnSettingState>> {
  await requirePlatformAdministrator()
  return runAppEffect("kilnSettings.list", settingStates())
}

/** How the heartbeat is getting there, for a platform administrator. */
export async function kilnHeartbeat(): Promise<HeartbeatState> {
  await requirePlatformAdministrator()
  return heartbeatState()
}

/** This installation's ID, for a platform administrator. */
export async function installationId(): Promise<string> {
  await requirePlatformAdministrator()
  return kilnInstallationId()
}

// Sends one Relay the installation's settings and keeps what it answers.
// It takes the ones in `take` over what its own container sets; the rest it
// leaves as its container has them, and says so. False for a Relay of
// another installation, which is sent nothing: settings hold credentials.
const sendTo = Effect.fn("KilnSettings.send")(function* (
  relay: PersistedRelay,
  take: ReadonlyArray<string>,
  subject: string | undefined
) {
  const { relayRpc } = yield* promiseEffect(
    () => import("@/lib/relay-connection")
  )
  const ours = kilnInstallationId()
  const theirs = relayInstallationSchema.parse(
    yield* promiseEffect(() =>
      relayRpc(relay, "relay.installation.read", {}, 10_000, subject)
    )
  )
  if (theirs.installationId !== ours) return false
  const answer = relaySettingsAnswerSchema.parse(
    yield* promiseEffect(() =>
      relayRpc(
        relay,
        "relay.settings.write",
        { installationId: ours, settings: kilnSettingsForRelays(), take },
        10_000,
        subject
      )
    )
  )
  yield* keepRelaySettingsAnswer(relay.id, answer)
  return true
})

// The same to several Relays at once, answering with the ones that refused.
const sendToEach = (
  relays: ReadonlyArray<PersistedRelay>,
  take: ReadonlyArray<string>,
  subject: string | undefined
) =>
  Effect.forEach(
    relays,
    (relay) =>
      sendTo(relay, take, subject).pipe(
        Effect.as<string | null>(null),
        Effect.catch((cause) =>
          Effect.succeed(
            `${relay.name}: ${cause instanceof Error ? cause.message : "It didn't answer"}`
          )
        )
      ),
    { concurrency: "unbounded" }
  ).pipe(
    Effect.map((sent): KilnSettingsSent => ({
      refused: sent.filter((refusal) => refusal !== null),
    }))
  )

/** Tells open Settings pages to read the settings again. */
function publishKilnSettings(): void {
  publishRealtimeChange({
    audience: { kind: "platform-admins" },
    topics: ["kiln-settings"],
    type: "hearth.invalidate",
  })
}

// The variable is recorded, never its value, which may be a secret.
const settingAudit = (name: string) => ({ id: name, kind: "platform" })

const save = operation<KilnSettingWrite>()({
  name: "kiln.settings.save",
  doing: "Changing Kiln's settings",
  authorize: ({ user }) => platformAdministrator(user),
  locks: () => [exclusive(settingsKey)],
  run: ({ input, subject }) =>
    Effect.gen(function* () {
      yield* saveSetting(input.name, input.value)
      if (input.name === "KILN_HEARTBEAT_URL") wakeHeartbeat()
      // The table has it now, whatever a Relay makes of it. A Relay whose
      // own container sets it keeps its own and says so; one that isn't
      // connected is sent it when it joins.
      return kilnSetting(input.name)?.relay
        ? yield* sendToEach(yield* connectedRelays(), [], subject)
        : { refused: [] }
    }),
  audit: ({ input }) => settingAudit(input.name),
  publish: publishKilnSettings,
})

/** Saves one of Kiln's settings, or clears it with a null value. */
export async function saveKilnSetting(
  input: KilnSettingWrite
): Promise<KilnSettingsSent> {
  return runOperationPromise(save, input, {
    user: await requireEligibleResourceUser(),
  })
}

// Tells the Relays whose own containers set a setting otherwise to take the
// installation's from now on.
const sync = operation<{ readonly name: string }>()({
  name: "kiln.settings.sync",
  doing: "Changing Kiln's settings",
  authorize: ({ user }) => platformAdministrator(user),
  locks: () => [exclusive(settingsKey)],
  run: ({ input, subject }) =>
    Effect.gen(function* () {
      const answers = yield* relaySettingsAnswers()
      const differing = (yield* connectedRelays()).filter((relay) =>
        answers.get(relay.id)?.differs.some(({ name }) => name === input.name)
      )
      if (differing.length === 0) {
        return yield* Effect.fail(
          new Error("No connected Relay sets it otherwise")
        )
      }
      return yield* sendToEach(differing, [input.name], subject)
    }),
  audit: ({ input }) => settingAudit(input.name),
  publish: publishKilnSettings,
})

/** Has the Relays that differ on a setting take the installation's. */
export async function syncKilnSetting(name: string): Promise<KilnSettingsSent> {
  return runOperationPromise(
    sync,
    { name },
    { user: await requireEligibleResourceUser() }
  )
}

// A Relay that has gone, or is paused, is sent them when it's back.
const offer = operation<string>()({
  name: "kiln.settings.offer",
  doing: "Sending a Relay Kiln's settings",
  locks: () => [exclusive(settingsKey)],
  run: ({ input: relayId }) =>
    Effect.gen(function* () {
      const relay = (yield* connectedRelays()).find(({ id }) => id === relayId)
      if (relay) yield* sendTo(relay, [], undefined)
    }),
  publish: publishKilnSettings,
})

/**
 * Starts sending one Relay the installation's settings, as it joins or is
 * resumed, without waiting for it: it takes its turn behind a save.
 */
export function offerKilnSettings(relayId: string): void {
  outsideOperation(() =>
    forkAppEffect(
      "kiln.settings.offer",
      runOperation(offer, relayId, { user: null }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("A Relay didn't take Kiln's settings", {
            cause,
            relayId,
          })
        )
      )
    )
  )
}

/**
 * Reads the settings table again and sends it on, after an import replaced
 * it under Hearth. The import holds Hearth whole, settings included.
 */
export const kilnSettingsReplaced = Effect.fn("KilnSettings.replaced")(
  function* () {
    yield* reloadKilnSettings()
    wakeHeartbeat()
    for (const relay of yield* connectedRelays()) offerKilnSettings(relay.id)
    publishKilnSettings()
  }
)
