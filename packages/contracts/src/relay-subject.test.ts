import { describe, expect, it } from "vite-plus/test"

import { parseCliRelaySubject, relaySubject } from "./relay-subject.js"

describe("relay subjects", () => {
  it("reads back the CLI subject Hearth builds for a credential", () => {
    const credentialId = crypto.randomUUID()
    const subject = relaySubject({ credentialId, user: { id: "user_1" } })
    expect(parseCliRelaySubject(subject)).toEqual({
      credentialId,
      userId: "user_1",
    })
  })

  it("takes only a UUID as a credential, not what merely looks like one", () => {
    expect(parseCliRelaySubject(`cli/${"-".repeat(36)}/user_1`)).toBeNull()
    expect(parseCliRelaySubject(`cli/${"a".repeat(36)}/user_1`)).toBeNull()
    expect(parseCliRelaySubject("user_1")).toBeNull()
  })
})
