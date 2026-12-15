import "reflect-metadata"
import { randomBytes, webcrypto } from "node:crypto"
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
import { tunnelNameSchema } from "@workspace/contracts"
import { parse } from "tldts"
import { z } from "zod"
import { InvalidRequestError } from "@/effect/errors"

const day = 86400000
export const renewAfter = 14 * day
const algorithm = { name: "ECDSA", namedCurve: "P-256" }
const signingAlgorithm = { name: "ECDSA", hash: "SHA-256" }
const pair = (extractable = true) =>
  webcrypto.subtle.generateKey(algorithm, extractable, ["sign", "verify"])
const serial = () => "01" + randomBytes(15).toString("hex")
const usage = () => new ExtendedKeyUsageExtension([ExtendedKeyUsage.serverAuth])
const ca = async (key: webcrypto.CryptoKey, depth: number) => [
  new BasicConstraintsExtension(true, depth, true),
  new KeyUsagesExtension(
    KeyUsageFlags.keyCertSign | KeyUsageFlags.cRLSign,
    true
  ),
  await SubjectKeyIdentifierExtension.create(key, false, globalThis.crypto),
  usage(),
]

export const tunnelIssuerSchema = z.strictObject({
  domains: z.array(z.string()),
  certificate: z.string(),
  privateKey: z.string(),
})
type Issuer = z.infer<typeof tunnelIssuerSchema>

// Test a child name so wildcard public suffixes are included too. Check
// every suffix, since a single authority serves all names of the tunnel.
export function requirePrivateSuffixes(domains: readonly string[]) {
  if (!domains.length)
    throw new InvalidRequestError({
      message: "Private HTTPS needs a tunnel domain",
    })
  for (const domain of domains) {
    const parsed = parse("site." + domain, { allowPrivateDomains: true })
    const home = domain === "home.arpa" || domain.endsWith(".home.arpa")
    if (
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

// Only the restricted intermediate survives setup. The non-exportable
// root key cannot later be used to widen the tunnel's DNS authority.
export async function createTunnelIssuer(
  id: string,
  domains: string[],
  now: number
) {
  requirePrivateSuffixes(domains)
  const constraints = new NameConstraints({
    permittedSubtrees: new GeneralSubtrees(
      domains.map(
        (domain) =>
          new GeneralSubtree({
            base: new GeneralName({ dNSName: "." + domain }),
          })
      )
    ),
    excludedSubtrees: new GeneralSubtrees(
      ["0.0.0.0/0", "::/0"].map(
        (iPAddress) =>
          new GeneralSubtree({ base: new GeneralName({ iPAddress }) })
      )
    ),
  })
  const restriction = () =>
    new Extension(
      id_ce_nameConstraints,
      true,
      AsnConvert.serialize(constraints)
    )
  const root = await pair(false)
  const issuer = await pair()
  const validity = {
    notBefore: new Date(now - 300000),
    notAfter: new Date(now + 3650 * day),
  }
  const certificate = await X509CertificateGenerator.createSelfSigned(
    {
      keys: root,
      name: "CN=Kiln tunnel " + id,
      serialNumber: serial(),
      signingAlgorithm,
      extensions: [...(await ca(root.publicKey, 1)), restriction()],
      ...validity,
    },
    globalThis.crypto
  )
  const intermediate = await X509CertificateGenerator.create(
    {
      subject: "CN=Kiln HTTPS " + id,
      issuer: certificate.subject,
      serialNumber: serial(),
      publicKey: issuer.publicKey,
      signingKey: root.privateKey,
      signingAlgorithm,
      ...validity,
      extensions: [
        ...(await ca(issuer.publicKey, 0)),
        await AuthorityKeyIdentifierExtension.create(
          root.publicKey,
          false,
          globalThis.crypto
        ),
        restriction(),
      ],
    },
    globalThis.crypto
  )
  return {
    root: certificate.toString("pem"),
    issuer: {
      domains,
      certificate: intermediate.toString("pem"),
      privateKey: PemConverter.encode(
        await webcrypto.subtle.exportKey("pkcs8", issuer.privateKey),
        "PRIVATE KEY"
      ),
    },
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
        !tunnelNameSchema.safeParse(name).success ||
        name.split(".").some((label) => label.length > 63) ||
        !issuer.domains.some((domain) => name.endsWith("." + domain))
    )
  ) {
    throw new Error(
      "Choose names inside the tunnel certificate authority's original domains"
    )
  }
  const parent = new X509Certificate(issuer.certificate)
  const signingKey = await webcrypto.subtle.importKey(
    "pkcs8",
    PemConverter.decodeFirst(issuer.privateKey),
    algorithm,
    false,
    ["sign"]
  )
  const keys = await pair()
  const notAfter = new Date(now + 90 * day)
  if (notAfter > parent.notAfter)
    throw new Error("This tunnel needs a new certificate authority")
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
      await webcrypto.subtle.exportKey("pkcs8", keys.privateKey),
      "PRIVATE KEY"
    ),
  }
}
