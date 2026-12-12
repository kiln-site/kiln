import { describe, expect, it } from "vite-plus/test"
import { parseStorageEndpoint } from "./s3-endpoint"

describe("Pasted storage endpoints", () => {
  it("accepts only origins, including a bare provider hostname", () => {
    expect(parseStorageEndpoint(" s3.US-West-004.backblazeb2.com/ ")).toEqual({
      endpoint: "https://s3.us-west-004.backblazeb2.com",
      region: "us-west-004",
    })
    expect(
      parseStorageEndpoint("https://s3.dualstack.eu-central-1.amazonaws.com")
        ?.region
    ).toBe("eu-central-1")
    expect(
      parseStorageEndpoint(
        "https://s3.us-west-004.backblazeb2.com.example.net:8443"
      )?.region
    ).toBe("")
    for (const text of [
      "http://example.net",
      "https://a:b@bucket.example.net",
      "example.net/path",
      "example.net?token=abc",
      "https://example.net/#secret",
    ]) {
      expect(parseStorageEndpoint(text)).toBeNull()
    }
  })
})
