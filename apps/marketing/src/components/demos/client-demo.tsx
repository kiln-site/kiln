import * as React from "react"

import { stylesReady } from "~/lib/styles-ready"

// A demo further down the page loads only in the browser, once it's about to
// scroll into view, so its code and data never hold up the first view.
export function ClientDemo({
  children,
  fallback,
}: {
  children: React.ReactNode
  fallback: React.ReactNode
}) {
  const [mounted, setMounted] = React.useState(false)
  const frameRef = React.useRef<HTMLDivElement>(null)

  React.useEffect(() => {
    const frame = frameRef.current
    if (!frame) return
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return
        observer.disconnect()
        void stylesReady().then(() => setMounted(true))
      },
      { rootMargin: "600px 0px" }
    )
    observer.observe(frame)
    return () => observer.disconnect()
  }, [])

  return (
    <div ref={frameRef} className="h-full">
      {mounted ? (
        <React.Suspense fallback={fallback}>{children}</React.Suspense>
      ) : (
        fallback
      )}
    </div>
  )
}
