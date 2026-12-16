import { X509Certificate, verify } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as cms from "@peculiar/asn1-cms"
import { AsnConvert } from "@peculiar/asn1-schema"
import { expect, it, vi } from "vite-plus/test"
import {
  createHearthRoot,
  createTunnelIssuer,
  issueTunnelCertificate,
} from "./tunnel-certificates.server"
import { tunnelProfile } from "./tunnel-profile.server"

it("offers only Hearth’s public CA and refuses to fall back when the signer fails", async () => {
  const now = Date.now()
  const authority = await createHearthRoot(now)
  const root = authority.certificate
  const id = new X509Certificate(root).subject.slice(-12)
  const issuer = await createTunnelIssuer(
    "0123456789ab",
    "test",
    now,
    authority
  )
  const der = new X509Certificate(root).raw
  const dir = await mkdtemp(join(tmpdir(), "kiln-profile-"))
  const bundle = join(dir, "signer.pem")
  try {
    vi.stubEnv("KILN_PROFILE_SIGNING_FILE", undefined)
    await expect(tunnelProfile("1123456789ab", root, true)).rejects.toThrow()
    const check = (xml: Buffer) => {
      expect(xml.toString().match(/<data>.*?<\/data>/gu)).toEqual([
        "<data>" + der.toString("base64") + "</data>",
      ])
      expect(xml.toString()).not.toContain("PRIVATE KEY")
    }
    check(Buffer.from(await tunnelProfile(id, root, true)))
    vi.stubEnv("KILN_PROFILE_SIGNING_FILE", bundle)
    await expect(tunnelProfile(id, root, true)).rejects.toThrow()
    expect(Buffer.from(await tunnelProfile(id, root, false))).toEqual(der)
    const { chain, key } = await issueTunnelCertificate(
      issuer,
      ["signer.test"],
      now
    )
    await writeFile(bundle, chain + "\n" + key, { mode: 0o600 })
    const bytes = await tunnelProfile(id, root, true)
    const info = AsnConvert.parse(bytes, cms.ContentInfo)
    const signed = AsnConvert.parse(info.content, cms.SignedData)
    const xml = Buffer.from(signed.encapContentInfo.eContent!.single!.buffer)
    check(xml)
    expect(
      verify(
        "sha256",
        xml,
        new X509Certificate(chain).publicKey,
        Buffer.from(signed.signerInfos[0]!.signature.buffer)
      )
    ).toBe(true)
    const other = await issueTunnelCertificate(issuer, ["other.test"], now)
    await writeFile(bundle, chain + "\n" + other.key)
    await expect(tunnelProfile(id, root, true)).rejects.toThrow()
  } finally {
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  }
})
