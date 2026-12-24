import {
  appBrickSettings,
  appEnvironmentVariables,
  appEnvironmentWith,
  brickInputProblem,
  fillBrickTemplate,
  type AppBrickSetting,
  type BrickInput,
  type BrickInputValue,
  type BrickRecipe,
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

// An App that follows a Brick keeps what the Brick set, but some answers
// are its owner's to change after it is installed, such as how long it
// keeps data (`appBrickSettings`). The answer is kept where the App's
// others are, its group's for one of a group, so a later revision of the
// Brick is made from it, and the variables it fills are written with it.
// Nothing else is made again: the App stays at the revision it has.

type Answers = Readonly<Record<string, BrickInputValue>>

type FollowingApp = Pick<AppFollowing, "config" | "kilnFile"> & {
  brick: NonNullable<AppFollowing["brick"]>
}

const refused = (message: string) => new InvalidRequestError({ message })

// The variables a setting fills, with these answers.
const filled = (setting: AppBrickSetting, answers: Answers) =>
  Object.entries(setting.environment).map(
    ([name, template]) =>
      [
        name,
        fillBrickTemplate(template, (key) =>
          Object.hasOwn(answers, key) ? String(answers[key]) : undefined
        ),
      ] as const
  )

// Those this App has. Its recipe is the Brick's newest and the App may be
// at an older one, so a setting counts only where the recipe makes the very
// variables the App has now from the answers it has now.
function settingsOf(recipe: BrickRecipe, app: FollowingApp, answers: Answers) {
  const variables = appEnvironmentVariables(app.config.environment)
  return appBrickSettings(recipe, app.brick.member).filter(
    (setting) =>
      Object.hasOwn(answers, setting.input.key) &&
      filled(setting, answers).every(
        ([name, value]) =>
          app.brick.environment.includes(name) &&
          !app.kilnFile?.environment.includes(name) &&
          variables.get(name) === value
      )
  )
}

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

/** The answers of its Brick an App can change now, with what each is. */
export async function readAppBrickSettings(
  app: AppRecord & Pick<AppFollowing, "brick" | "config" | "kilnFile">
): Promise<Array<{ input: BrickInput; value: number }>> {
  const { brick } = app
  if (!brick) return []
  const newest = await newestBrickRevision(brick.source)
  // Most Bricks have none, and their answers needn't be read to say so.
  if (
    !newest ||
    appBrickSettings(newest.definition, brick.member).length === 0
  ) {
    return []
  }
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
    if (!kept) return []
    answers = kept.answers
  }
  return settingsOf(newest.definition, { ...app, brick }, answers).flatMap(
    ({ input }) => {
      const value = answers[input.key]
      return typeof value === "number" ? [{ input, value }] : []
    }
  )
}

/**
 * Changes answers of the Brick an App follows, by input, and the variables
 * they fill, as one step. Its containers get them on its next deployment.
 * Whoever calls it holds the App's configuration.
 */
export async function saveAppBrickSettings(
  app: AppRecord & Pick<AppFollowing, "brick">,
  values: Readonly<Record<string, number>>,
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
  // Against the answers and the configuration as they are saved now.
  const changed = Effect.fnUntraced(function* (
    current: FollowingApp,
    answers: Answers
  ) {
    const settings = settingsOf(newest.definition, current, answers)
    const next = { ...answers, ...values }
    for (const [key, value] of Object.entries(values)) {
      const input = settings.find((one) => one.input.key === key)?.input
      if (!input) {
        return yield* refused(
          `${key} isn't a setting of ${newest.name} this App can change. Update its Brick if a newer revision is offered.`
        )
      }
      const problem = brickInputProblem(input, value)
      if (problem !== null) return yield* refused(`${input.label} ${problem}`)
    }
    const before = appEnvironmentVariables(current.config.environment)
    const set = new Map(
      settings
        .flatMap((setting) => filled(setting, next))
        .filter(([name, value]) => before.get(name) !== value)
    )
    variables = set.size
    return {
      answers: next,
      config: {
        ...current.config,
        environment: appEnvironmentWith(
          current.config.environment,
          set.keys(),
          set
        ),
      },
    }
  })
  const { config } = await runAppEffect(
    "apps.brick.configure",
    changeAppEffect(
      app.relayId,
      app.appId,
      Effect.fnUntraced(function* ({ brick, config, kilnFile }) {
        if (brick === null) return yield* refused("This App follows no Brick")
        const current = { brick, config, kilnFile }
        if (member === undefined) {
          const made = yield* changed(current, brick.answers)
          return {
            brick: { ...brick, answers: made.answers },
            config: made.config,
          }
        }
        // Joins this transaction: the group's answer and the App's
        // variables are saved together or not at all.
        const made =
          groupId === null
            ? null
            : yield* changeInstanceGroupBrickEffect(groupId, (kept) =>
                changed(current, kept.answers).pipe(
                  Effect.map((next) => ({
                    keep: { ...kept, answers: next.answers },
                    made: next,
                  }))
                )
              )
        if (made === null) {
          return yield* refused(
            "This App is no longer in the group its Brick made"
          )
        }
        return { brick, config: made.config }
      }),
      subject
    )
  )
  return { config, variables }
}
