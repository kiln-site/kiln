import * as React from "react"
import { createPortal } from "react-dom"
import { useRouter } from "@tanstack/react-router"

import { WalkthroughNamed } from "~/components/walkthroughs"

const basePath = "/docs"

// A page's HTML, built from its Markdown at build time. One listener handles
// every code block's copy button and keeps links between pages inside the app.
export function Article({ html }: { html: string }) {
  const router = useRouter()
  const ref = React.useRef<HTMLDivElement>(null)
  // The page's walkthrough placeholders, which play once the page is here.
  const [walkthroughs, setWalkthroughs] = React.useState<Array<HTMLElement>>([])
  React.useLayoutEffect(() => {
    setWalkthroughs([
      ...(ref.current?.querySelectorAll<HTMLElement>("[data-walkthrough]") ??
        []),
    ])
  }, [html])

  React.useEffect(() => {
    const element = ref.current
    if (!element) return
    const timers = new Set<number>()
    const onClick = (event: MouseEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return

      const copy = target.closest<HTMLButtonElement>("[data-copy-code]")
      if (copy) {
        const code = copy.closest("figure")?.querySelector("pre")?.innerText
        if (!code) return
        void Promise.allSettled([
          navigator.clipboard?.writeText(code.replace(/\n$/, "")),
        ]).then(([result]) => {
          const copied = navigator.clipboard && result?.status === "fulfilled"
          copy.textContent = copied ? "Copied" : "Select code to copy"
          if (copied) copy.dataset.copied = ""
          const timer = window.setTimeout(() => {
            copy.textContent = "Copy"
            delete copy.dataset.copied
            timers.delete(timer)
          }, 1600)
          timers.add(timer)
        })
        return
      }

      const link = target.closest<HTMLAnchorElement>("a[href]")
      if (
        !link ||
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey ||
        link.target
      ) {
        return
      }
      const url = new URL(link.href)
      if (url.origin !== window.location.origin) return
      const inDocs =
        url.pathname === basePath || url.pathname.startsWith(`${basePath}/`)
      if (!inDocs) return
      // A heading on this page: let the browser jump to it.
      if (url.pathname === window.location.pathname && url.hash) return
      event.preventDefault()
      router.history.push(`${url.pathname}${url.search}${url.hash}`)
    }
    element.addEventListener("click", onClick)
    return () => {
      element.removeEventListener("click", onClick)
      for (const timer of timers) window.clearTimeout(timer)
    }
  }, [router])

  return (
    <>
      <div
        ref={ref}
        className="docs-prose"
        dangerouslySetInnerHTML={{ __html: html }}
      />
      {walkthroughs.map((element) =>
        createPortal(
          <WalkthroughNamed name={element.dataset.walkthrough ?? ""} />,
          element,
          element.dataset.walkthrough
        )
      )}
    </>
  )
}
