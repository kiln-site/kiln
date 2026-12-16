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
  createHearthRoot,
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
  "com.",
  "COM",
  "*.test",
  "a..test",
])("refuses an issuer covering a non-private suffix %s", async (domain) => {
  await expect(
    createTunnelIssuer(
      "0123456789ab",
      domain,
      Date.now(),
      await createHearthRoot(Date.now())
    )
  ).rejects.toThrow(/private suffixes/)
})

it("trusts rotations under one Hearth CA and enforces its DNS constraints", async () => {
  const now = Date.now()
  const authority = await createHearthRoot(now)
  const root = authority.certificate
  const issuer = await createTunnelIssuer(
    "0123456789ab",
    "kiln",
    now,
    authority
  )
  const other = await createTunnelIssuer("0123456789ab", "test", now, authority)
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
    signer = issuer,
    servername = name
  ) => {
    const { chain, key } = await issueTunnelCertificate(
      signer,
      [name, "alias." + signer.domain],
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
  await handshake("site.test", other)
  const first = await handshake("test.kiln")
  expect(await handshake("test.kiln", issuer, "alias.kiln")).not.toEqual(first)
  await expect(handshake("test.kiln", issuer, "other.kiln")).rejects.toThrow(
    /altnames|does not match/i
  )
  await expect(handshake("test.notkiln")).rejects.toThrow(/private suffix/)
  // Even if someone with the intermediate bypasses Hearth's validation.
  await expect(
    handshake("site.test", { ...issuer, domain: "test" })
  ).rejects.toThrow(/subtree|constraint/i)
})
