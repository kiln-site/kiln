import { createPublicKey, verify } from "node:crypto"

import { relayBrowserRequestProofTranscript } from "@workspace/contracts"
import { beforeEach, describe, expect, it, vi } from "vite-plus/test"

// The pass-through is the boundary: what reaches it is what the Relay
// checks, and what it answers is the Relay's.
const fakes = vi.hoisted(() => ({
  answer: (_request: Request): Promise<Response> =>
    Promise.resolve(new Response(null)),
  passed: [] as Array<{ relayId: string; route: string; request: Request }>,
}))

vi.mock("@/lib/relay-browser-passthrough.server", () => ({
  passRelayBrowserRequest: (
    relayId: string,
    route: string,
    request: Request
  ) => {
    fakes.passed.push({ relayId, route, request })
    return fakes.answer(request)
  },
}))
vi.mock("@/lib/environment", () => ({
  kilnPublicUrl: () => new URL("https://hearth.example.test"),
}))
// A capability as Hearth signs one: its payload first.
vi.mock("@/server/relay-capability-service", () => ({
  prepareFileTransferCapabilityForUser: async () => ({
    capability: `${Buffer.from(
      JSON.stringify({
        capabilityId: "capability-one",
        expiresAt: 1_900_000_000_000,
      })
    ).toString("base64url")}.signature`,
  }),
}))

import type { AuthenticatedUser } from "@/lib/auth-session"
import {
  downloadFileForCli,
  uploadFileForCli,
} from "@/server/cli-file-transfer.server"

const relayId = "1".repeat(12)
const rootId = `app:${"a".repeat(12)}:volume:${"f".repeat(40)}`
const download = () =>
  downloadFileForCli({
    credentialId: "credential-one",
    path: "photos/cat.jpg",
    relayId,
    rootId,
    signal: new AbortController().signal,
    user: { id: "owner" } as AuthenticatedUser,
  })

beforeEach(() => {
  fakes.passed.length = 0
})

// Whether the request proves, as the Relay checks a browser's, that the key
// it names signed it for `method` and `path`.
const proofChecks = (request: Request, method: "GET" | "PUT") => {
  const header = (name: string) => request.headers.get(name) ?? ""
  const key = createPublicKey({
    format: "jwk",
    key: JSON.parse(
      Buffer.from(header("x-kiln-public-key"), "base64url").toString()
    ),
  })
  const proof = Buffer.from(header("x-kiln-proof"), "base64url")
  return (path: string) =>
    verify(
      "sha256",
      Buffer.from(
        relayBrowserRequestProofTranscript({
          capabilityId: "capability-one",
          expiresAt: 1_900_000_000_000,
          instanceId: rootId,
          method,
          nonce: header("x-kiln-nonce"),
          path,
          relayId,
          requestedAt: Number(header("x-kiln-requested-at")),
        })
      ),
      { dsaEncoding: "ieee-p1363", key },
      proof
    )
}

describe("downloading a file for the CLI", () => {
  it("asks the Relay with a proof it can check, for the one file", async () => {
    fakes.answer = async () =>
      new Response("meow", { headers: { "content-length": "4" } })
    const answer = await download()
    expect(answer.ok && answer.size).toBe(4)
    expect(answer.ok && (await new Response(answer.body).text())).toBe("meow")

    const [{ request, route }] = fakes.passed as [(typeof fakes.passed)[0]]
    expect(route).toBe(`files/${rootId}`)
    expect(new URL(request.url).searchParams.get("path")).toBe("photos/cat.jpg")
    expect(request.headers.get("authorization")).toMatch(/^Kiln /u)
    const checks = proofChecks(request, "GET")
    expect(checks("photos/cat.jpg")).toBe(true)
    // It proves nothing for another file.
    expect(checks("photos/dog.jpg")).toBe(false)
  })

  it("says the Relay is away when it can't be reached, and refuses a file of no stated size", async () => {
    fakes.answer = () => Promise.reject(new Error("socket hang up"))
    expect(await download()).toMatchObject({ ok: false, status: 503 })

    fakes.answer = async () =>
      new Response(new ReadableStream({ start: (c) => c.close() }))
    expect(await download()).toMatchObject({ ok: false, status: 502 })

    fakes.answer = async () =>
      Response.json({ error: "Nothing is at this path" }, { status: 400 })
    expect(await download()).toEqual({
      ok: false,
      status: 400,
      message: "Nothing is at this path",
    })
  })
})

describe("uploading a file for the CLI", () => {
  const upload = (text: string) =>
    uploadFileForCli({
      body: new Response(text).body!,
      credentialId: "credential-one",
      path: "import-0f6c1b2e-7d3a-4c4b",
      relayId,
      rootId,
      signal: new AbortController().signal,
      user: { id: "owner" } as AuthenticatedUser,
    })
  const sha256 = "a".repeat(64)

  it("sends the bytes to the one path, under a proof for that upload alone", async () => {
    let received = ""
    fakes.answer = async (request) => {
      received = await request.text()
      return Response.json({
        modifiedAt: "2026-01-01T00:00:00.000Z",
        path: "import-0f6c1b2e-7d3a-4c4b",
        sha256,
        size: received.length,
      })
    }
    expect(await upload("CREATE TABLE cats (id INT);")).toEqual({
      ok: true,
      path: "import-0f6c1b2e-7d3a-4c4b",
      sha256,
      size: 27,
    })
    expect(received).toBe("CREATE TABLE cats (id INT);")

    const [{ request, route }] = fakes.passed as [(typeof fakes.passed)[0]]
    expect(route).toBe(`files/${rootId}`)
    expect(request.method).toBe("PUT")
    expect(proofChecks(request, "PUT")("import-0f6c1b2e-7d3a-4c4b")).toBe(true)
    // Nor does it prove a download of the same file.
    expect(proofChecks(request, "GET")("import-0f6c1b2e-7d3a-4c4b")).toBe(false)
  })

  it("passes on the Relay's refusal, and refuses an answer it can't read", async () => {
    fakes.answer = async () =>
      Response.json(
        { error: "Upload exceeds the 20 GiB transfer limit" },
        { status: 413 }
      )
    expect(await upload("x")).toEqual({
      ok: false,
      status: 413,
      message: "Upload exceeds the 20 GiB transfer limit",
    })

    fakes.answer = async () => Response.json({ saved: true })
    expect(await upload("x")).toMatchObject({ ok: false, status: 502 })

    fakes.answer = () => Promise.reject(new Error("socket hang up"))
    expect(await upload("x")).toMatchObject({ ok: false, status: 503 })
  })
})
