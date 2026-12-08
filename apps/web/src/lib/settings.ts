import { Config, Option, Redacted, Result, Schema } from "effect"

import {
  isKilnInstallationId,
  resolveKilnGitRepository,
} from "@workspace/contracts"
import {
  environmentSettings,
  flag,
  integer,
  matching,
  port,
  readSetting,
  secret,
  text,
} from "@workspace/contracts/settings"

import { parseSecretKeyring } from "../../keyring.mjs"
import {
  appliedSavedSettings,
  loadSavedSettings,
  markSettingsStarted,
  setSavedSettingsAside,
} from "./saved-settings"

/**
 * Every setting Hearth reads from its environment, described with Effect's
 * `Config`. The modules that use one read it with {@link readHearthSetting}
 * when they need it, so tests that change a variable see the change, and
 * startup checks them all at once with {@link checkHearthSettings}.
 *
 * Secrets are `Redacted` until the code that uses one reads it, so they
 * never reach a log, a trace or an error message.
 *
 * Values saved from Kiln's Settings page replace their variables in the
 * process environment before this module runs (see `saved-settings.ts`).
 */

const optional = <A>(config: Config.Config<A>) => Config.option(config)

const webOrigin = (value: string) => URL.canParse(value)

const gitRepository = (name: string) =>
  matching(
    name,
    (value) =>
      Result.isSuccess(Result.try(() => resolveKilnGitRepository(value))),
    `${name} must be a GitHub repository URL or owner/repository`
  )

const relayControlUrl = (value: string) => {
  if (!URL.canParse(value)) return false
  const url = new URL(value)
  return (
    (url.protocol === "ws:" || url.protocol === "wss:") &&
    (url.pathname === "/" || url.pathname === "/v1/socket") &&
    !url.search &&
    !url.hash &&
    !url.username &&
    !url.password
  )
}

const relayPublicUrl = (value: string) => {
  if (!URL.canParse(value)) return false
  const url = new URL(value)
  return (
    url.protocol === "https:" &&
    url.pathname === "/" &&
    !url.search &&
    !url.hash &&
    !url.username &&
    !url.password
  )
}

export const hearthSettings = {
  environment: matching(
    "KILN_ENVIRONMENT",
    (value) => /^(?:dev|prod)$/iu.test(value),
    "KILN_ENVIRONMENT must be dev or prod"
  ).pipe(
    Config.map((value) => value.toLowerCase() as "dev" | "prod"),
    Config.withDefault("prod" as const)
  ),
  // KILN_DEFAULT_GIT_REPO is the one the image was built from.
  gitRepository: Config.all([
    optional(gitRepository("KILN_GIT_REPO")),
    optional(gitRepository("KILN_DEFAULT_GIT_REPO")),
  ]).pipe(
    Config.map(([configured, built]) =>
      resolveKilnGitRepository(
        Option.getOrUndefined(Option.orElse(configured, () => built))
      )
    )
  ),
  // Ignored unless it's an http or https address; see `webUrl`.
  marketingUrl: optional(text("KILN_MARKETING_URL")),
  publicUrl: optional(
    matching(
      "KILN_URL",
      webOrigin,
      "KILN_URL must be an absolute http or https URL"
    )
  ),
  betterAuthUrl: optional(
    matching(
      "BETTER_AUTH_URL",
      webOrigin,
      "BETTER_AUTH_URL must be an absolute http or https URL"
    )
  ),
  betterAuthSecrets: optional(secret("BETTER_AUTH_SECRETS")).pipe(
    Config.map((configured) =>
      parseSecretKeyring(
        Option.getOrUndefined(Option.map(configured, Redacted.value))
      )
    )
  ),
  // The keyring as written, which a Relay beside Hearth also holds.
  betterAuthSecretsText: optional(secret("BETTER_AUTH_SECRETS")),
  trustedOrigins: optional(text("BETTER_AUTH_TRUSTED_ORIGINS")),
  brickCatalogUrl: optional(text("KILN_BRICKS_CATALOG_URL")),
  installationId: optional(
    matching(
      "KILN_INSTALLATION_ID",
      isKilnInstallationId,
      "KILN_INSTALLATION_ID must use 1-120 letters, numbers, dots, underscores, or hyphens"
    )
  ),
  signupsEnabled: flag("KILN_ENABLE_SIGNUPS").pipe(Config.withDefault(false)),
  // Named for the database terminal it began with; it covers every terminal.
  terminalIdleTimeoutMinutes: integer(
    "KILN_DATABASE_TERMINAL_IDLE_TIMEOUT_MINUTES",
    { minimum: 1, maximum: 1_440 }
  ).pipe(Config.withDefault(15)),
  cliDefaultAccessDays: integer("KILN_CLI_DEFAULT_ACCESS_DAYS", {
    minimum: 1,
    maximum: 365,
  }).pipe(Config.withDefault(30)),
  resendApiKey: optional(secret("RESEND_API_KEY", { trim: true })),
  resendFromEmail: optional(text("RESEND_FROM_EMAIL")),
  superUserEmail: optional(text("KILN_SUPER_USER_EMAIL")),
  superUserPassword: optional(secret("KILN_SUPER_USER_PASSWORD")),
  setupToken: optional(secret("KILN_SETUP_TOKEN", { trim: true })),
  database: Config.all({
    host: text("DB_HOST"),
    database: text("DB_NAME"),
    user: text("DB_USERNAME"),
    password: secret("DB_PASSWORD"),
    port: port("DB_PORT").pipe(Config.withDefault(3306)),
  }),
  databaseTablePrefix: matching(
    "DB_TABLE_PREFIX",
    (value) => /^[a-z][a-z0-9_]{0,30}_$/u.test(value),
    "DB_TABLE_PREFIX must be 2–32 lowercase letters, numbers, or underscores, start with a letter, and end with an underscore"
  ).pipe(Config.withDefault("kiln_")),
  cache: optional(
    Config.all({
      host: text("CACHE_HOST"),
      database: integer("CACHE_DATABASE", {
        minimum: 0,
        maximum: 15,
        message: "CACHE_DATABASE must be between 0 and 15",
      }).pipe(Config.withDefault(0)),
      password: optional(secret("CACHE_PASSWORD")),
      port: port("CACHE_PORT").pipe(Config.withDefault(6379)),
      tls: flag("CACHE_TLS").pipe(Config.withDefault(false)),
      username: optional(text("CACHE_USERNAME")),
    })
  ),
  relayDialUrl: optional(
    matching(
      "KILN_RELAY_DIAL_URL",
      webOrigin,
      "KILN_RELAY_DIAL_URL must be an absolute URL"
    )
  ),
  relayControlUrl: optional(
    matching(
      "KILN_RELAY_CONTROL_URL",
      relayControlUrl,
      "KILN_RELAY_CONTROL_URL must be a WS/WSS origin or /v1/socket URL without credentials, query, or fragment"
    )
  ),
  // The environment-managed Relay's direct TLS listener.
  relayHost: optional(text("KILN_RELAY_HOST")),
  relayPort: port("KILN_RELAY_PORT").pipe(Config.withDefault(4100)),
  relayPublicUrl: optional(
    matching(
      "KILN_RELAY_PUBLIC_URL",
      relayPublicUrl,
      "KILN_RELAY_PUBLIC_URL must be an HTTPS origin without credentials, a path, query, or fragment"
    )
  ),
  relayBootstrapToken: optional(
    Config.schema(
      Schema.Redacted(Schema.Trim).check(
        Schema.makeFilter(
          (token) =>
            Buffer.byteLength(Redacted.value(token)) >= 32 ||
            "KILN_RELAY_BOOTSTRAP_TOKEN must contain at least 32 bytes"
        )
      ),
      "KILN_RELAY_BOOTSTRAP_TOKEN"
    )
  ),
  // Transfers through Hearth at once, for all Relays together. A value that
  // isn't a positive whole number leaves the default.
  relayPassthroughMax: integer("KILN_RELAY_PASSTHROUGH_MAX", {
    minimum: 1,
    maximum: Number.MAX_SAFE_INTEGER,
  }).pipe(Config.orElse(() => Config.succeed(64))),
  // Bytes a second for all of them together, or no limit. A value that isn't
  // a positive number leaves none.
  relayPassthroughBytesPerSecond: matching(
    "KILN_RELAY_PASSTHROUGH_BYTES_PER_SECOND",
    (value) => Number.isFinite(Number(value)) && Number(value) > 0,
    "KILN_RELAY_PASSTHROUGH_BYTES_PER_SECOND must be a positive number"
  ).pipe(
    Config.map((value): number | null => Number(value)),
    Config.orElse(() => Config.succeed(null))
  ),
  grypePath: text("KILN_GRYPE_PATH").pipe(Config.withDefault("grype")),
  vulnerabilityDatabaseDirectory: optional(text("KILN_VULNERABILITY_DB_DIR")),
  mclogsApiUrl: text("MCLOGS_API_URL").pipe(
    Config.withDefault("https://api.mclo.gs/1/log")
  ),
}

const provider = environmentSettings(process.env)

/** Reads one of {@link hearthSettings} now. */
export function readHearthSetting<A>(config: Config.Config<A>): A {
  return readSetting(config, provider)
}

/**
 * Checks every setting as `environment` would give it, throwing an error
 * that names the first one Hearth can't use.
 */
export function checkHearthSettingsIn(
  environment: Readonly<Record<string, string | undefined>>
): void {
  readSetting(Config.all(hearthSettings), environmentSettings(environment))
}

/**
 * Sets saved settings aside when Hearth can't use them with its container's
 * variables, as after a variable changed under them, so Hearth still starts
 * and they can be fixed from its Settings page.
 */
function setAsideUnusableSavedSettings(): void {
  if (appliedSavedSettings().size === 0) return
  const checked = Result.try(() =>
    readHearthSetting(Config.all(hearthSettings))
  )
  if (Result.isSuccess(checked)) return
  const cause = checked.failure
  const message = cause instanceof Error ? cause.message : String(cause)
  setSavedSettingsAside(
    `Hearth started from its environment, since its saved settings don't load: ${message}`
  )
  console.error(
    "Hearth set its saved settings aside, since they don't load:",
    message
  )
}

// Before any module that reads a setting runs.
setAsideUnusableSavedSettings()

/**
 * Loads saved settings again, once migrations have created their table,
 * and records what Hearth starts with.
 */
export async function loadSavedHearthSettings(): Promise<void> {
  await loadSavedSettings()
  setAsideUnusableSavedSettings()
  markSettingsStarted()
}

/**
 * Reads every setting, so Hearth stops at startup, naming the variable, when
 * one is set to something it can't use, rather than when a request first
 * needs it.
 */
export function checkHearthSettings(): void {
  readHearthSetting(Config.all(hearthSettings))
}
