import { isNotFound, isRedirect } from "@tanstack/react-router"
import {
  createCsrfMiddleware,
  createMiddleware,
  createStart,
} from "@tanstack/react-start"

import { kilnDocument, kilnWorkspaceHeader } from "./lib/admin-view"
import { withDocumentReads } from "./effect/document-reads"
import { tapPromiseError } from "./effect/promise"
import {
  getRenderedAccount,
  isAccountChangedError,
  renderedAccountHeader,
} from "./lib/browser-accounts"
import {
  isSessionRotating,
  sessionRotationSettled,
} from "./lib/session-rotation"
import { fetchServerFunction } from "./lib/server-function-fetch"
import { reportAppError, traceAppPromise } from "./effect/runtime"
import { requestSpanName } from "./observability/request-span"
import {
  measureServerFunction,
  serveServerFunctionRequest,
} from "./observability/server-functions"

const csrfMiddleware = createCsrfMiddleware({
  filter: (context) => context.handlerType === "serverFn",
})

// One trace per request; effects run while handling it become its children.
// Server function failures are reported by errorMiddleware, because TanStack
// serializes them into the response before they reach this middleware.
const tracingMiddleware = createMiddleware().server(
  ({ request, pathname, serverFnMeta, handlerType, next }) => {
    const name = requestSpanName(request.method, pathname, serverFnMeta)
    return traceAppPromise(
      name,
      async (span) => {
        const result = await tapPromiseError(
          async () =>
            handlerType === "serverFn"
              ? serveServerFunctionRequest(span, async () => next())
              : withDocumentReads(request, async () => next()),
          (cause) => {
            // The browser hung up, as when it leaves a page mid-stream:
            // Node ends the request with a connection reset.
            if (request.signal.aborted && isConnectionReset(cause)) return
            reportRequestError(cause, name)
          }
        )
        span.attribute("http.response.status_code", result.response.status)
        return result
      },
      { "http.request.method": request.method }
    )
  }
)

// Counts and times each server function by name, and names the request span
// of one a browser called.
const serverFunctionMetricsMiddleware = createMiddleware({
  type: "function",
}).server(({ serverFnMeta, next }) => measureServerFunction(serverFnMeta, next))

const errorMiddleware = createMiddleware({ type: "function" }).server(
  ({ method, serverFnMeta, next }) =>
    tapPromiseError(next, (cause) =>
      reportRequestError(cause, requestSpanName(method, "", serverFnMeta))
    )
)

// Sent while the session is being replaced, a call would carry the dying
// cookie, and its signed-out answer would clear the new one.
const sessionRotationMiddleware = createMiddleware({ type: "function" }).client(
  async ({ next }) => {
    await sessionRotationSettled()
    return next()
  }
)

// Hearth refuses calls from a tab that still renders an account the browser
// has switched away from; that tab reloads as the active account.
const renderedAccountMiddleware = createMiddleware({ type: "function" }).client(
  ({ next }) => {
    const account = getRenderedAccount()
    return tapPromiseError(
      () =>
        next({
          headers: {
            ...(account === null ? {} : { [renderedAccountHeader]: account }),
            ...(kilnDocument ? { [kilnWorkspaceHeader]: "kiln" } : {}),
          },
        }),
      (cause) => {
        if (isAccountChangedError(cause) && !isSessionRotating())
          window.location.reload()
      }
    )
  }
)

function reportRequestError(cause: unknown, operation: string): void {
  // Redirects, not-found results, thrown responses, and calls from a tab that
  // has not yet followed an account switch are control flow.
  if (
    isRedirect(cause) ||
    isNotFound(cause) ||
    cause instanceof Response ||
    isAccountChangedError(cause)
  ) {
    return
  }
  reportAppError(cause, { operation })
}

function isConnectionReset(cause: unknown): boolean {
  return (
    cause instanceof Error && "code" in cause && cause.code === "ECONNRESET"
  )
}

export const startInstance = createStart(() => ({
  requestMiddleware: [tracingMiddleware, csrfMiddleware],
  functionMiddleware: [
    sessionRotationMiddleware,
    renderedAccountMiddleware,
    serverFunctionMetricsMiddleware,
    errorMiddleware,
  ],
  serverFns: { fetch: fetchServerFunction },
}))
