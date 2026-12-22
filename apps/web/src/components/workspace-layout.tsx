import type * as React from "react"
import { Outlet } from "@tanstack/react-router"

/**
 * The component of a layout route, such as a workspace's, whose frame goes
 * around its pages. AppRouteContent renders the frame around the whole route
 * tree, so it stays while the page in it loads, fails or isn't found; inside
 * the tree, where it gets no children, it's only an outlet.
 *
 * As the route's component, the frame is in the route's own chunk, not in
 * the code every page loads: the router loads it with the page, from a hover
 * too, and Hearth's HTML preloads it.
 */
export function workspaceLayout(
  Frame: React.ComponentType<{ children: React.ReactNode }>
) {
  return function WorkspaceLayout({ children }: React.PropsWithChildren) {
    return children ? <Frame>{children}</Frame> : <Outlet />
  }
}
