/** The part of the site a page is in, whose critical styles it shares. */
export const sectionOfPath = (path) => path.split("/")[1] ?? ""

/** A page's stylesheet links, in order. */
export function stylesheetLinks(html) {
  return [...html.matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*>/gu)].flatMap(
    ([tag]) => {
      const href = /\bhref="([^"]+)"/u.exec(tag)?.[1]
      return href ? [{ href, tag }] : []
    }
  )
}

/**
 * Puts a page's critical styles in its head and has its stylesheets load
 * without holding up the first paint. Reads no further than the head before
 * passing the page on, so it still streams.
 */
export function withCriticalCss(response, css) {
  if (!response.body) return response
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let head = ""
  let passed = false
  const body = response.body.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        if (passed) {
          controller.enqueue(chunk)
          return
        }
        head += decoder.decode(chunk, { stream: true })
        if (!head.includes("</head>")) return
        passed = true
        controller.enqueue(encoder.encode(inlined(head, css)))
      },
      flush(controller) {
        if (!passed) controller.enqueue(encoder.encode(head + decoder.decode()))
      },
    })
  )
  const headers = new Headers(response.headers)
  headers.delete("Content-Length")
  return new Response(body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  })
}

function inlined(html, css) {
  const end = html.indexOf("</head>")
  let head = html.slice(0, end)
  const links = stylesheetLinks(head)
  for (const [index, { tag }] of links.entries()) {
    const late = tag.replace(
      /\s*\/?>$/u,
      ` media="print" onload="this.onload=null;this.media='all'"/>`
    )
    head = head.replace(
      tag,
      () =>
        `${index === 0 ? `<style>${css}</style>` : ""}${late}<noscript>${tag}</noscript>`
    )
  }
  return head + html.slice(end)
}
