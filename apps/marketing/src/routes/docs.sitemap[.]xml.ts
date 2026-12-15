import { createFileRoute } from "@tanstack/react-router"
import manifest from "virtual:docs/manifest"
import { docsPath } from "~/lib/pages"
import { siteUrl } from "~/lib/site-config"
export const Route = createFileRoute("/docs/sitemap.xml")({
  server: {
    handlers: {
      GET: () => {
        const urls = manifest.map(
          ({ path }) => `<url><loc>${siteUrl()}${docsPath(path)}</loc></url>`
        )
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>`,
          { headers: { "Content-Type": "application/xml; charset=utf-8" } }
        )
      },
    },
  },
})
