import {
  APP_IMAGE_MAX_LENGTH,
  appBrickSettings,
  appEnvironmentVariables,
  appEnvironmentWith,
  brickAnswers,
  brickAnswersProblem,
  brickInputSensitive,
  brickInputs,
  fillBrickTemplate,
  redactedBrickInputs,
  type AppBrickSetting,
  type AppBrickSettingFixed,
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

// An App that follows a Brick keeps what the Brick set, but most of the
// questions it was installed with can be answered again (`appBrickSettings`).
// An answer is kept where the App's others are, its group's for one of a
// group, so a later revision of the Brick is made from it, and the variables
// and image it fills are written with it. Nothing else is made again: the
// App stays at the revision it has.

type Answers = Readonly<Record<string, BrickInputValue>>

type FollowingApp = Pick<AppFollowing, "config" | "kilnFile"> & {
  brick: NonNullable<AppFollowing["brick"]>
}

type Newest = NonNullable<Awaited<ReturnType<typeof newestBrickRevision>>>

/** Why an answer can't be changed now, or null when it can. */
export type AppBrickSettingLock =
  | AppBrickSettingFixed
  /** What it fills is another thing in the Brick's newest revision. */
  | "revision"
  /** The App's Kiln file sets what it fills. */
  | "kiln-file"

/** A question of its Brick as its App's owner sees it. */
export interface AppBrickSettingView {
  input: BrickInput
  lock: AppBrickSettingLock | null
  /** Left out when there is none, and for a sensitive input always. */
  value?: BrickInputValue
}

/** New answers, by input. Null takes an answer away. */
export type AppBrickSettingValues = Readonly<
  Record<string, BrickInputValue | null>
>

const refused = (message: string) => new InvalidRequestError({ message })

// What to say before one of these is changed. Kiln's own recipes can't say
// it themselves (`warning`) until every Kiln reading them knows the field.
const deletes = "Lowering it permanently deletes the data past the new limit."
const catalogWarnings: Readonly<Record<string, string>> = {
  log_days: deletes,
  metric_days: deletes,
  metric_size: deletes,
  trace_hours: deletes,
}

// A template with these answers in it, as an install fills it, or null when
// it needs one there isn't.
function filled(recipe: BrickRecipe, template: string, answers: Answers) {
  const value = fillBrickTemplate(template, (name) =>
    name === "brick.id"
      ? recipe.metadata.id
      : name === "brick.name"
        ? recipe.metadata.name
        : Object.hasOwn(answers, name)
          ? String(answers[name])
          : undefined
  )
  return value.includes("{{") ? null : value
}

// An App's questions, and why each can't be answered again now. The recipe
// is the Brick's newest and the App may be at an older one, so an answer
// changes only where the recipe makes the very variables and image the App
// has now from the answers it has now.
function settingsOf(
  { definition, revision }: Newest,
  app: FollowingApp,
  answers: Answers
): Array<{ lock: AppBrickSettingLock | null; setting: AppBrickSetting }> {
  const variables = appEnvironmentVariables(app.config.environment)
  return appBrickSettings(definition, app.brick.member).map((setting) => {
    if (setting.fixed !== null) return { lock: setting.fixed, setting }
    const names = Object.keys(setting.environment)
    if (names.some((name) => app.kilnFile?.environment.includes(name))) {
      return { lock: "kiln-file", setting }
    }
    const same =
      Object.entries(setting.environment).every(
        ([name, template]) =>
          app.brick.environment.includes(name) &&
          variables.has(name) &&
          variables.get(name) === filled(definition, template, answers)
      ) &&
      (setting.image === undefined ||
        filled(definition, setting.image, answers)?.trim() === app.config.image)
    if (same) return { lock: null, setting }
    // At the newest already, there is nothing to update to.
    return {
      lock: app.brick.revision < revision ? "revision" : "init",
      setting,
    }
  })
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

/**
 * The questions of its Brick an App was installed with, their answers, and
 * whether each can be changed now. None when nothing could ever be.
 */
export async function readAppBrickSettings(
  app: AppRecord & Pick<AppFollowing, "brick" | "config" | "kilnFile">
): Promise<Array<AppBrickSettingView>> {
  const { brick } = app
  if (!brick) return []
  const newest = await newestBrickRevision(brick.source)
  // Its answers needn't be read to say it has nothing to change.
  if (
    !newest ||
    appBrickSettings(newest.definition, brick.member).every(
      ({ fixed }) => fixed !== null
    )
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
  return settingsOf(newest, { ...app, brick }, answers).flatMap(
    ({ lock, setting }) => {
      const [input] = redactedBrickInputs([setting.input])
      if (!input) return []
      const warning = input.warning ?? catalogWarnings[input.key]
      const value = answers[input.key]
      return [
        {
          input: { ...input, ...(warning === undefined ? {} : { warning }) },
          lock,
          // A sensitive answer stays on the server: it is replaced unseen.
          ...(value === undefined || brickInputSensitive(input)
            ? {}
            : { value }),
        },
      ]
    }
  )
}

/**
 * Changes answers of the Brick an App follows, by input, and the variables
 * and image they fill, as one step. Its containers get them on its next
 * deployment. Whoever calls it holds the App's configuration.
 */
export async function saveAppBrickSettings(
  app: AppRecord & Pick<AppFollowing, "brick">,
  values: AppBrickSettingValues,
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
  const { definition } = newest
  let variables = 0
  let image = false
  // Against the answers and the configuration as they are saved now.
  const changed = Effect.fnUntraced(function* (
    current: FollowingApp,
    answers: Answers
  ) {
    const settings = settingsOf(newest, current, answers).flatMap(
      ({ lock, setting }) =>
        lock === null && Object.hasOwn(values, setting.input.key)
          ? [setting]
          : []
    )
    const next: Record<string, BrickInputValue> = { ...answers }
    const cleared = new Set<string>()
    for (const [key, value] of Object.entries(values)) {
      const input = settings.find((one) => one.input.key === key)?.input
      if (!input) {
        return yield* refused(
          `${key} isn't an answer this App can change. Update its Brick if a newer revision is offered.`
        )
      }
      if (value === null || value === "") {
        delete next[key]
        cleared.add(key)
        continue
      }
      // It would be read as a template, or another instance's value.
      if (String(value).includes("{{")) {
        return yield* refused(`${input.label} can't hold {{`)
      }
      next[key] = value
    }
    // Each is read as an install reads it, a number the CLI sent as text
    // included. One taken away is worked out as an install does too: what
    // follows from the others, or its default.
    const worked = brickAnswers(brickInputs(definition), next, cleared)
    for (const key of Object.keys(values)) {
      const value = worked[key]
      if (value !== undefined) next[key] = value
    }
    const problem = brickAnswersProblem(
      settings.map(({ input }) => input),
      next
    )
    if (problem !== null) return yield* refused(problem.message)
    const before = appEnvironmentVariables(current.config.environment)
    const set = new Map<string, string>()
    let runs = current.config.image
    for (const { environment, image: template, input } of settings) {
      for (const [name, variable] of Object.entries(environment)) {
        const value = filled(definition, variable, next)
        if (value === null) {
          return yield* refused(`${input.label} is required`)
        }
        // An App's environment is kept a line to a variable.
        if (/[\r\n]/u.test(value)) {
          return yield* refused(`${input.label} can't hold a line break`)
        }
        if (before.get(name) !== value) set.set(name, value)
      }
      if (template === undefined) continue
      const value = filled(definition, template, next)?.trim()
      if (!value) return yield* refused(`${input.label} is required`)
      if (value.length > APP_IMAGE_MAX_LENGTH) {
        return yield* refused(`${input.label} makes the image's name too long`)
      }
      runs = value
    }
    variables = set.size
    image = runs !== current.config.image
    return {
      answers: next,
      config: {
        ...current.config,
        environment: appEnvironmentWith(
          current.config.environment,
          set.keys(),
          set
        ),
        image: runs,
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
  return { config, image, variables }
}
