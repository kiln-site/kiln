import {
  getAuthenticatedRealtimeIdentityFromHeaders,
  requestUser,
  type AuthenticatedRealtimeIdentity,
} from "@/lib/auth-session"
import {
  accountChangedMessage,
  rendersOtherAccount,
} from "@/lib/browser-accounts"
import { traceAuthRead } from "@/observability/auth-reads.server"

// TanStack gives all loaders rendering a document the same Request. Store
// the in-flight read before awaiting it so parallel loaders share it too.
// Realtime revalidation continues to read directly from the headers.
const identities = new WeakMap<
  Request,
  Promise<AuthenticatedRealtimeIdentity | null>
>()

export async function requestIdentity(request: Request) {
  let pending = identities.get(request)
  if (!pending) {
    pending = traceAuthRead("Auth.identity", () =>
      getAuthenticatedRealtimeIdentityFromHeaders(request.headers)
    )
    if (request.method === "GET") identities.set(request, pending)
  }

  const identity = await pending
  // A tab may still render the account it used before a cookie switch.
  if (rendersOtherAccount(request, identity?.user.id ?? null))
    throw new Error(accountChangedMessage)
  return identity && { ...identity, user: requestUser(identity.user, request) }
}
