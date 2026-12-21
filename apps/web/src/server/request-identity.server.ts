import { tapPromiseError } from "@/effect/promise"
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
// The outer GET sets the lifetime, even for in-process server functions.
// Long-lived streams must revalidate directly from the headers.
const identities = new WeakMap<
  Request,
  Promise<AuthenticatedRealtimeIdentity | null>
>()

export async function requestIdentity(request: Request) {
  let pending = identities.get(request)
  if (!pending) {
    const load = () =>
      traceAuthRead("Auth.identity", () =>
        getAuthenticatedRealtimeIdentityFromHeaders(request.headers)
      )
    if (request.method === "GET") {
      // Share the failure with current waiters but allow a later loader retry.
      pending = tapPromiseError(load, () => identities.delete(request))
      identities.set(request, pending)
    } else {
      pending = load()
    }
  }

  const identity = await pending
  // A tab may still render the account it used before a cookie switch.
  if (rendersOtherAccount(request, identity?.user.id ?? null))
    throw new Error(accountChangedMessage)
  return identity && { ...identity, user: requestUser(identity.user, request) }
}
