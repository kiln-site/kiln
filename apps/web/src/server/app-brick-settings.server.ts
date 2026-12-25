import {
  appConfigSchema,
  appEnvironmentHolds,
  appEnvironmentVariables,
  appEnvironmentWith,
  brickAnswers,
  brickAnswersProblem,
  brickInputSensitive,
  brickInputs,
  changeableBrickInputs,
  redactedBrickInputs,
  type BrickInput,
  type BrickInputValue,
} from "@workspace/contracts"
import { Effect } from "effect"

import { InvalidRequestError } from "@/effect/errors"
import {
  changeInstanceGroupBrickEffect,
  instanceGroupOfEffect,
  loadInstanceGroupBrickEffect,
} from "@/effect/instance-groups"
import {
  changeAppEffect,
  type AppFollowing,
  type AppRecord,
} from "@/effect/managed-apps"
import { runAppEffect } from "@/effect/runtime"
import { newestBrickRevision } from "@/lib/brick-revisions.server"

// An App keeps the answers its Brick was installed with, and those its recipe
// marks `applies: redeploy` can be given again while it follows the Brick. A
// new one is saved where the App's others are, its group's for one of a
// group, so a later revision is made from it, together with the variables it
// is. Only the newest recipe is at hand, so the App has to be at it.

type Answers = Readonly<Record<string, BrickInputValue>>

type FollowingApp = Pick<AppFollowing, "kilnFile"> & {
  brick: NonNullable<AppFollowing["brick"]>
}

type Newest = NonNullable<Awaited<ReturnType<typeof newestBrickRevision>>>

/** An answer that can change. A sensitive one has no `value`: it is replaced unseen. */
export interface AppBrickSetting {
  input: BrickInput
  value?: BrickInputValue
}

export interface AppBrickSettings {
  /** It has to take its Brick's newest revision before any can change. */
  behind: boolean
  settings: Array<AppBrickSetting>
}

const refused = (message: string) => new InvalidRequestError({ message })

const changeable = (newest: Newest, { brick, kilnFile }: FollowingApp) =>
  brick.revision === newest.revision
    ? changeableBrickInputs(newest.definition, brick.member).filter(
        ({ variables }) =>
          variables.every(
            (name) =>
              brick.environment.includes(name) &&
              !kilnFile?.environment.includes(name)
          )
      )
    : []

// The group whose answers an App of a group Brick is made from, or null
// once it is no longer that group's member.
async function brickGroupId(appId: string, member: string) {
  const group = await runAppEffect(
    "instanceGroups.of",
    instanceGroupOfEffect(appId)
  )
  return group?.members.some(
    (one) => one.instanceId === appId && one.member === member
  )
    ? group.id
    : null
}

/** The answers of its Brick an App can change now. */
export async function readAppBrickSettings(
  app: AppRecord & Pick<AppFollowing, "brick" | "kilnFile">
): Promise<AppBrickSettings> {
  const { brick, kilnFile } = app
  const newest = brick && (await newestBrickRevision(brick.source))
  if (!brick || !newest) return { behind: false, settings: [] }
  if (brick.revision < newest.revision) {
    const could = changeableBrickInputs(newest.definition, brick.member)
    return { behind: could.length > 0, settings: [] }
  }
  const inputs = changeable(newest, { brick, kilnFile })
  if (inputs.length === 0) return { behind: false, settings: [] }
  let answers: Answers = brick.answers
  if (brick.member !== undefined) {
    const groupId = await brickGroupId(app.appId, brick.member)
    const kept =
      groupId === null
        ? null
        : await runAppEffect(
            "instanceGroups.loadBrick",
            loadInstanceGroupBrickEffect(groupId)
          )
    if (!kept) return { behind: false, settings: [] }
    answers = kept.answers
  }
  return {
    behind: false,
    settings: redactedBrickInputs(inputs.map(({ input }) => input)).map(
      (input) => {
        const value = answers[input.key]
        return value === undefined || brickInputSensitive(input)
          ? { input }
          : { input, value }
      }
    ),
  }
}

/**
 * Changes answers of the Brick an App follows, by input, and the variables
 * they are, as one step. Its containers get them on its next deployment.
 * Whoever calls it holds the App's configuration.
 */
export async function saveAppBrickSettings(
  app: AppRecord & Pick<AppFollowing, "brick">,
  values: Answers,
  subject: string
) {
  const { brick: follows } = app
  if (!follows) throw refused("This App follows no Brick")
  const { member } = follows
  const [newest, groupId] = await Promise.all([
    newestBrickRevision(follows.source),
    member === undefined ? null : brickGroupId(app.appId, member),
  ])
  if (!newest) throw refused("No catalog has its Brick any more")
  let variables = 0
  // Against the answers and the environment as they are saved now.
  const changed = Effect.fnUntraced(function* (
    current: FollowingApp,
    environment: string,
    answers: Answers
  ) {
    if (current.brick.revision < newest.revision) {
      return yield* refused(
        `Update ${newest.name} to its newest revision to change its answers`
      )
    }
    const inputs = changeable(newest, current).filter(({ input }) =>
      Object.hasOwn(values, input.key)
    )
    for (const [key, value] of Object.entries(values)) {
      const input = inputs.find((one) => one.input.key === key)?.input
      if (!input) {
        return yield* refused(`${key} isn't an answer this App can change`)
      }
      if (value === "") return yield* refused(`${input.label} is required`)
      // It would be read as another instance's value.
      if (String(value).includes("{{")) {
        return yield* refused(`${input.label} can't hold {{`)
      }
      // An App's environment is kept a line to a variable.
      if (!appEnvironmentHolds(String(value))) {
        return yield* refused(`${input.label} can't hold a line break or a NUL`)
      }
    }
    // Read as an install reads them: the CLI sends a number as text.
    const next = brickAnswers(
      brickInputs(newest.definition),
      { ...answers, ...values },
      new Set()
    )
    const problem = brickAnswersProblem(
      inputs.map(({ input }) => input),
      next
    )
    if (problem !== null) return yield* refused(problem.message)
    // As its field in Hearth takes it: Prometheus won't start on 1.5 days.
    for (const { input } of inputs) {
      const value = next[input.key]
      if (typeof value === "number" && !Number.isInteger(value)) {
        return yield* refused(`${input.label} must be a whole number`)
      }
    }
    const set = new Map(
      inputs.flatMap(({ input, variables: names }) =>
        names.map((name) => [name, String(next[input.key])] as const)
      )
    )
    const before = appEnvironmentVariables(environment)
    variables = [...set].filter(
      ([name, value]) => before.get(name) !== value
    ).length
    const after = appEnvironmentWith(environment, set.keys(), set)
    // Saved longer than it can be, it couldn't be read again.
    if (!appConfigSchema.shape.environment.safeParse(after).success) {
      return yield* refused(
        "The environment would be longer than an App's can be"
      )
    }
    return { answers: next, environment: after }
  })
  const { config } = await runAppEffect(
    "apps.brick.configure",
    changeAppEffect(
      app.relayId,
      app.appId,
      Effect.fnUntraced(function* ({ brick, config, kilnFile }) {
        if (brick === null) return yield* refused("This App follows no Brick")
        const current = { brick, kilnFile }
        if (member === undefined) {
          const { answers, environment } = yield* changed(
            current,
            config.environment,
            brick.answers
          )
          return {
            brick: { ...brick, answers },
            config: { ...config, environment },
          }
        }
        // Joins this transaction: the group's answer and the App's
        // variables are saved together or not at all.
        const environment =
          groupId === null
            ? null
            : yield* changeInstanceGroupBrickEffect(groupId, (kept) =>
                changed(current, config.environment, kept.answers).pipe(
                  Effect.map((next) => ({
                    keep: { ...kept, answers: next.answers },
                    made: next.environment,
                  }))
                )
              )
        if (environment === null) {
          return yield* refused(
            "This App is no longer in the group its Brick made"
          )
        }
        return { brick, config: { ...config, environment } }
      }),
      subject
    )
  )
  return { config, variables }
}
