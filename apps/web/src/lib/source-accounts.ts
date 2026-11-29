import type { SourceProvider } from "@/effect/source-trusted-accounts"

// How a person names an account on a source's provider, as they'd type or
// paste it, and where that account's profile lives.

// A GitHub login's characters: letters, digits and hyphens, an enterprise's
// managed account's underscore, or an app's bot account, `<app>[bot]`.
// GitHub's lookup decides whether it names an account.
const githubLogin = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}(?:\[bot\])?$/u

/**
 * The login an account entry names on the provider: `qartho`, `@qartho`,
 * `github.com/qartho` or its profile's URL. Null when it names none.
 */
export function parseSourceAccountLogin(
  provider: SourceProvider,
  entry: string
): string | null {
  switch (provider) {
    case "github": {
      const login = entry
        .trim()
        .replace(/^https?:\/\//iu, "")
        .replace(/^(?:www\.)?github\.com\//iu, "")
        .replace(/^@/u, "")
        .replace(/\/$/u, "")
      return githubLogin.test(login) ? login : null
    }
  }
}

export function sourceAccountProfileUrl(
  provider: SourceProvider,
  login: string
): string {
  switch (provider) {
    case "github":
      return `https://github.com/${encodeURIComponent(login)}`
  }
}

/** The account's picture, by the provider's ID for it. */
export function sourceAccountAvatarUrl(
  provider: SourceProvider,
  id: string
): string {
  switch (provider) {
    case "github":
      return `https://avatars.githubusercontent.com/u/${encodeURIComponent(id)}?s=48`
  }
}

export const sourceAccountPlaceholders: Record<SourceProvider, string> = {
  github: "github.com/username",
}
