import { createFileRoute } from "@tanstack/react-router"
import { DocsPage } from "~/components/docs/page"
import { docsHead, loadPage } from "~/lib/pages"
import { serveGuide } from "~/lib/guides.server"

export const Route = createFileRoute("/docs/")({
  server: {
    handlers: { GET: ({ request, next }) => serveGuide(request, "/", next) },
  },
  loader: () => loadPage("/"),
  headers: () => ({ Vary: "Accept" }),
  head: docsHead,
  component: () => <DocsPage page={Route.useLoaderData()} />,
})
