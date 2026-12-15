import { installShellUrl } from "./site-origin"
import guides from "virtual:docs/markdown"
import { installSiteUrl, siteUrl } from "./site-config"
import { docsPath } from "./pages"

const byPath = new Map(guides.map((guide) => [guide.path, guide.markdown]))

function text(body: string, type = "text/plain") {
  return new Response(body, {
    headers: {
      "Content-Type": `${type}; charset=utf-8`,
      "Cache-Control": "public, max-age=300, no-transform",
      "X-Content-Type-Options": "nosniff",
    },
  })
}

function render(markdown: string, origin: string) {
  return markdown
    .replace(
      /\]\(\/([^#)]*)(#[^)]*)?\)/g,
      (_, slug: string, hash = "") =>
        `](${siteUrl()}${docsPath("/" + slug)}.md${hash})`
    )
    .replaceAll("https://kiln.site/install", installShellUrl(origin))
}

export async function markdownResponse(path: string) {
  const source = byPath.get(path)
  return source
    ? text(render(source, await installSiteUrl()) + "\n", "text/markdown")
    : new Response("Guide not found", { status: 404 })
}

export function serveGuide<T>(request: Request, path: string, next: () => T) {
  if (path.endsWith(".md")) return markdownResponse(path.slice(0, -3))
  // Preserve the quick start for bare curl. Browsers prefer HTML and
  // agents can explicitly request Markdown, even through a shared cache.
  const accept = request.headers.get("accept")?.toLowerCase().trim() ?? ""
  const quality = (type: string) => {
    const match = accept
      .split(",")
      .find((value) => value.split(";")[0]?.trim() === type)
    if (!match) return 0
    const weight = /;\s*q=([\d.]+)/.exec(match)?.[1]
    return weight ? Number(weight) : 1
  }
  const markdown = Math.max(quality("text/markdown"), quality("text/plain"))
  if (accept !== "*/*" && !(markdown > quality("text/html"))) return next()
  return markdownResponse(path).then((response) => {
    response.headers.append("Vary", "Accept")
    return response
  })
}

export async function allGuides() {
  const origin = await installSiteUrl()
  return text(
    guides.map(({ markdown }) => render(markdown, origin)).join("\n\n---\n\n") +
      "\n"
  )
}

export function guideIndex() {
  const links = guides.map(
    ({ path, title, description }) =>
      `- [${title}](${siteUrl()}${docsPath(path)}.md) — ${description}`
  )
  return text(
    `# Kiln documentation\n\n> Hearth is the web panel. A Relay runs containers on each machine. Use full 12-character instance IDs.\n\n[All guides](${siteUrl()}/llms-full.txt)\n\n## Guides\n\n${links.join("\n")}\n`
  )
}
