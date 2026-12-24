import {
  brickInputSensitive,
  brickInputs,
  brickTemplateInput,
  brickTemplateReferences,
  type BrickInput,
  type BrickRecipe,
} from "./brick-recipe.js"

/**
 * Why an answer stays as it was installed: its recipe uses it only then, or
 * changing it is something else's job.
 */
export type AppBrickSettingFixed =
  /** Used only the first time the App starts. */
  | "init"
  /** Its data is there, and would have to move. */
  | "storage"
  /** A port, which is its owner's in the App's own settings. */
  | "port"
  /** It made one of its group's databases, or another App uses it too. */
  | "group"

/** One of a Brick's questions, as an App installed from it has it. */
export interface AppBrickSetting {
  input: BrickInput
  /** Null when the App's owner can change its answer. */
  fixed: AppBrickSettingFixed | null
  /** The variables it is part of, each as the template the Brick fills. */
  environment: Readonly<Record<string, string>>
  /** The image it is part of, as the template the Brick fills. */
  image?: string
}

const referencesOf = (part: unknown) =>
  new Set(brickTemplateReferences(JSON.stringify(part ?? null)))

/**
 * The questions an App made from this Brick, or as this member of a group
 * Brick, was installed with, in the order of its form, and which of them
 * can be answered again. One that only the rest of its group uses isn't
 * among them.
 */
export function appBrickSettings(
  recipe: BrickRecipe,
  member?: string
): Array<AppBrickSetting> {
  const made = member === undefined ? recipe : recipe.group?.members[member]
  if (!made || "brick" in made || !("deploy" in made) || !made.deploy) return []
  const { deploy } = made
  const env = Object.entries(deploy.env ?? {})
  const image = "image" in deploy ? deploy.image : ""
  const inImage = referencesOf(image)
  const inPorts = new Set(
    (deploy.ports ?? []).flatMap(({ port }) =>
      typeof port === "string" ? (brickTemplateInput(port) ?? []) : []
    )
  )
  // How it reaches its group's other members, worked out as it is made.
  const inConnections = referencesOf("connect" in made ? made.connect : null)
  // What the group's other members take. A file one carries isn't a
  // template, so nothing in it counts.
  const elsewhere = new Set(
    Object.entries(recipe.group?.members ?? {}).flatMap(([key, other]) =>
      key === member
        ? []
        : [
            ...referencesOf(
              "brick" in other
                ? other.inputs
                : [
                    other.deploy?.env,
                    other.deploy?.ports,
                    other.deploy && "image" in other.deploy
                      ? other.deploy.image
                      : null,
                    other.connect,
                  ]
            ),
          ]
    )
  )
  return brickInputs(recipe).flatMap((input) => {
    const { key } = input
    const environment = Object.fromEntries(
      env.filter(([, template]) =>
        brickTemplateReferences(template).includes(key)
      )
    )
    const stored = deploy.destination === key
    if (
      Object.keys(environment).length === 0 &&
      !inImage.has(key) &&
      !inPorts.has(key) &&
      !inConnections.has(key) &&
      !stored
    ) {
      return []
    }
    const applies =
      input.applies ?? (brickInputSensitive(input) ? "init" : "redeploy")
    const fixed = stored
      ? "storage"
      : elsewhere.has(key) || inConnections.has(key)
        ? "group"
        : inPorts.has(key)
          ? "port"
          : applies === "init"
            ? "init"
            : null
    return [
      {
        environment,
        fixed,
        input,
        ...(inImage.has(key) ? { image } : {}),
      },
    ]
  })
}
