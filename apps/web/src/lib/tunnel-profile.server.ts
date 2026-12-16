import {
  createPrivateKey,
  randomUUID,
  sign,
  X509Certificate,
} from "node:crypto"
import { readFile } from "node:fs/promises"
import * as cms from "@peculiar/asn1-cms"
import { AsnConvert, OctetString } from "@peculiar/asn1-schema"
import { Certificate } from "@peculiar/asn1-x509"
import { tunnelIdSchema } from "@workspace/contracts"
import { Option } from "effect"
import { hearthSettings, readHearthSetting } from "@/lib/settings"

// Embed exactly one DER certificate. The only interpolated text is a
// validated hex ID, UUIDs and base64. Never sign an uploaded plist.
function appleProfile(id: string, der: Buffer) {
  return Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadType</key><string>Configuration</string>
  <key>PayloadVersion</key><integer>1</integer>
  <key>PayloadIdentifier</key><string>site.kiln.hearth.${id}</string>
  <key>PayloadUUID</key><string>${randomUUID()}</string>
  <key>PayloadDisplayName</key><string>Kiln — Private HTTPS (${id})</string>
  <key>PayloadDescription</key><string>Only install if you trust this Hearth operator to certify any HTTPS site. After installing, enable trust in Settings → General → About → Certificate Trust Settings.</string>
  <key>PayloadContent</key><array><dict>
    <key>PayloadType</key><string>com.apple.security.root</string>
    <key>PayloadVersion</key><integer>1</integer>
    <key>PayloadIdentifier</key><string>site.kiln.hearth.${id}.root</string>
    <key>PayloadUUID</key><string>${randomUUID()}</string>
    <key>PayloadDisplayName</key><string>Kiln Hearth ${id}</string>
    <key>PayloadCertificateFileName</key><string>kiln-${id}.cer</string>
    <key>PayloadContent</key><data>${der.toString("base64")}</data>
  </dict></array>
</dict>
</plist>`)
}

// CMS SignedData with encapsulated id-data, no detached data or signed
// attributes. The deployment owns this identity separately from the Hearth CA.
// Read a single atomically replaceable bundle so renewals need no restart.
async function signedProfile(profile: Buffer, file: string) {
  const pem = await readFile(file, "utf8")
  const chain = Array.from(
    pem.matchAll(
      /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/gu
    ),
    ([cert]) => new X509Certificate(cert)
  )
  const leaf = chain[0]
  const key = createPrivateKey(pem)
  const now = Date.now()
  if (
    !leaf ||
    leaf.ca ||
    !leaf.checkPrivateKey(key) ||
    !(Date.parse(leaf.validFrom) <= now && now < Date.parse(leaf.validTo)) ||
    (key.asymmetricKeyType !== "rsa" && key.asymmetricKeyType !== "ec")
  )
    throw new Error("Invalid Apple profile signing identity")
  const certificates = new cms.CertificateSet(
    chain.map(
      (cert) =>
        new cms.CertificateChoices({
          certificate: AsnConvert.parse(cert.raw, Certificate),
        })
    )
  )
  const { issuer, serialNumber } = certificates[0]!.certificate!.tbsCertificate
  const digestAlgorithm = new cms.DigestAlgorithmIdentifier({
    algorithm: "2.16.840.1.101.3.4.2.1",
  }) // SHA-256
  const signer = new cms.SignerInfo({
    version: cms.CMSVersion.v1,
    sid: new cms.SignerIdentifier({
      issuerAndSerialNumber: new cms.IssuerAndSerialNumber({
        issuer,
        serialNumber,
      }),
    }),
    digestAlgorithm,
    signatureAlgorithm: new cms.SignatureAlgorithmIdentifier(
      key.asymmetricKeyType === "ec"
        ? { algorithm: "1.2.840.10045.4.3.2" } // ecdsa-with-SHA256
        : { algorithm: "1.2.840.113549.1.1.1", parameters: null } // rsaEncryption
    ),
    signature: new OctetString(sign("sha256", profile, key)),
  })
  const signed = new cms.SignedData({
    version: cms.CMSVersion.v1,
    digestAlgorithms: new cms.DigestAlgorithmIdentifiers([digestAlgorithm]),
    encapContentInfo: new cms.EncapsulatedContentInfo({
      eContentType: cms.id_data,
      eContent: new cms.EncapsulatedContent({
        single: new OctetString(profile),
      }),
    }),
    certificates,
    signerInfos: new cms.SignerInfos([signer]),
  })
  return AsnConvert.serialize(
    new cms.ContentInfo({
      contentType: cms.id_signedData,
      content: AsnConvert.serialize(signed),
    })
  )
}

export async function tunnelProfile(
  id: string,
  certificate: string,
  apple: boolean
) {
  tunnelIdSchema.parse(id)
  const root = new X509Certificate(certificate)
  if (
    !root.ca ||
    root.subject !== "CN=Kiln Hearth " + id ||
    !root.verify(root.publicKey)
  )
    throw new Error("Invalid Hearth root")
  if (!apple) return new Uint8Array(root.raw)
  const profile = appleProfile(id, root.raw)
  const file = readHearthSetting(hearthSettings.profileSigningFile)
  return Option.isSome(file)
    ? new Uint8Array(await signedProfile(profile, file.value))
    : new Uint8Array(profile)
}
