import { createFileRoute, Outlet } from "@tanstack/react-router"
import { DocsLayout } from "~/components/docs/layout"
import css from "~/docs.css?url"

export const Route = createFileRoute("/docs")({
  head: () => ({ links: [{ rel: "stylesheet", href: css }] }),
  component: () => (
    <DocsLayout>
      <Outlet />
    </DocsLayout>
  ),
})
