import * as React from "react"
import { Link } from "@tanstack/react-router"
import { ArrowLeft, ArrowRight, Check, Copy, PencilLine } from "lucide-react"

import { DEFAULT_KILN_GIT_REPO } from "@workspace/contracts/git-repository"
import { cn } from "@workspace/ui/lib/utils"

import { Article } from "./article"
import { TableOfContents } from "./table-of-contents"
import {
  docLink,
  docsPath,
  neighbours,
  sectionOf,
  type NavigationEntry,
} from "~/lib/pages"
import { installShellUrl } from "~/lib/site-origin"
import { useSiteConfig } from "~/lib/use-site-config"
import type { CompiledPage } from "../../../content-plugin"

export function DocsPage({ page }: { page: CompiledPage }) {
  const { installSiteUrl } = useSiteConfig()
  const markdown = docsPath(page.path) + ".md"
  const section = sectionOf(page.path)
  const { next, previous } = neighbours(page.path)

  return (
    <div className="grid min-w-0 gap-12 xl:grid-cols-[minmax(0,1fr)_12rem]">
      <article className="min-w-0 py-8 sm:py-10 lg:py-12">
        <div className="mx-auto max-w-3xl">
          <header className="border-b border-border/70 pb-5">
            {section ? (
              <p className="flex items-center gap-2 text-sm font-medium text-primary-ink">
                <section.icon className="size-4" />
                {page.path === "/" ? "Kiln Docs" : section.title}
              </p>
            ) : null}
            <div className="mt-2 flex items-start justify-between gap-2 sm:gap-4">
              <h1 className="min-w-0 text-3xl font-semibold tracking-[-0.045em] text-balance [overflow-wrap:anywhere] sm:text-[2.5rem] sm:leading-[1.1]">
                {page.title}
              </h1>
              <CopyPageButton key={markdown} path={markdown} />
            </div>
            {page.description ? (
              <p className="mt-3 text-base text-pretty text-muted-foreground sm:text-lg">
                {page.description}
              </p>
            ) : null}
          </header>

          {page.headings.length > 0 ? (
            <details className="group mt-6 border border-border xl:hidden">
              <summary className="flex cursor-pointer list-none items-center justify-between px-4 py-3 text-sm font-medium [&::-webkit-details-marker]:hidden">
                On this page
                <span
                  aria-hidden="true"
                  className="text-muted-foreground transition-transform group-open:rotate-90"
                >
                  ›
                </span>
              </summary>
              <ul className="border-t border-border px-4 py-3 text-sm">
                {page.headings.map((heading) => (
                  <li key={heading.id}>
                    <a
                      href={`#${heading.id}`}
                      className={cn(
                        "block py-1 text-muted-foreground hover:text-foreground",
                        heading.depth === 3 && "pl-4"
                      )}
                    >
                      {heading.text}
                    </a>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}

          <div className="mt-6">
            <Article
              key={page.path}
              html={page.html.replaceAll(
                "https://kiln.site/install",
                installShellUrl(installSiteUrl)
              )}
            />
          </div>

          <footer className="mt-14 border-t border-border/70 pt-6">
            <a
              href={`${DEFAULT_KILN_GIT_REPO}/edit/main/apps/marketing/content/${page.source}`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-2 text-sm text-muted-foreground transition-colors hover:text-foreground"
            >
              <PencilLine className="size-4" />
              Edit this page on GitHub
            </a>
            <a
              className="ml-4 text-sm text-muted-foreground hover:text-foreground xl:hidden"
              href={markdown}
            >
              Markdown
            </a>
            <nav
              aria-label="Previous and next pages"
              className="mt-6 grid gap-3 sm:grid-cols-2"
            >
              {previous ? (
                <PagerLink page={previous} direction="previous" />
              ) : (
                <span />
              )}
              {next ? <PagerLink page={next} direction="next" /> : null}
            </nav>
          </footer>
        </div>
      </article>

      <aside className="hidden xl:block">
        <div className="sticky top-16 max-h-[calc(100dvh-4rem)] overflow-y-auto py-12">
          <TableOfContents key={page.path} headings={page.headings} />
          <div className="mt-6 grid gap-3 border-t border-border pt-5 text-sm text-muted-foreground">
            <a href={markdown} className="hover:text-foreground">
              View Markdown
            </a>
            <a href="/docs/llms.txt" className="hover:text-foreground">
              Agent index
            </a>
          </div>
        </div>
      </aside>
    </div>
  )
}

function PagerLink({
  direction,
  page,
}: {
  direction: "next" | "previous"
  page: NavigationEntry
}) {
  const next = direction === "next"
  return (
    <Link
      {...docLink(page.path)}
      className={cn(
        "group flex flex-col gap-1 border border-border p-4 transition-colors outline-none hover:border-primary/50 focus-visible:ring-2 focus-visible:ring-ring/60",
        next && "items-end text-right sm:col-start-2"
      )}
    >
      <span className="type-meta flex items-center gap-1.5 text-muted-foreground">
        {next ? null : <ArrowLeft className="size-3.5" />}
        {next ? "Next" : "Previous"}
        {next ? <ArrowRight className="size-3.5" /> : null}
      </span>
      <span className="font-medium text-foreground group-hover:text-primary-ink">
        {page.title}
      </span>
    </Link>
  )
}

// Copies the page's Markdown, to paste into an AI assistant or an issue.
function CopyPageButton({ path }: { path: string }) {
  const [state, setState] = React.useState<"idle" | "copied" | "failed">("idle")
  React.useEffect(() => {
    if (state === "idle") return
    const timer = window.setTimeout(() => setState("idle"), 1800)
    return () => window.clearTimeout(timer)
  }, [state])

  return (
    <button
      type="button"
      onClick={() => {
        const copy = async () => {
          const response = await fetch(path)
          if (!response.ok) throw new Error(`Status ${response.status}`)
          await navigator.clipboard.writeText(await response.text())
        }
        void Promise.allSettled([copy()]).then(([result]) =>
          setState(result?.status === "fulfilled" ? "copied" : "failed")
        )
      }}
      aria-label="Copy page as Markdown"
      className="mt-1 inline-flex h-8 shrink-0 items-center gap-1.5 border border-border px-2.5 text-xs text-muted-foreground transition-colors outline-none hover:border-foreground/25 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
    >
      {state === "copied" ? (
        <Check className="size-3.5 text-emerald-400" />
      ) : (
        <Copy className="size-3.5" />
      )}
      <span
        aria-live="polite"
        className={state === "idle" ? "max-sm:sr-only" : undefined}
      >
        {state === "copied"
          ? "Copied"
          : state === "failed"
            ? "Couldn’t copy"
            : "Copy page"}
      </span>
    </button>
  )
}
