import {
  APP_MOUNT_FILE_MAX_LENGTH,
  appConfigSchema,
  appEnvironmentHolds,
  appEnvironmentVariables,
  appVariableReference,
  sourceReference,
  appEnvironmentWith,
  type AppConfig,
} from "@workspace/contracts"
import { InvalidRequestError } from "@/effect/errors"

// Resolve once, in memory immediately before send. Neither replacement
// values nor unrelated template syntaxes are scanned for references.
export function renderAppValues(
  config: AppConfig,
  values: ReadonlyMap<string, string>,
  references: ReadonlyMap<string, string | null> = new Map()
) {
  for (const [name, value] of values)
    if (!appEnvironmentHolds(value))
      throw new InvalidRequestError({
        message: `${name} can't fit on one environment line.`,
      })
  const lookup = (text: string) => {
    const input = appVariableReference(text)
    const ref = sourceReference(text)
    const key = ref ? ref.key + "." + ref.field : input
    const value = input
      ? values.get(input)
      : key
        ? references.get(key)
        : undefined
    if (value === null)
      throw new InvalidRequestError({
        message: `Copies of ${key} have different values. Use {{ var.NAME }} with the environment name you want.`,
      })
    if (value === undefined)
      throw new InvalidRequestError({
        message:
          "Choose a source for " +
          (key ?? "the invalid reference") +
          " in Environment before deploying.",
      })
    return value
  }
  const resolved = new Map(values)
  for (const [name, text] of appEnvironmentVariables(config.environment)) {
    if (values.has(name) || !/^\{\{\s*[\w-]+\./u.test(text)) continue
    const value = lookup(text)
    if (!appEnvironmentHolds(value))
      throw new InvalidRequestError({
        message: name + " can't fit on one environment line.",
      })
    resolved.set(name, value)
  }
  const environment = appEnvironmentWith(config.environment, [], resolved)
  if (!appConfigSchema.shape.environment.safeParse(environment).success)
    throw new InvalidRequestError({
      message: "The environment is too large.",
    })
  const variables = appEnvironmentVariables(environment)
  const mounts = config.mounts.map((mount) => {
    const source = mount.source
    if (source.type !== "file" || !source.template) return mount
    let length = 0
    const content = source.content.replace(
      /\{\{\s*([a-z][a-z0-9-]*)\.([A-Za-z_][A-Za-z0-9_-]*)\s*\}\}/gu,
      (text: string, key: string, name: string) => {
        const value = key === "env" ? variables.get(name) : lookup(text)
        if (value === undefined)
          throw new InvalidRequestError({
            message: `Set ${name} before deploying ${mount.target}.`,
          })
        length += value.length
        if (length > APP_MOUNT_FILE_MAX_LENGTH)
          throw new InvalidRequestError({
            message: `The rendered file at ${mount.target} is too large.`,
          })
        return value
      }
    )
    if (content.length > APP_MOUNT_FILE_MAX_LENGTH)
      throw new InvalidRequestError({
        message: `The rendered file at ${mount.target} is too large.`,
      })
    return { ...mount, source: { type: "file" as const, content } }
  })
  return { ...config, environment, mounts }
}
