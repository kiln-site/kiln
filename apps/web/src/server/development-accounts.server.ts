import { listIconIndexEffect } from "@/effect/icons"
import { runAppEffect } from "@/effect/runtime"
import { developmentUser } from "@/lib/auth-session"
import type { SwitcherAccount } from "@/lib/browser-accounts"
import { listBrowserAccounts } from "@/lib/browser-accounts.server"
import { resolveDisplayName } from "@/lib/display-name"
import { iconSubjectKey } from "@/lib/icons"
import { listManagedUsersHandler } from "@/server/users.server"

/**
 * Every account of a development installation, for its account switcher: the
 * development bypass, then the rest as Kiln's Users page lists them.
 */
export async function listDevelopmentAccounts(
  headers: Headers,
  activeUserId: string
): Promise<Array<SwitcherAccount>> {
  const bypass = developmentUser()
  const [signedIn, users, icons] = await Promise.all([
    listBrowserAccounts(headers),
    listManagedUsersHandler(bypass, { offset: 0, limit: 200 }),
    runAppEffect(
      "developmentAccounts.pictures",
      listIconIndexEffect(({ kind }) => kind === "user")
    ),
  ])
  const sessions = new Map(
    signedIn.map(({ sessionId, userId }) => [userId, sessionId])
  )
  return [bypass, ...users.items].map(({ email, id, name }) => ({
    active: id === activeUserId,
    email,
    name: resolveDisplayName(name, email),
    pictureDigest: icons.digests[iconSubjectKey({ kind: "user", id })] ?? null,
    sessionId: sessions.get(id) ?? null,
    userId: id,
  }))
}
