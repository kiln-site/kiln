import { describe, expect, it } from "vite-plus/test"

import { withSecurityHeaders } from "@/lib/security-headers"

const page = new Request("http://203.0.113.7:3000/")
const authCall = new Request("http://203.0.113.7:3000/api/auth/list-sessions")

describe("withSecurityHeaders", () => {
  it("lets only Hearth frame a page, and keeps its origin in the referrer", () => {
    const { headers } = withSecurityHeaders(page, new Response("page"))

    expect(headers.get("content-security-policy")).toBe(
      "frame-ancestors 'self'"
    )
    expect(headers.get("x-frame-options")).toBe("SAMEORIGIN")
    expect(headers.get("x-content-type-options")).toBe("nosniff")
    // `no-referrer` would have the CSRF check refuse GETs over plain HTTP.
    expect(headers.get("referrer-policy")).toBe("strict-origin")
  })

  it("keeps a response's own stricter policies", () => {
    const { headers } = withSecurityHeaders(
      page,
      new Response("preview", {
        headers: {
          "Content-Security-Policy": "default-src 'none'; sandbox",
          "Referrer-Policy": "no-referrer",
        },
      })
    )

    expect(headers.get("content-security-policy")).toBe(
      "default-src 'none'; sandbox"
    )
    expect(headers.get("referrer-policy")).toBe("no-referrer")
    expect(headers.get("x-frame-options")).toBe("SAMEORIGIN")
  })

  it("leaves a download free to start in another address's frame", () => {
    const { headers } = withSecurityHeaders(
      page,
      new Response("archive", {
        headers: {
          "Content-Disposition": 'attachment; filename="b.zip"',
          "Content-Security-Policy": "default-src 'none'; sandbox",
        },
      })
    )

    // Safari drops a framed download this refuses.
    expect(headers.has("x-frame-options")).toBe(false)
    expect(headers.get("content-security-policy")).toBe(
      "default-src 'none'; sandbox"
    )
    expect(headers.get("x-content-type-options")).toBe("nosniff")
  })

  it("keeps auth responses out of caches", () => {
    expect(
      withSecurityHeaders(authCall, Response.json([])).headers.get(
        "cache-control"
      )
    ).toBe("no-store")
    expect(
      withSecurityHeaders(page, new Response("page")).headers.has(
        "cache-control"
      )
    ).toBe(false)
  })

  it("secures a redirect whose headers can't change", () => {
    const response = withSecurityHeaders(
      page,
      Response.redirect("http://203.0.113.7:3000/dashboard", 308)
    )

    expect(response.status).toBe(308)
    expect(response.headers.get("location")).toBe(
      "http://203.0.113.7:3000/dashboard"
    )
    expect(response.headers.get("x-frame-options")).toBe("SAMEORIGIN")
  })

  it("keeps every cookie a bodyless response sets", () => {
    const response = new Response(null, { status: 302 })
    response.headers.append("Set-Cookie", "kiln.session_token=; Max-Age=0")
    response.headers.append("Set-Cookie", "kiln.session_data=; Max-Age=0")

    expect(
      withSecurityHeaders(authCall, response).headers.getSetCookie()
    ).toEqual([
      "kiln.session_token=; Max-Age=0",
      "kiln.session_data=; Max-Age=0",
    ])
  })
})
