// What every response Hearth makes tells the browser, unless the response
// says something of its own: a file preview's or an icon's policy is stricter.
const baseline = {
  "X-Content-Type-Options": "nosniff",
  // Setup and password reset links carry their code in the URL, so no request
  // says more than the origin. Not `no-referrer`: over plain HTTP the origin is
  // all the CSRF check has to go on, and it refuses a server function's GET
  // without it.
  "Referrer-Policy": "strict-origin",
}

// Only Hearth may frame Hearth, as it does for downloads and a Relay's
// desktop. An App on a sibling subdomain can't: the browser would send
// Hearth's cookies to the frame.
const framing = {
  "Content-Security-Policy": "frame-ancestors 'self'",
  // For a response whose own policy doesn't say who may frame it.
  "X-Frame-Options": "SAMEORIGIN",
}

/** Adds the security headers `response` doesn't set itself. */
export function withSecurityHeaders(
  request: Request,
  response: Response
): Response {
  // `Response.redirect`'s headers can't change, so a response without a body is
  // copied. One with a body keeps its stream.
  const secured = response.body
    ? response
    : new Response(null, {
        headers: response.headers,
        status: response.status,
        statusText: response.statusText,
      })
  const { headers } = secured
  // A download is never shown, and Safari drops one its frame's page may not
  // frame: a shared backup comes from Kiln's URL, whichever address its page
  // was opened at.
  const download = /^attachment\b/iu.test(
    headers.get("Content-Disposition") ?? ""
  )
  const defaults = download ? baseline : { ...baseline, ...framing }
  for (const [name, value] of Object.entries(defaults)) {
    if (!headers.has(name)) headers.set(name, value)
  }
  if (
    !headers.has("Cache-Control") &&
    new URL(request.url).pathname.startsWith("/api/auth/")
  ) {
    headers.set("Cache-Control", "no-store")
  }
  return secured
}
