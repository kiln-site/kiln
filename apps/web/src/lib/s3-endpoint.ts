/** The picker and the server accept the same HTTPS origins. */
export function isS3Origin(url: URL) {
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    (url.pathname === "/" || url.pathname === "")
  )
}

// Only infer a region from a provider's service hostname. A custom domain
// (or a bucket name which happens to look like a region) gives us no hint.
const regionalHosts = [
  /^s3\.([a-z]{2}-[a-z]+-\d+)\.backblazeb2\.com$/u,
  /^s3[.-](?:dualstack\.)?([a-z]{2}(?:-[a-z]+)+-\d+)\.amazonaws\.com(?:\.cn)?$/u,
  /^s3\.([a-z]{2}-[a-z]+-\d+)\.wasabisys\.com$/u,
  /^([a-z]+\d+)\.(?:digitaloceanspaces\.com|your-objectstorage\.com)$/u,
]

/** Bucket consoles often copy just the hostname. Never downgrade to HTTP. */
export function parseStorageEndpoint(text: string) {
  const input = text.trim()
  if (!input || /[\s\\]/u.test(input)) return null
  const url = URL.parse(input.includes("://") ? input : "https://" + input)
  if (
    !url ||
    !isS3Origin(url) ||
    (!input.includes("://") && !url.hostname.includes("."))
  )
    return null
  for (const pattern of regionalHosts) {
    const region = pattern.exec(url.hostname)?.[1]
    if (region) return { endpoint: url.origin, region }
  }
  return { endpoint: url.origin, region: "" }
}
