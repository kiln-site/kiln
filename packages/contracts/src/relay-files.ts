export type RelayFileUnarchiveSuffix = ".tar.gz" | ".tgz" | ".zip"

export function relayFileUnarchiveSuffix(
  path: string
): RelayFileUnarchiveSuffix | null {
  const lowerPath = path.toLowerCase()
  if (lowerPath.endsWith(".tar.gz")) return ".tar.gz"
  if (lowerPath.endsWith(".tgz")) return ".tgz"
  if (lowerPath.endsWith(".zip")) return ".zip"
  return null
}
