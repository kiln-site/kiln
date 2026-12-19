// Kiln's administration pages share queries with the rest of Hearth. Keep
// each document (and its query cache and streams) in one workspace.
export function isKilnPage(pathname: string) {
  return pathname === "/kiln" || pathname.startsWith("/kiln/")
}

export const kilnDocument =
  typeof window !== "undefined" && isKilnPage(window.location.pathname)

export const kilnWorkspaceHeader = "x-kiln-workspace"
export const adminViewStorageKey = (id: string) => "kiln:admin-view:" + id
