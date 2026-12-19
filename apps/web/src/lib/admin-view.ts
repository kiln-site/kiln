// Kiln's administration pages share queries with the rest of Hearth. Keep
// each set of cached queries and streams in one workspace.
export function isKilnPage(pathname: string) {
  return pathname === "/kiln" || pathname.startsWith("/kiln/")
}

export let kilnDocument =
  typeof window !== "undefined" && isKilnPage(window.location.pathname)

// Full view can navigate across workspaces without loading a new document.
// When changing view, bind the fresh cache and streams to the current page.
export function resetAdminWorkspace() {
  kilnDocument = isKilnPage(window.location.pathname)
}

export const kilnWorkspaceHeader = "x-kiln-workspace"
export const adminViewStorageKey = (id: string) => "kiln:admin-view:" + id
