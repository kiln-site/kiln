import "reflect-metadata"
import {
  AuthorityKeyIdentifierExtension,
  SubjectKeyIdentifierExtension,
  X509Certificate,
} from "@peculiar/x509"
import { once } from "node:events"
import { connect, createServer } from "node:tls"
import { expect, it } from "vite-plus/test"
import {
  createTunnelIssuer,
  issueTunnelCertificate,
} from "./tunnel-certificates.server"

it.each([
  "dev",
  "app",
  "com",
  "co.uk",
  "corp.example.com",
  "github.io",
  "127.0.0.1",
])(
  "refuses an issuer covering a second, non-private suffix %s",
  async (domain) => {
    await expect(
      createTunnelIssuer("0123456789ab", ["kiln", domain], Date.now())
    ).rejects.toThrow(/private suffixes/)
  }
)

it("trusts rotations under the original tunnel CA and enforces its DNS constraints", async () => {
  const now = Date.now()
  const { issuer, root } = await createTunnelIssuer(
    "0123456789ab",
    ["kiln"],
    now
  )
  // Strict validators require a child’s authority ID to match its
  // issuer’s subject ID, including on the intermediate.
  const { chain } = await issueTunnelCertificate(issuer, ["test.kiln"], now)
  const certificates = [
    root,
    issuer.certificate,
    chain.split("-----END CERTIFICATE-----")[0] + "-----END CERTIFICATE-----",
  ].map((pem) => new X509Certificate(pem))
  for (const [i, child] of certificates.entries()) {
    const keyId = child.getExtension(SubjectKeyIdentifierExtension)?.keyId
    expect(keyId).toBeTruthy()
    if (i > 0)
      expect(
        child.getExtension(AuthorityKeyIdentifierExtension)?.keyId
      ).toEqual(
        certificates[i - 1]!.getExtension(SubjectKeyIdentifierExtension)?.keyId
      )
  }
  const handshake = async (
    name: string,
    domains = issuer.domains,
    servername = name
  ) => {
    const { chain, key } = await issueTunnelCertificate(
      { ...issuer, domains },
      [name, "alias.kiln"],
      now
    )
    const server = createServer({ cert: chain, key }, (socket) => socket.end())
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    try {
      const address = server.address()
      if (!address || typeof address === "string")
        throw new Error("No TCP listener")
      const socket = connect({
        ca: root,
        host: "127.0.0.1",
        port: address.port,
        servername,
      })
      try {
        await once(socket, "secureConnect")
        expect(socket.authorized).toBe(true)
        return socket.getPeerCertificate().fingerprint256
      } finally {
        socket.destroy()
      }
    } finally {
      server.close()
    }
  }
  const first = await handshake("test.kiln")
  expect(
    await handshake("test.kiln", issuer.domains, "alias.kiln")
  ).not.toEqual(first)
  await expect(
    handshake("test.kiln", issuer.domains, "other.kiln")
  ).rejects.toThrow(/altnames|does not match/i)
  await expect(handshake("test.notkiln")).rejects.toThrow(/original domains/)
  // Even if someone with the intermediate bypasses Hearth's validation.
  await expect(handshake("test.example", ["kiln", "example"])).rejects.toThrow(
    /subtree|constraint/i
  )
})
