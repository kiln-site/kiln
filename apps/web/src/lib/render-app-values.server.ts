import {
  APP_MOUNT_FILE_MAX_LENGTH,
  appConfigSchema,
  appEnvironmentHolds,
  appEnvironmentVariables,
  appEnvironmentWith,
  type AppConfig,
} from "@workspace/contracts"
import { InvalidRequestError } from "@/effect/errors"

// Resolve once, in memory immediately before send. Neither replacement
// values nor unrelated template syntaxes are scanned for references.
export function renderAppValues(
  config: AppConfig,
  values: ReadonlyMap<string, string>
) {
  for (const [name, value] of values)
    if (!appEnvironmentHolds(value))
      throw new InvalidRequestError({
        message: `${name} can't fit on one environment line.`,
      })
  const environment = appEnvironmentWith(config.environment, [], values)
  if (!appConfigSchema.shape.environment.safeParse(environment).success)
    throw new InvalidRequestError({
      message: "The linked environment is too large.",
    })
  const variables = appEnvironmentVariables(environment)
  const mounts = config.mounts.map((mount) => {
    const source = mount.source
    if (source.type !== "file" || !source.template) return mount
    let length = 0
    const content = source.content.replace(
      /\{\{\s*env\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/gu,
      (_, name: string) => {
        const value = variables.get(name)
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
