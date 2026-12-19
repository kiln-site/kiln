import "reflect-metadata"
import { randomBytes } from "node:crypto"
import { AsnConvert } from "@peculiar/asn1-schema"
import {
  GeneralName,
  GeneralSubtree,
  GeneralSubtrees,
  NameConstraints,
  id_ce_nameConstraints,
} from "@peculiar/asn1-x509"
import {
  AuthorityKeyIdentifierExtension,
  BasicConstraintsExtension,
  Extension,
  ExtendedKeyUsage,
  ExtendedKeyUsageExtension,
  KeyUsageFlags,
  KeyUsagesExtension,
  PemConverter,
  SubjectAlternativeNameExtension,
  SubjectKeyIdentifierExtension,
  X509Certificate,
  X509CertificateGenerator,
} from "@peculiar/x509"
import {
  relayTailscaleDomainSchema,
  tunnelNameSchema,
} from "@workspace/contracts"
import { parse } from "tldts"
import { z } from "zod"
import { InvalidRequestError } from "@/effect/errors"

const day = 86400000
export const renewAfter = 14 * day
const algorithm = { name: "ECDSA", namedCurve: "P-256" }
const signingAlgorithm = { name: "ECDSA", hash: "SHA-256" }
const pair = () =>
  globalThis.crypto.subtle.generateKey(algorithm, true, ["sign", "verify"])
const serial = () => "01" + randomBytes(15).toString("hex")
const usage = () => new ExtendedKeyUsageExtension([ExtendedKeyUsage.serverAuth])
const ca = async (key: CryptoKey, depth: number) => [
  new BasicConstraintsExtension(true, depth, true),
  new KeyUsagesExtension(
    KeyUsageFlags.keyCertSign | KeyUsageFlags.cRLSign,
    true
  ),
  await SubjectKeyIdentifierExtension.create(key, false, globalThis.crypto),
  usage(),
]

export const tunnelIssuerSchema = z.strictObject({
  domain: z.string(),
  certificate: z.string(),
  privateKey: z.string(),
})
export type Issuer = z.infer<typeof tunnelIssuerSchema>

// Test a child name so wildcard public suffixes are included too. Check
// every suffix before enabling HTTPS, including domains added later.
export function requirePrivateSuffixes(domains: readonly string[]) {
  if (!domains.length)
    throw new InvalidRequestError({
      message: "Private HTTPS needs a tunnel domain",
    })
  for (const domain of domains) {
    const parsed = parse("site." + domain, { allowPrivateDomains: true })
    const home = domain === "home.arpa" || domain.endsWith(".home.arpa")
    if (
      relayTailscaleDomainSchema.safeParse(domain).data !== domain ||
      !parsed.hostname ||
      parsed.hostname !== "site." + domain ||
      parsed.isIp ||
      (parsed.isIcann && !home) ||
      parsed.isPrivate ||
      /^\d+$/u.test(domain.split(".").at(-1)!) ||
      domain.split(".").some((label) => label.length > 63)
    ) {
      throw new InvalidRequestError({
        message:
          "Private HTTPS needs private suffixes on the whole tunnel. Choose a name under .internal, .kiln or home.arpa instead of " +
          domain +
          ".",
      })
    }
  }
}

const privateKey = async (key: CryptoKey) =>
  PemConverter.encode(
    await globalThis.crypto.subtle.exportKey("pkcs8", key),
    "PRIVATE KEY"
  )

export async function createHearthRoot(now: number) {
  const keys = await pair()
  const certificate = await X509CertificateGenerator.createSelfSigned(
    {
      keys,
      name: "CN=Kiln Hearth " + randomBytes(6).toString("hex"),
      serialNumber: serial(),
      signingAlgorithm,
      extensions: await ca(keys.publicKey, 1),
      notBefore: new Date(now - 300000),
      notAfter: new Date(now + 3650 * day),
    },
    globalThis.crypto
  )
  return {
    certificate: certificate.toString("pem"),
    privateKey: await privateKey(keys.privateKey),
  }
}

// Each intermediate is restricted to one private suffix. Only a leaf and
// its intermediate certificate travel to the Relay, never either CA key.
export async function createTunnelIssuer(
  id: string,
  domain: string,
  now: number,
  root: { certificate: string; privateKey: string }
): Promise<Issuer> {
  requirePrivateSuffixes([domain])
  const constraints = new NameConstraints({
    permittedSubtrees: new GeneralSubtrees([
      new GeneralSubtree({ base: new GeneralName({ dNSName: "." + domain }) }),
    ]),
    excludedSubtrees: new GeneralSubtrees(
      ["0.0.0.0/0", "::/0"].map(
        (iPAddress) =>
          new GeneralSubtree({ base: new GeneralName({ iPAddress }) })
      )
    ),
  })
  const certificate = new X509Certificate(root.certificate)
  const signingKey = await globalThis.crypto.subtle.importKey(
    "pkcs8",
    PemConverter.decodeFirst(root.privateKey),
    algorithm,
    false,
    ["sign"]
  )
  const issuer = await pair()
  const intermediate = await X509CertificateGenerator.create(
    {
      subject: "CN=Kiln HTTPS " + id,
      issuer: certificate.subject,
      serialNumber: serial(),
      publicKey: issuer.publicKey,
      signingKey,
      signingAlgorithm,
      notBefore: new Date(now - 300000),
      notAfter: certificate.notAfter,
      extensions: [
        ...(await ca(issuer.publicKey, 0)),
        await AuthorityKeyIdentifierExtension.create(
          certificate.publicKey,
          false,
          globalThis.crypto
        ),
        new Extension(
          id_ce_nameConstraints,
          true,
          AsnConvert.serialize(constraints)
        ),
      ],
    },
    globalThis.crypto
  )
  return {
    domain,
    certificate: intermediate.toString("pem"),
    privateKey: await privateKey(issuer.privateKey),
  }
}

export async function issueTunnelCertificate(
  issuer: Issuer,
  names: string[],
  now: number
) {
  if (
    !names.length ||
    names.some(
      (name) =>
        tunnelNameSchema.safeParse(name).data !== name ||
        name.split(".").some((label) => label.length > 63) ||
        !name.endsWith("." + issuer.domain)
    )
  ) {
    throw new Error("Choose names under the issuer’s private suffix")
  }
  const parent = new X509Certificate(issuer.certificate)
  const signingKey = await globalThis.crypto.subtle.importKey(
    "pkcs8",
    PemConverter.decodeFirst(issuer.privateKey),
    algorithm,
    false,
    ["sign"]
  )
  const keys = await pair()
  const notAfter = new Date(now + 90 * day)
  if (notAfter > parent.notAfter)
    throw new Error("This Hearth needs a new certificate authority")
  const leaf = await X509CertificateGenerator.create(
    {
      subject: "CN=Kiln private web",
      issuer: parent.subject,
      serialNumber: serial(),
      notBefore: new Date(now - 300000),
      notAfter,
      signingKey,
      signingAlgorithm,
      publicKey: keys.publicKey,
      extensions: [
        new BasicConstraintsExtension(false, undefined, true),
        new KeyUsagesExtension(KeyUsageFlags.digitalSignature, true),
        usage(),
        await SubjectKeyIdentifierExtension.create(
          keys.publicKey,
          false,
          globalThis.crypto
        ),
        await AuthorityKeyIdentifierExtension.create(
          parent.publicKey,
          false,
          globalThis.crypto
        ),
        new SubjectAlternativeNameExtension(
          names.map((value) => ({ type: "dns" as const, value }))
        ),
      ],
    },
    globalThis.crypto
  )
  return {
    chain: leaf.toString("pem") + "\n" + issuer.certificate,
    key: PemConverter.encode(
      await globalThis.crypto.subtle.exportKey("pkcs8", keys.privateKey),
      "PRIVATE KEY"
    ),
  }
}
