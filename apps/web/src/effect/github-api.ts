import { createSign } from "node:crypto"

import { Cause, Clock, Effect, Option, Schedule, Schema } from "effect"
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http"

import { ExternalServiceError } from "@/effect/errors"

// A GitHub App created and installed from Kiln, through GitHub's REST API.
// Kiln authenticates as the app with a JWT signed by its private key, and as
// one of its installations with a short-lived token exchanged for that JWT.

const githubApiUrl = "https://api.github.com"
const githubHeaders = {
  Accept: "application/vnd.github+json",
  "User-Agent": "kiln-hearth",
  "X-GitHub-Api-Version": "2022-11-28",
}

const GitHubAccountSchema = Schema.Struct({
  avatar_url: Schema.optionalKey(Schema.String),
  login: Schema.String,
  type: Schema.String,
})

const ManifestConversionSchema = Schema.Struct({
  client_id: Schema.String,
  client_secret: Schema.String,
  html_url: Schema.String,
  id: Schema.Number,
  name: Schema.String,
  owner: GitHubAccountSchema,
  pem: Schema.String,
  slug: Schema.String,
  webhook_secret: Schema.NullOr(Schema.String),
})

const InstallationSchema = Schema.Struct({
  account: GitHubAccountSchema,
  app_id: Schema.Number,
  id: Schema.Number,
  repository_selection: Schema.Literals(["all", "selected"]),
  suspended_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

const InstallationTokenSchema = Schema.Struct({
  expires_at: Schema.String,
  token: Schema.String,
})

const RepositorySchema = Schema.Struct({
  default_branch: Schema.String,
  full_name: Schema.String,
  html_url: Schema.String,
  id: Schema.Number,
  private: Schema.Boolean,
})

const RepositoryPageSchema = Schema.Struct({
  repositories: Schema.Array(RepositorySchema),
  total_count: Schema.Number,
})

const BranchSchema = Schema.Struct({
  commit: Schema.Struct({ sha: Schema.String }),
  name: Schema.String,
})

const BranchDetailSchema = Schema.Struct({
  commit: Schema.Struct({
    commit: Schema.Struct({ message: Schema.String }),
    sha: Schema.String,
  }),
  name: Schema.String,
})

const CommitSchema = Schema.Struct({
  author: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  commit: Schema.Struct({
    author: Schema.NullOr(Schema.Struct({ name: Schema.String })),
    message: Schema.String,
  }),
  sha: Schema.String,
})

const TreeSchema = Schema.Struct({
  sha: Schema.String,
  tree: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      sha: Schema.String,
      size: Schema.optionalKey(Schema.Number),
      type: Schema.String,
    })
  ),
  truncated: Schema.Boolean,
})

const BlobSchema = Schema.Struct({
  content: Schema.String,
  encoding: Schema.String,
  size: Schema.Number,
})

// A file from the contents API. GitHub leaves out the content of files over
// a megabyte, with an encoding of "none".
const FileContentSchema = Schema.Struct({
  content: Schema.String,
  encoding: Schema.String,
  size: Schema.Number,
  type: Schema.Literal("file"),
})

const UserSchema = Schema.Struct({
  avatar_url: Schema.optionalKey(Schema.String),
  id: Schema.Number,
  login: Schema.String,
  type: Schema.String,
})

// What an account may do in a repository: admin, maintain, write, triage,
// read, or a custom role's name.
const RepositoryPermissionSchema = Schema.Struct({
  role_name: Schema.String,
  user: Schema.NullOr(Schema.Struct({ id: Schema.Number })),
})

// A push, merge, or other change to a branch, and who made it.
const ActivitySchema = Schema.Struct({
  activity_type: Schema.String,
  actor: Schema.NullOr(
    Schema.Struct({ id: Schema.Number, login: Schema.String })
  ),
  after: Schema.String,
})

const WebhookConfigSchema = Schema.Struct({
  url: Schema.optionalKey(Schema.String),
})

const ErrorBodySchema = Schema.Struct({ message: Schema.String })
const decodeErrorBody = Schema.decodeUnknownOption(ErrorBodySchema)

export type GitHubManifestConversion = typeof ManifestConversionSchema.Type
export type GitHubInstallation = typeof InstallationSchema.Type
export type GitHubRepository = typeof RepositorySchema.Type
export type GitHubTree = typeof TreeSchema.Type
export type GitHubUser = typeof UserSchema.Type

export interface GitHubAppCredentials {
  appId: number
  privateKey: string
}

/** The manifest a person submits to GitHub to create Kiln's app. */
export function githubAppManifest(input: {
  hearthUrl: URL
  name: string
  /** GitHub only delivers webhooks to an address it can reach. */
  webhooks: boolean
}) {
  const url = (path: string) => new URL(path, input.hearthUrl).toString()
  return {
    callback_urls: [url("/api/github/setup")],
    default_events: input.webhooks ? ["push"] : [],
    // Contents write leaves room for saving edits back to the repository.
    default_permissions: { contents: "write", metadata: "read" },
    hook_attributes: {
      active: input.webhooks,
      url: url("/api/github/webhook"),
    },
    name: input.name,
    public: false,
    redirect_url: url("/api/github/manifest"),
    setup_on_update: true,
    setup_url: url("/api/github/setup"),
    url: input.hearthUrl.origin,
  }
}

export const convertGitHubManifestEffect = Effect.fn("github.app.convert")(
  function* (code: string) {
    return yield* githubRequest(
      "POST",
      `/app-manifests/${encodeURIComponent(code)}/conversions`,
      ManifestConversionSchema
    )
  }
)

export const getGitHubInstallationEffect = Effect.fn("github.app.installation")(
  function* (credentials: GitHubAppCredentials, installationId: number) {
    const jwt = yield* githubAppJwt(credentials)
    return yield* githubRequest(
      "GET",
      `/app/installations/${installationId}`,
      InstallationSchema,
      { token: jwt }
    )
  }
)

/**
 * Where the app is installed: the installation Kiln knows, if it's still
 * there, or another, or null. Kiln creates its apps private, which GitHub
 * installs only on the account that owns them.
 */
export const findGitHubInstallationEffect = Effect.fn(
  "github.app.installation.find"
)(function* (credentials: GitHubAppCredentials, knownId: number | null) {
  const jwt = yield* githubAppJwt(credentials)
  const installations = yield* githubRequest(
    "GET",
    "/app/installations?per_page=100",
    Schema.Array(InstallationSchema),
    { token: jwt }
  )
  return (
    installations.find(({ id }) => id === knownId) ?? installations[0] ?? null
  )
})

export const deleteGitHubInstallationEffect = Effect.fn("github.app.uninstall")(
  function* (credentials: GitHubAppCredentials, installationId: number) {
    const jwt = yield* githubAppJwt(credentials)
    yield* githubRequest(
      "DELETE",
      `/app/installations/${installationId}`,
      Schema.Unknown,
      { token: jwt }
    )
  }
)

/** Where GitHub sends the app's webhooks. */
export const getGitHubWebhookUrlEffect = Effect.fn("github.app.webhook.get")(
  function* (credentials: GitHubAppCredentials) {
    const jwt = yield* githubAppJwt(credentials)
    const config = yield* githubRequest(
      "GET",
      "/app/hook/config",
      WebhookConfigSchema,
      { token: jwt }
    )
    return config.url ?? null
  }
)

/**
 * Has GitHub send the app's webhooks to `url` from now on, signed with the
 * secret Kiln checks them with.
 */
export const setGitHubWebhookUrlEffect = Effect.fn("github.app.webhook.set")(
  function* (
    credentials: GitHubAppCredentials & { webhookSecret: string | null },
    url: string
  ) {
    const jwt = yield* githubAppJwt(credentials)
    yield* githubRequest("PATCH", "/app/hook/config", WebhookConfigSchema, {
      body: {
        ...(credentials.webhookSecret && { secret: credentials.webhookSecret }),
        url,
      },
      token: jwt,
    })
  }
)

// Installation tokens last an hour. Reuse one until five minutes before it
// expires, keyed by installation, so a sync doesn't mint one per request.
const installationTokens = new Map<
  number,
  { expiresAt: number; token: string }
>()

export const githubInstallationTokenEffect = Effect.fn(
  "github.app.installationToken"
)(function* (credentials: GitHubAppCredentials, installationId: number) {
  const now = yield* Clock.currentTimeMillis
  const cached = installationTokens.get(installationId)
  if (cached && cached.expiresAt - 5 * 60_000 > now) return cached.token
  const jwt = yield* githubAppJwt(credentials)
  const created = yield* githubRequest(
    "POST",
    `/app/installations/${installationId}/access_tokens`,
    InstallationTokenSchema,
    { token: jwt }
  )
  installationTokens.set(installationId, {
    expiresAt: Date.parse(created.expires_at),
    token: created.token,
  })
  return created.token
})

/**
 * A token that reads one repository's contents and nothing else, for a
 * Relay to download a commit with. Never cached or reused: each deployment
 * gets its own, which expires within the hour.
 *
 * GitHub gives one only for a repository the installation includes. Any
 * installation's own token reads a public repository, included or not, so
 * this is what says whether the installation can deploy one.
 */
export const githubRepositoryReadTokenEffect = Effect.fn(
  "github.app.repositoryToken"
)(function* (
  credentials: GitHubAppCredentials,
  installationId: number,
  repositoryId: number
) {
  const jwt = yield* githubAppJwt(credentials)
  const created = yield* githubRequest(
    "POST",
    `/app/installations/${installationId}/access_tokens`,
    InstallationTokenSchema,
    {
      body: {
        permissions: { contents: "read" },
        repository_ids: [repositoryId],
      },
      // GitHub answers 422 for a repository outside the installation, and
      // for a request it can't take for another reason: only the first,
      // which names the repository, is marked.
      refused: (status, message) =>
        status === 422 && message?.toLowerCase().includes("repositor")
          ? {
              message: "The GitHub App isn't installed on this repository",
              refusal: "not_included",
            }
          : undefined,
      token: jwt,
    }
  )
  return created.token
})

/** A commit, by its SHA or a branch, whose head it is. */
export const getGitHubCommitEffect = Effect.fn("github.commit.get")(function* (
  token: string,
  repository: string,
  ref: string
) {
  const commit = yield* githubRequest(
    "GET",
    `/repos/${pathSegments(repository)}/commits/${pathSegments(ref)}`,
    CommitSchema,
    { token }
  )
  return {
    author: commit.author?.login ?? commit.commit.author?.name ?? null,
    // The first line, as GitHub lists it.
    message: commit.commit.message.split("\n")[0] ?? "",
    sha: commit.sha,
  }
})

/** A user or organization, by its login. */
export const getGitHubUserEffect = Effect.fn("github.user.get")(function* (
  token: string,
  login: string
) {
  return yield* githubRequest(
    "GET",
    `/users/${encodeURIComponent(login)}`,
    UserSchema,
    { token }
  )
})

/** A user or organization, by the ID it keeps across renames. */
export const getGitHubUserByIdEffect = Effect.fn("github.user.getById")(
  function* (token: string, id: string) {
    return yield* githubRequest(
      "GET",
      `/user/${encodeURIComponent(id)}`,
      UserSchema,
      { token }
    )
  }
)

/**
 * The role an account has in a repository, "none" without one, and the ID
 * of the account its login names now, which a rename may have changed.
 */
export const getGitHubRepositoryRoleEffect = Effect.fn(
  "github.repository.role"
)(function* (token: string, repository: string, login: string) {
  const permission = yield* githubRequest(
    "GET",
    `/repos/${pathSegments(repository)}/collaborators/${encodeURIComponent(login)}/permission`,
    RepositoryPermissionSchema,
    { token }
  )
  return { role: permission.role_name, userId: permission.user?.id ?? null }
})

/**
 * Who made a commit its branch's head: the person who pushed it, merged
 * the pull request that made it, or queued that merge. Only the branch's
 * newest change counts, since a branch can return to a commit someone else
 * made its head before; None until GitHub lists that change, and Some(null)
 * when it names no one.
 */
export const findGitHubBranchActorEffect = Effect.fn("github.branch.actor")(
  function* (token: string, repository: string, branch: string, sha: string) {
    const [activity] = yield* githubRequest(
      "GET",
      `/repos/${pathSegments(repository)}/activity?ref=${encodeURIComponent(branch)}&per_page=1`,
      Schema.Array(ActivitySchema),
      { token }
    )
    return activity?.after === sha &&
      activity.activity_type !== "branch_deletion"
      ? Option.some(
          activity.actor && {
            id: activity.actor.id,
            login: activity.actor.login,
          }
        )
      : Option.none()
  }
)

export function forgetGitHubInstallationToken(installationId: number) {
  installationTokens.delete(installationId)
}

/** Repositories the installation can read, up to 1,000. */
export const listGitHubRepositoriesEffect = Effect.fn(
  "github.repositories.list"
)(function* (token: string) {
  const repositories: Array<GitHubRepository> = []
  for (let page = 1; page <= 10; page += 1) {
    const result = yield* githubRequest(
      "GET",
      `/installation/repositories?per_page=100&page=${page}`,
      RepositoryPageSchema,
      { token }
    )
    repositories.push(...result.repositories)
    if (
      result.repositories.length < 100 ||
      repositories.length >= result.total_count
    )
      break
  }
  return repositories.sort((left, right) =>
    left.full_name.localeCompare(right.full_name)
  )
})

export const countGitHubRepositoriesEffect = Effect.fn(
  "github.repositories.count"
)(function* (token: string) {
  const page = yield* githubRequest(
    "GET",
    "/installation/repositories?per_page=1",
    RepositoryPageSchema,
    { token }
  )
  return page.total_count
})

export const getGitHubRepositoryEffect = Effect.fn("github.repository.get")(
  function* (token: string, repository: string) {
    return yield* githubRequest(
      "GET",
      `/repos/${pathSegments(repository)}`,
      RepositorySchema,
      { token }
    )
  }
)

export const listGitHubBranchesEffect = Effect.fn("github.branches.list")(
  function* (token: string, repository: string) {
    const branches = yield* githubRequest(
      "GET",
      `/repos/${pathSegments(repository)}/branches?per_page=100`,
      Schema.Array(BranchSchema),
      { token }
    )
    return branches.map((branch) => branch.name)
  }
)

export const getGitHubBranchHeadEffect = Effect.fn("github.branch.head")(
  function* (token: string, repository: string, branch: string) {
    const detail = yield* githubRequest(
      "GET",
      `/repos/${pathSegments(repository)}/branches/${pathSegments(branch)}`,
      BranchDetailSchema,
      { token }
    )
    return {
      message: detail.commit.commit.message,
      sha: detail.commit.sha,
    }
  }
)

export const getGitHubTreeEffect = Effect.fn("github.tree.get")(function* (
  token: string,
  repository: string,
  sha: string
) {
  return yield* githubRequest(
    "GET",
    `/repos/${pathSegments(repository)}/git/trees/${encodeURIComponent(sha)}?recursive=1`,
    TreeSchema,
    { token }
  )
})

/**
 * The files at the top of a repository, at a branch or commit, by name.
 */
export const listGitHubTopFilesEffect = Effect.fn("github.tree.top")(function* (
  token: string,
  repository: string,
  ref: string
) {
  const top = yield* githubRequest(
    "GET",
    `/repos/${pathSegments(repository)}/git/trees/${encodeURIComponent(ref)}`,
    TreeSchema,
    { token }
  )
  return top.tree.flatMap((entry) =>
    entry.type === "blob" ? [entry.path] : []
  )
})

/** A file's bytes, by its blob SHA. */
export const getGitHubBlobEffect = Effect.fn("github.blob.get")(function* (
  token: string,
  repository: string,
  sha: string
) {
  const blob = yield* githubRequest(
    "GET",
    `/repos/${pathSegments(repository)}/git/blobs/${encodeURIComponent(sha)}`,
    BlobSchema,
    { token }
  )
  if (blob.encoding !== "base64") {
    return yield* ExternalServiceError.make({
      message: `GitHub returned a blob encoded as ${blob.encoding}`,
      service: "GitHub",
    })
  }
  return Buffer.from(blob.content.replace(/\s+/gu, ""), "base64")
})

// A file's bytes at a branch or commit, refused past `maxBytes`.
const githubFileBytes = Effect.fnUntraced(function* (
  token: string,
  repository: string,
  path: string,
  ref: string,
  maxBytes: number
) {
  const file = yield* githubRequest(
    "GET",
    `/repos/${pathSegments(repository)}/contents/${pathSegments(path)}?ref=${encodeURIComponent(ref)}`,
    FileContentSchema,
    { token }
  )
  if (file.size > maxBytes || file.encoding !== "base64") {
    return yield* ExternalServiceError.make({
      message: `${path} is too large to show`,
      refusal: "too_large",
      service: "GitHub",
    })
  }
  return Buffer.from(file.content.replace(/\s+/gu, ""), "base64")
})

/** A file's text at a branch or commit, refused past `maxBytes`. */
export const getGitHubFileEffect = Effect.fn("github.file.get")(function* (
  token: string,
  repository: string,
  path: string,
  ref: string,
  maxBytes: number
) {
  const bytes = yield* githubFileBytes(token, repository, path, ref, maxBytes)
  return bytes.toString("utf8")
})

/** A file that was asked for as text, and isn't UTF-8. */
export class GitHubFileNotTextError extends Schema.TaggedError<GitHubFileNotTextError>()(
  "GitHubFileNotTextError",
  { message: Schema.String, path: Schema.String }
) {}

/**
 * A file's text at a branch or commit, for keeping: refused past
 * `maxBytes`, and when it isn't UTF-8 text, which would be kept changed.
 */
export const getGitHubTextFileEffect = Effect.fn("github.file.text")(function* (
  token: string,
  repository: string,
  path: string,
  ref: string,
  maxBytes: number
) {
  const bytes = yield* githubFileBytes(token, repository, path, ref, maxBytes)
  return yield* Effect.try({
    try: () =>
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    catch: () =>
      new GitHubFileNotTextError({
        message: `${path} isn't UTF-8 text`,
        path,
      }),
  })
})

// Branch names can hold slashes, which GitHub's paths take as they are.
function pathSegments(path: string) {
  return path.split("/").map(encodeURIComponent).join("/")
}

/** An RS256 JWT that authenticates as the app for up to ten minutes. */
function githubAppJwt(credentials: GitHubAppCredentials) {
  return Effect.gen(function* () {
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000)
    const encode = (value: unknown) =>
      Buffer.from(JSON.stringify(value)).toString("base64url")
    // Backdated a minute against clock drift, as GitHub recommends.
    const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
      exp: now + 9 * 60,
      iat: now - 60,
      iss: String(credentials.appId),
    })}`
    return yield* Effect.try({
      try: () => {
        const signer = createSign("RSA-SHA256")
        signer.update(unsigned)
        return `${unsigned}.${signer.sign(credentials.privateKey, "base64url")}`
      },
      catch: (cause) =>
        ExternalServiceError.make({
          cause,
          message: "The GitHub App's private key is invalid",
          service: "GitHub",
        }),
    })
  })
}

// Network failures, timeouts, and GitHub's own 5xx errors are worth a quick
// retry. Rate limits (403, 429) aren't: retrying spends what's left of them.
const isRetryableRequest = (error: unknown) =>
  Cause.isTimeoutError(error) ||
  (HttpClientError.isHttpClientError(error) &&
    (error.reason._tag === "TransportError" ||
      (error.reason._tag === "StatusCodeError" &&
        error.reason.response.status >= 500)))

function githubRequest<S extends Schema.Constraint>(
  method: "DELETE" | "GET" | "PATCH" | "POST",
  path: string,
  schema: S,
  options: {
    body?: unknown
    /** What a refusal means for this request alone, when it means something. */
    refused?: (
      status: number,
      message: string | null
    ) => StatusFailure | undefined
    token?: string
  } = {}
) {
  return Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const base = HttpClientRequest.make(method)(`${githubApiUrl}${path}`, {
      headers: options.token
        ? { ...githubHeaders, Authorization: `Bearer ${options.token}` }
        : githubHeaders,
    })
    const request =
      options.body === undefined
        ? base
        : HttpClientRequest.bodyJsonUnsafe(base, options.body)
    const response = yield* client.execute(request).pipe(
      Effect.timeout("20 seconds"),
      Effect.retry({
        schedule: Schedule.exponential("500 millis"),
        times: 2,
        while: isRetryableRequest,
      })
    )
    if (response.status >= 400) {
      const body = yield* response.json.pipe(
        Effect.option,
        Effect.map((value) =>
          value._tag === "Some" ? decodeErrorBody(value.value) : value
        )
      )
      const said = body._tag === "Some" ? body.value.message : null
      return yield* ExternalServiceError.make({
        ...(options.refused?.(response.status, said) ??
          githubStatusFailure(response.status, said)),
        service: "GitHub",
      })
    }
    if (response.status === 204) {
      return yield* Schema.decodeUnknownEffect(schema)(undefined)
    }
    return yield* HttpClientResponse.schemaBodyJson(schema)(response)
  }).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.mapError((cause) =>
      cause instanceof ExternalServiceError
        ? cause
        : ExternalServiceError.make({
            cause,
            message: HttpClientError.isHttpClientError(cause)
              ? "Couldn’t reach GitHub"
              : Cause.isTimeoutError(cause)
                ? "GitHub took too long to respond"
                : "GitHub returned an invalid response",
            service: "GitHub",
          })
    )
  )
}

type StatusFailure = Pick<ExternalServiceError, "message" | "refusal">

// What a refused request comes to. A refusal Hearth has its own words for
// is marked as one; anything else carries GitHub's message, which stays on
// Hearth's pages.
function githubStatusFailure(
  status: number,
  message: string | null
): StatusFailure {
  if (status === 401) {
    return { message: "GitHub rejected Kiln's app credentials" }
  }
  // A 429 is a rate limit whatever it says; a 403 is one when it says so.
  if (status === 403 || status === 429) {
    return status === 429 || message?.toLowerCase().includes("rate limit")
      ? {
          message:
            "GitHub's rate limit was reached; try again in a few minutes",
          refusal: "rate_limited",
        }
      : {
          message: "The GitHub App doesn't have access to this",
          refusal: "forbidden",
        }
  }
  if (status === 404) {
    return {
      message: "GitHub couldn't find it, or the app can't access it",
      refusal: "not_found",
    }
  }
  return {
    message: message ? `GitHub: ${message}` : `GitHub returned HTTP ${status}`,
  }
}
