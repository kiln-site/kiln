import { once } from "node:events"
import type { AddressInfo } from "node:net"
import { connect, createServer } from "node:tls"
import { expect, it } from "vite-plus/test"
import {
  createHearthRoot,
  createTunnelIssuer,
  issueTunnelCertificate,
} from "./tunnel-certificates.server"

it("refuses an issuer covering names on the public internet", async () => {
  const authority = await createHearthRoot(Date.now())
  for (const domain of ["dev", "co.uk", "corp.example.com", "github.io", "COM"])
    // oxlint-disable-next-line react-doctor/async-await-in-loop -- one domain at a time
    await expect(
      createTunnelIssuer("0123456789ab", domain, Date.now(), authority)
    ).rejects.toThrow(/private suffixes/)
})

// People trust Hearth's CA on their devices, so a stolen issuer must not be
// able to sign for a name outside its tunnel.
it("holds each issuer's certificates to its own domain", async () => {
  const now = Date.now()
  const authority = await createHearthRoot(now)
  const issuer = await createTunnelIssuer(
    "0123456789ab",
    "kiln",
    now,
    authority
  )
  const handshake = async (name: string, signer = issuer) => {
    const { chain, key } = await issueTunnelCertificate(signer, [name], now)
    const server = createServer({ cert: chain, key }, (socket) => socket.end())
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const socket = connect({
      ca: authority.certificate,
      host: "127.0.0.1",
      port: (server.address() as AddressInfo).port,
      servername: name,
    })
    try {
      await once(socket, "secureConnect")
      return socket.authorized
    } finally {
      socket.destroy()
      server.close()
    }
  }
  expect(await handshake("site.kiln")).toBe(true)
  // Past Hearth's own check, as someone with the intermediate's key would.
  await expect(
    handshake("site.test", { ...issuer, domain: "test" })
  ).rejects.toThrow(/subtree|constraint/i)
})
