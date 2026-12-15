import { createFileRoute } from "@tanstack/react-router"
import { DocsPage } from "~/components/docs/page"
import { docsHead, loadPage } from "~/lib/pages"
import { serveGuide } from "~/lib/guides.server"

export const Route = createFileRoute("/docs/$slug")({
  server: {
    handlers: {
      GET: ({ params, request, next }) =>
        serveGuide(request, `/${params.slug}`, next),
    },
  },
  loader: ({ params }) => loadPage(`/${params.slug}`),
  headers: () => ({ Vary: "Accept" }),
  head: docsHead,
  component: () => <DocsPage page={Route.useLoaderData()} />,
})
