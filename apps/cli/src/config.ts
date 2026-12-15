import { createHash } from "node:crypto"
import {
  chmod,
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"

import { couldBeCliAccessToken } from "@workspace/contracts"
import {
  environmentSettings,
  readSetting,
  secret,
  text,
} from "@workspace/contracts/settings"
import { Config, Context, Effect, Option, Redacted } from "effect"
import { z } from "zod"

import {
  credentialManagersForPlatform,
  runCredentialCommand,
  type CredentialManager,
} from "./credential-store.js"
import { commandError } from "./errors.js"

export { cliDefaultUrl as DEFAULT_KILN_URL } from "./distribution.js"
import { cliDefaultUrl as DEFAULT_KILN_URL } from "./distribution.js"

const tokenSchema = z.string().startsWith("kiln_cli_")

const externalCredentialSchema = z.object({
  account: z.string().min(1),
  kind: z.literal("external"),
  manager: z.string().min(1),
})

const fileCredentialSchema = z.object({
  kind: z.literal("file"),
  token: tokenSchema,
})

const legacyFileCredentialSchema = z.object({
  kind: z.literal("legacy-file"),
  token: tokenSchema,
})

// A profile's name as people write one: short, and plain enough to say back.
const profileNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/u

// Whom a profile signed in as, as Hearth said when it linked the CLI. Only
// shown: the credential decides who the CLI acts as.
const accountSchema = z.object({
  email: z.string().min(1).max(320),
  name: z.string().min(1).max(320),
})

const profileSchema = z.object({
  account: accountSchema.optional(),
  credential: z.union([
    externalCredentialSchema,
    fileCredentialSchema,
    legacyFileCredentialSchema,
  ]),
  url: z.url(),
})

const configSchema = z.object({
  activeProfile: z.string().min(1).default("default"),
  profiles: z.record(z.string(), profileSchema).default({}),
  version: z.literal(2),
})

const legacyProfileSchema = z.object({
  token: tokenSchema,
  url: z.url(),
})

const legacyConfigSchema = z.object({
  activeProfile: z.string().min(1).default("default"),
  profiles: z.record(z.string(), legacyProfileSchema).default({}),
  version: z.literal(1),
})

type KilnConfig = z.infer<typeof configSchema>
export type KilnAccount = z.infer<typeof accountSchema>
type KilnCredential = z.infer<typeof profileSchema>["credential"]
type LegacyKilnConfig = z.infer<typeof legacyConfigSchema>
type StoredKilnConfig = KilnConfig | LegacyKilnConfig
type CredentialFallbackPolicy = "allow-on-failure" | "unavailable-only"

export interface KilnSession {
  profile: string
  token: string
  url: string
}

// The OS credential store is the CLI's single secret-storage boundary.
export const CredentialManagers = Context.Reference<
  ReadonlyArray<CredentialManager>
>("kiln-cli/config/CredentialManagers", {
  defaultValue: () =>
    credentialManagersForPlatform(process.platform, runCredentialCommand),
})

export type SavedSession =
  | {
      credentialManager: string
      credentialManagerLabel: string
      protected: true
    }
  | {
      credentialManager: "file"
      credentialManagerLabel: string
      fallbackReason: "manager-failed" | "manager-unavailable"
      protected: false
    }

// What the CLI reads from its environment, which a flag overrides.
const settings = {
  url: Config.option(text("KILN_URL")),
  token: Config.option(secret("KILN_TOKEN", { trim: true })),
  configFile: Config.option(text("KILN_CONFIG")),
  configHome: Config.option(text("XDG_CONFIG_HOME")),
}

const environment = environmentSettings(process.env)

function setting<A>(config: Config.Config<Option.Option<A>>): A | undefined {
  return Option.getOrUndefined(readSetting(config, environment))
}

const emptyConfig: KilnConfig = {
  activeProfile: "default",
  profiles: {},
  version: 2,
}

const loadConfigEffect = Effect.fn("cli.config.load")(function* () {
  const path = configPath()
  const encoded = yield* Effect.tryPromise({
    try: () => readFile(path, "utf8"),
    catch: (cause) => cause,
  }).pipe(
    Effect.catch((cause) => {
      if (isFileNotFound(cause)) return Effect.succeed(null)
      return Effect.fail(
        commandError({
          cause,
          code: "config_read_failed",
          message: `Could not read Kiln config at ${path}.`,
        })
      )
    })
  )
  if (encoded === null) return emptyConfig
  // Neither the parser's words nor the schema's are shown: they quote what
  // the file holds, which can be a credential.
  const parsed = yield* Effect.try({
    try: () => JSON.parse(encoded) as unknown,
    catch: () =>
      commandError({
        code: "invalid_config",
        detail: "It isn't valid JSON.",
        exitCode: 2,
        message: `Kiln config at ${path} is invalid.`,
      }),
  })
  const current = configSchema.safeParse(parsed)
  if (current.success) return current.data
  const legacy = legacyConfigSchema.safeParse(parsed)
  if (!legacy.success) {
    return yield* commandError({
      code: "invalid_config",
      detail: "It isn't a Kiln config this version of the CLI reads.",
      exitCode: 2,
      message: `Kiln config at ${path} is invalid.`,
    })
  }
  return legacy.data
})

/** Whether a profile's name is one people can write, and say back. */
export function isProfileName(value: string): boolean {
  return profileNamePattern.test(value) && !couldBeCliAccessToken(value)
}

/**
 * Where signing a profile in goes: the Hearth given, or the one the profile
 * is saved for, or, for a new profile, the active profile's, so another
 * account on the same Hearth needs no URL.
 */
export const resolveLoginTargetEffect = Effect.fn(
  "cli.config.resolveLoginTarget"
)(function* (input: { profile?: string; url?: string }) {
  const config = yield* loadConfigEffect()
  const profile = input.profile || config.activeProfile || "default"
  const saved = config.profiles[profile]
  // A new profile's name must be one that can be said back and typed again.
  if (!saved && !isProfileName(profile)) {
    return yield* commandError({
      code: "invalid_arguments",
      exitCode: 2,
      message:
        "A profile's name is 1 to 32 letters, digits, dots, dashes or underscores, starting with a letter or digit.",
    })
  }
  const url =
    input.url ||
    setting(settings.url) ||
    saved?.url ||
    config.profiles[config.activeProfile]?.url ||
    DEFAULT_KILN_URL
  if (!url)
    return yield* commandError({
      code: "invalid_url",
      exitCode: 2,
      message: "Provide your panel URL: kiln login https://hearth.example.com",
    })
  return { existing: saved !== undefined, profile, url: normalizeKilnUrl(url) }
})

export interface SavedProfile {
  account: KilnAccount | null
  active: boolean
  name: string
  url: string
}

/** The saved profiles, by name, and which one commands use. */
export const listProfilesEffect = Effect.fn("cli.config.listProfiles")(
  function* () {
    const config = toCurrentConfig(yield* loadConfigEffect())
    const profiles = Object.entries(config.profiles)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, profile]): SavedProfile => ({
        account: profile.account ?? null,
        active: name === config.activeProfile,
        name,
        url: profile.url,
      }))
    return { activeProfile: config.activeProfile, profiles }
  }
)

/** Makes a saved profile the one commands use. */
export const useProfileEffect = Effect.fn("cli.config.useProfile")(function* (
  name: string
) {
  const storedConfig = yield* loadConfigEffect()
  const profile = storedConfig.profiles[name]
  if (!profile) return yield* missingProfile(name, storedConfig)
  if (storedConfig.activeProfile !== name) {
    yield* writeConfigEffect({ ...storedConfig, activeProfile: name })
  }
  return {
    account: "account" in profile ? (profile.account ?? null) : null,
    active: true,
    name,
    url: profile.url,
  } satisfies SavedProfile
})

// A profile named that isn't saved. What was typed is said back only when
// it reads as a profile's name: a token pasted there must not land in a
// terminal or a log.
function missingProfile(profile: string, config: StoredKilnConfig) {
  const saved = Object.keys(config.profiles).sort()
  const named = isProfileName(profile)
  const missing = named
    ? `No profile named "${profile}" is saved.`
    : "No profile by that name is saved."
  const signIn = `kiln profile add ${named ? profile : "<name>"}`
  return commandError({
    code: "authentication_required",
    exitCode: 3,
    message:
      saved.length > 0
        ? `${missing} Saved profiles: ${saved.join(", ")}. Choose one with \`kiln profile use <name>\`, or add it with \`${signIn}\`.`
        : `${missing} Add it with \`${signIn}\`, or provide KILN_TOKEN.`,
  })
}

export const resolveSessionEffect = Effect.fn("cli.config.resolveSession")(
  function* (input: {
    migrateStoredCredential?: boolean
    profile?: string
    /** Only the profile's own saved URL and credential: none from KILN_*. */
    savedOnly?: boolean
    token?: string
    url?: string
  }) {
    const config = yield* loadConfigEffect()
    const profile = input.profile || config.activeProfile || "default"
    const stored = config.profiles[profile]
    const url = normalizeKilnUrl(
      input.url ||
        (input.savedOnly ? undefined : setting(settings.url)) ||
        stored?.url ||
        DEFAULT_KILN_URL
    )
    const environmentToken = input.savedOnly
      ? undefined
      : setting(settings.token)
    const explicitToken =
      input.token ||
      (environmentToken ? Redacted.value(environmentToken) : undefined)
    if (explicitToken) {
      return { profile, token: explicitToken, url } satisfies KilnSession
    }
    // Signing in again is the answer only once nothing is saved: a profile
    // named wrongly, or one signed out of, isn't the one they're signed in as.
    if (!stored && (Object.keys(config.profiles).length > 0 || input.profile)) {
      return yield* missingProfile(profile, config)
    }
    // A saved credential is the Hearth's it was saved for: another address
    // given with --url or KILN_URL gets no token unless one is given too.
    if (stored && new URL(stored.url).origin !== new URL(url).origin) {
      return yield* commandError({
        code: "authentication_required",
        exitCode: 3,
        message: `Profile "${profile}" is signed in to ${new URL(stored.url).origin}, not ${new URL(url).origin}. Provide --token or KILN_TOKEN for it, or run \`kiln login ${new URL(url).origin}\`.`,
      })
    }
    let token: string | null = null
    if (config.version === 1) {
      const legacyStored = config.profiles[profile]
      if (legacyStored) {
        token = legacyStored.token
        if (input.migrateStoredCredential !== false) {
          yield* migrateCredentialForUseEffect(config, profile).pipe(
            Effect.catch(() => Effect.void)
          )
        }
      }
    } else {
      const currentStored = config.profiles[profile]
      if (currentStored?.credential.kind === "legacy-file") {
        token = currentStored.credential.token
        if (input.migrateStoredCredential !== false) {
          yield* migrateCredentialForUseEffect(config, profile).pipe(
            Effect.catch(() => Effect.void)
          )
        }
      } else if (currentStored) {
        token = yield* loadCredentialEffect(currentStored.credential)
      }
    }
    if (!token) {
      return yield* commandError({
        code: "authentication_required",
        exitCode: 3,
        message: "Run `kiln login` or provide KILN_TOKEN.",
        hint: "For offline help, run `kiln about` or `kiln skill show`.",
      })
    }
    return { profile, token, url } satisfies KilnSession
  }
)

export const saveSessionEffect = Effect.fn("cli.config.saveSession")(function* (
  session: KilnSession & { account?: KilnAccount }
) {
  const storedConfig = yield* loadConfigEffect()
  const config = toCurrentConfig(storedConfig)
  const existing = config.profiles[session.profile]?.credential
  // A credential is stored under its own Hearth's name, so one for another
  // Hearth never takes the place of the one the profile names: the config
  // names the new credential with its URL in one write, and only then is
  // the old one retired. Whenever this stops, the profile's URL and
  // credential belong together.
  const saved = yield* saveCredentialEffect(
    credentialAccount(configPath(), session.profile, session.url),
    session.token,
    "allow-on-failure"
  )
  // Version 1 has nowhere to keep the account.
  if (
    storedConfig.version === 1 &&
    saved.credential.kind === "file" &&
    !session.account
  ) {
    yield* writeConfigEffect({
      activeProfile: session.profile,
      profiles: {
        ...storedConfig.profiles,
        [session.profile]: { token: session.token, url: session.url },
      },
      version: 1,
    })
  } else {
    yield* writeConfigEffect({
      activeProfile: session.profile,
      profiles: {
        ...config.profiles,
        [session.profile]: {
          ...(session.account ? { account: session.account } : {}),
          credential: saved.credential,
          url: session.url,
        },
      },
      version: 2,
    })
  }
  if (
    existing &&
    existing.kind === "external" &&
    (saved.credential.kind === "file" ||
      existing.manager !== saved.credential.manager ||
      existing.account !== saved.credential.account)
  ) {
    yield* deleteExternalCredentialEffect(existing).pipe(Effect.ignore)
  }
  return saved.summary
})

export const removeSessionEffect = Effect.fn("cli.config.removeSession")(
  function* (profileName?: string) {
    const storedConfig = yield* loadConfigEffect()
    const profile = profileName || storedConfig.activeProfile || "default"
    const removed = storedConfig.profiles[profile]
    if (!removed) {
      return { credentialRemoved: true, profile, removed: false }
    }
    const profiles = Object.fromEntries(
      Object.entries(storedConfig.profiles).filter(([name]) => name !== profile)
    )
    // Signing out of the active profile leaves its name active, saved
    // nowhere now, so a later command says so rather than going to another
    // profile's Hearth.
    yield* writeConfigEffect({
      activeProfile: storedConfig.activeProfile,
      profiles,
      version: storedConfig.version,
    })
    const credentialRemoved =
      "credential" in removed && removed.credential.kind === "external"
        ? yield* deleteExternalCredentialEffect(removed.credential).pipe(
            Effect.catch(() => Effect.succeed(false))
          )
        : true
    return {
      credentialRemoved,
      profile,
      removed: true,
    }
  }
)

export function normalizeKilnUrl(input: string): string {
  const candidate = /^[a-z][a-z\d+.-]*:\/\//iu.test(input)
    ? input
    : `https://${input}`
  const parsed = z.url().safeParse(candidate)
  if (!parsed.success) {
    throw commandError({
      code: "invalid_url",
      exitCode: 2,
      message: "Kiln URL must be an absolute HTTP or HTTPS URL.",
    })
  }
  const url = new URL(parsed.data)
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw commandError({
      code: "invalid_url",
      exitCode: 2,
      message: "Kiln URL must use HTTP or HTTPS.",
    })
  }
  return url.toString().replace(/\/$/u, "")
}

function migrateCredentialForUseEffect(
  storedConfig: StoredKilnConfig,
  profile: string
) {
  return Effect.gen(function* () {
    const stored = toCurrentConfig(storedConfig).profiles[profile]
    if (!stored || stored.credential.kind !== "legacy-file") return
    const token = stored.credential.token
    const url = stored.url
    const saved = yield* saveCredentialEffect(
      credentialAccount(configPath(), profile, url),
      token,
      "unavailable-only"
    )
    // Another kiln may have signed the profile in, or changed another,
    // since this one read the config: the migration changes only the
    // profile it read, and only if it is still as it was.
    const config = toCurrentConfig(yield* loadConfigEffect())
    const current = config.profiles[profile]
    if (
      current?.credential.kind !== "legacy-file" ||
      current.credential.token !== token ||
      current.url !== url
    ) {
      return
    }
    yield* writeConfigEffect({
      ...config,
      profiles: {
        ...config.profiles,
        [profile]: { ...current, credential: saved.credential },
      },
    })
  })
}

function toCurrentConfig(config: StoredKilnConfig): KilnConfig {
  if (config.version === 2) return config
  const profiles: KilnConfig["profiles"] = {}
  for (const [profile, value] of Object.entries(config.profiles)) {
    profiles[profile] = {
      credential: { kind: "legacy-file", token: value.token },
      url: value.url,
    }
  }
  return {
    activeProfile: config.activeProfile,
    profiles,
    version: 2,
  }
}

const loadCredentialEffect = Effect.fnUntraced(function* (
  credential: KilnCredential
) {
  if (credential.kind !== "external") return credential.token
  const manager = (yield* CredentialManagers).find(
    (candidate) => candidate.id === credential.manager
  )
  if (!manager) {
    return yield* commandError({
      code: "credential_manager_unavailable",
      exitCode: 3,
      message: `The saved credential requires ${credential.manager}, which is unavailable on this system.`,
    })
  }
  return yield* Effect.tryPromise({
    try: (signal) => manager.getPassword(credential.account, signal),
    catch: (cause) =>
      commandError({
        cause,
        code: "credential_read_failed",
        exitCode: 3,
        message: `Could not read the Kiln credential from ${manager.label}.`,
      }),
  }).pipe(
    Effect.flatMap((token) =>
      token
        ? Effect.succeed(token)
        : Effect.fail(
            commandError({
              code: "authentication_required",
              exitCode: 3,
              message: `The Kiln credential is missing from ${manager.label}. Run \`kiln login\` again.`,
            })
          )
    )
  )
})

function saveCredentialEffect(
  account: string,
  token: string,
  fallbackPolicy: CredentialFallbackPolicy
) {
  return Effect.gen(function* () {
    const managers = yield* CredentialManagers
    let lastFailure: unknown
    for (const manager of managers) {
      const stored = yield* Effect.tryPromise((signal) =>
        manager.setPassword(account, token, signal)
      ).pipe(
        Effect.as(true),
        Effect.catch((cause) => {
          lastFailure = cause
          return Effect.succeed(false)
        })
      )
      if (stored) {
        return {
          credential: {
            account,
            kind: "external",
            manager: manager.id,
          } satisfies KilnCredential,
          summary: {
            credentialManager: manager.id,
            credentialManagerLabel: manager.label,
            protected: true,
          } satisfies SavedSession,
        }
      }
    }
    if (managers.length > 0 && fallbackPolicy === "unavailable-only") {
      const labels = managers.map((manager) => manager.label).join(" or ")
      return yield* commandError({
        cause: lastFailure,
        code: "credential_store_failed",
        message: `Could not migrate the saved Kiln credential to ${labels}. The existing config was not changed; unlock the credential manager and retry.`,
        retryable: true,
      })
    }
    return {
      credential: { kind: "file", token } satisfies KilnCredential,
      summary: {
        credentialManager: "file",
        credentialManagerLabel:
          managers.length > 0
            ? managers.map((manager) => manager.label).join(" or ")
            : "the Kiln config file",
        fallbackReason:
          managers.length > 0 ? "manager-failed" : "manager-unavailable",
        protected: false,
      } satisfies SavedSession,
    }
  })
}

const deleteExternalCredentialEffect = Effect.fnUntraced(function* (
  credential: z.infer<typeof externalCredentialSchema>
) {
  const manager = (yield* CredentialManagers).find(
    (candidate) => candidate.id === credential.manager
  )
  if (!manager) return false
  return yield* Effect.tryPromise((signal) =>
    manager.deletePassword(credential.account, signal)
  )
})

// Where a profile's credential for one Hearth is stored: by the config file,
// the profile and the Hearth's origin. A profile saved before carries the
// account it was stored under (without the origin), which still reads.
function credentialAccount(path: string, profile: string, url: string): string {
  const digest = createHash("sha256")
    .update(resolve(path))
    .update("\0")
    .update(profile)
    .update("\0")
    .update(new URL(url).origin)
    .digest("hex")
  return `profile-${digest}`
}

function configPath(): string {
  const configured = setting(settings.configFile)
  if (configured) return configured
  const base = setting(settings.configHome) || join(homedir(), ".config")
  return join(base, "kiln", "config.json")
}

function writeConfigEffect(config: StoredKilnConfig) {
  const path = configPath()
  const temporary = `${path}.tmp-${process.pid}`
  return Effect.tryPromise({
    try: async () => {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, {
        mode: 0o600,
      })
      await chmod(temporary, 0o600)
      await rename(temporary, path)
    },
    catch: (cause) =>
      commandError({
        cause,
        code: "config_write_failed",
        message: `Could not write Kiln config at ${path}.`,
      }),
  }).pipe(
    Effect.ensuring(
      Effect.tryPromise({
        try: () => unlink(temporary),
        catch: () => undefined,
      }).pipe(Effect.ignore)
    )
  )
}

function isFileNotFound(cause: unknown): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    cause.code === "ENOENT"
  )
}
