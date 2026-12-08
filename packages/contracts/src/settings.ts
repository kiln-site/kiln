import { Config, ConfigProvider, Effect, Schema } from "effect"
import type { Redacted } from "effect"

/**
 * Hearth, the Relay and the CLI read their settings, mostly environment
 * variables, with Effect's `Config`. These are the pieces they share, so
 * every setting is read the same way: a blank value counts as unset, and a
 * value that doesn't parse fails with a message naming its variable.
 */

/**
 * Reads settings from `environment` as it is at each read, so a value
 * changed later, as tests do, is seen. A blank value counts as unset, so a
 * default applies to it. Values are otherwise passed on as written; read
 * text settings with {@link text} to trim them.
 */
export function environmentSettings(
  environment: Readonly<Record<string, string | undefined>>
): ConfigProvider.ConfigProvider {
  return settingsFrom((name) => environment[name])
}

/**
 * Reads settings by name from wherever `read` finds them, as it is at each
 * read. A blank value counts as unset, as in {@link environmentSettings}.
 */
export function settingsFrom(
  read: (name: string) => string | null | undefined
): ConfigProvider.ConfigProvider {
  return ConfigProvider.make((path) =>
    Effect.sync(() => {
      const value = read(path.join("_"))
      return value?.trim() ? ConfigProvider.makeValue(value) : undefined
    })
  )
}

/**
 * Reads a setting now. One that is missing or doesn't parse throws an error
 * naming its variable, such as `KILN_URL must be an absolute http or https
 * URL at ["KILN_URL"]`.
 */
export function readSetting<A>(
  config: Config.Config<A>,
  provider: ConfigProvider.ConfigProvider
): A {
  return Effect.runSync(
    config.parse(provider).pipe(
      Effect.mapError(
        (error) =>
          new Error(error.cause.message.replace(/\n\s*/gu, " "), {
            cause: error,
          })
      )
    )
  )
}

/** A text setting, trimmed. */
export function text(name: string): Config.Config<string> {
  return Config.schema(Schema.Trim, name)
}

const TRUE = /^(?:1|true|yes|on)$/iu
const FALSE = /^(?:0|false|no|off)$/iu

/** A yes-or-no setting: `1`, `true`, `yes` or `on`, or their opposites. */
export function flag(name: string): Config.Config<boolean> {
  return matching(
    name,
    (value) => TRUE.test(value) || FALSE.test(value),
    `${name} must be true or false`
  ).pipe(Config.map((value) => TRUE.test(value)))
}

/** A TCP port, from 1 to 65535. */
export function port(name: string): Config.Config<number> {
  return integer(name, {
    minimum: 1,
    maximum: 65_535,
    message: `${name} must be a valid TCP port`,
  })
}

/** A whole number within a range, written in plain digits. */
export function integer(
  name: string,
  range: {
    readonly minimum: number
    readonly maximum: number
    readonly message?: string
  }
): Config.Config<number> {
  return matching(
    name,
    (value) => {
      const parsed = Number(value)
      return (
        Number.isInteger(parsed) &&
        parsed >= range.minimum &&
        parsed <= range.maximum
      )
    },
    range.message ??
      `${name} must be an integer from ${range.minimum} to ${range.maximum}`
  ).pipe(Config.map(Number))
}

/**
 * A trimmed text setting that `valid` accepts, else fails with `message`. A
 * message made from the value must not be used for a secret.
 */
export function matching(
  name: string,
  valid: (value: string) => boolean,
  message: string | ((value: string) => string)
): Config.Config<string> {
  return Config.schema(
    Schema.Trim.check(
      Schema.makeFilter(
        (value) =>
          valid(value) ||
          (typeof message === "string" ? message : message(value))
      )
    ),
    name
  )
}

/** A trimmed text setting that is one of `values`, else fails with `message`. */
export function oneOf<const Values extends ReadonlyArray<string>>(
  name: string,
  values: Values,
  message: string
): Config.Config<Values[number]> {
  return Config.schema(
    Schema.Trim.pipe(
      Schema.decodeTo(Schema.Literals(values).annotate({ message }))
    ),
    name
  )
}

/**
 * A secret, which logs and prints as `<redacted>` until `Redacted.value`
 * reads it. Trimmed only with `trim`, so a password keeps its spaces.
 */
export function secret(
  name: string,
  options?: { readonly trim?: boolean }
): Config.Config<Redacted.Redacted<string>> {
  return Config.schema(
    Schema.Redacted(options?.trim ? Schema.Trim : Schema.String),
    name
  )
}
