import { afterEach, describe, expect, it, vi } from "vite-plus/test"

import { fetchServerFunction } from "./server-function-fetch"

const url = "/_serverFn/example"

afterEach(() => {
  vi.unstubAllGlobals()
})

function answer(response: Response) {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response))
}

describe("server function fetch", () => {
  // TanStack resolved the call with `undefined` for this body, and the
  // Relay capability batch crashed reading `.capabilities` from it.
  it("refuses a proxy's JSON error while Hearth is unreachable", async () => {
    answer(
      Response.json(
        { status: 502, title: "Error 502: Bad gateway" },
        { status: 502 }
      )
    )

    await expect(fetchServerFunction(url, { method: "POST" })).rejects.toThrow(
      "Hearth didn't answer (HTTP 502)"
    )
  })

  it("hands TanStack Hearth's own failures to rethrow", async () => {
    const failure = new Response("{}", {
      headers: {
        "content-type": "application/json",
        "x-tss-serialized": "true",
      },
      status: 500,
    })
    answer(failure)
    await expect(fetchServerFunction(url, { method: "POST" })).resolves.toBe(
      failure
    )

    const notFound = Response.json({ isNotFound: true }, { status: 404 })
    answer(notFound)
    await expect(fetchServerFunction(url, { method: "POST" })).resolves.toBe(
      notFound
    )
  })
})
