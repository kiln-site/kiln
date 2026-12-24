import {
  brickInputSensitive,
  brickInputs,
  brickTemplateReferences,
  type BrickInput,
  type BrickRecipe,
} from "./brick-recipe.js"

/** An answer an installed App can change without leaving its Brick. */
export interface AppBrickSetting {
  input: BrickInput
  /** The variables it is part of, each as the template the Brick fills. */
  environment: Readonly<Record<string, string>>
}

/**
 * The answers an App made from this Brick, or as this member of a group
 * Brick, can change once it is installed: numbers, such as how long it keeps
 * data, that reach that App's variables and nothing else. An answer that
 * picks what is deployed, a port, a secret or another answer, or that
 * another member shares, stays as it was installed.
 */
export function appBrickSettings(
  recipe: BrickRecipe,
  member?: string
): Array<AppBrickSetting> {
  const made = member === undefined ? undefined : recipe.group?.members[member]
  const deploy =
    member === undefined
      ? recipe.deploy
      : made && "deploy" in made
        ? made.deploy
        : undefined
  if (!deploy?.env) return []
  const { env, ...runs } = deploy
  const inputs = brickInputs(recipe)
  // Everything else a template of the recipe can fill.
  const elsewhere = new Set(
    brickTemplateReferences(
      JSON.stringify(
        member === undefined
          ? runs
          : {
              ...recipe.group?.members,
              [member]: { ...made, deploy: runs },
            }
      )
    )
  )
  for (const input of inputs) {
    for (const rule of input.suggest ?? []) elsewhere.add(rule.when)
  }
  return inputs.flatMap((input) => {
    if (
      input.type !== "number" ||
      brickInputSensitive(input) ||
      elsewhere.has(input.key)
    ) {
      return []
    }
    const environment = Object.fromEntries(
      Object.entries(env).filter(([, template]) =>
        brickTemplateReferences(template).includes(input.key)
      )
    )
    return Object.keys(environment).length > 0 ? [{ environment, input }] : []
  })
}
