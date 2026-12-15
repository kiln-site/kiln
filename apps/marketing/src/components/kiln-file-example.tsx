import { FileCode2 } from "lucide-react"

import kilnFile from "~/assets/kiln.yaml?raw"
import { CopyButton } from "~/components/copy-button"

// Match Hearth's editor palette without loading CodeMirror for a static file.
const lines = kilnFile.trimEnd().split("\n")
const byteCount = new TextEncoder().encode(kilnFile).length
const code = lines.map((line, index) => {
  const colon = line.indexOf(":")
  if (colon === -1) return line + "\n"
  const key = line.slice(0, colon)
  const value = line.slice(colon + 1)
  if (value.startsWith(" #")) {
    return (
      <span key={index}>
        <span className="max-sm:inline-flex max-sm:flex-col-reverse max-sm:align-top">
          <span className="text-[oklch(0.74_0.08_225)] sm:inline-block sm:w-[14ch]">
            {key}
            <span className="text-muted-foreground">:</span>
          </span>
          <span className="text-muted-foreground italic max-sm:whitespace-normal">
            {value}
          </span>
        </span>
        {"\n"}
      </span>
    )
  }
  const color = value.startsWith(' "')
    ? "text-[oklch(0.76_0.09_148)]"
    : value === " true"
      ? "text-[oklch(0.73_0.09_292)]"
      : /^\d+$/.test(value.trim())
        ? "text-[oklch(0.76_0.1_79)]"
        : undefined
  return (
    <span key={index} className="hover:bg-accent/35">
      <span className="text-[oklch(0.74_0.08_225)]">{key}</span>
      <span className="text-muted-foreground">:</span>
      <span className={color}>{value}</span>
      {"\n"}
    </span>
  )
})

export function KilnFileExample() {
  return (
    <figure className="border border-border bg-card">
      <figcaption className="flex items-center gap-2 border-b border-border py-2 pr-2 pl-4 font-mono text-sm">
        <FileCode2 className="size-4 text-primary-ink" />
        <span className="flex-1">kiln.yaml</span>
        <CopyButton text={kilnFile} label="Copy kiln.yaml" />
      </figcaption>
      <div className="grid grid-cols-[auto_1fr] overflow-x-auto font-mono text-xs leading-5 sm:text-sm sm:leading-[1.375rem]">
        <pre
          aria-hidden="true"
          className="border-r border-border bg-[var(--surface-low)] px-2 py-4 text-right text-muted-foreground/70 select-none sm:px-3"
        >
          {lines.map((line, index) => (
            <span
              key={index}
              className={
                line.includes(": #") ? "block max-sm:h-[2lh]" : "block"
              }
            >
              {index + 1}
            </span>
          ))}
        </pre>
        <pre className="px-2 py-4 sm:px-4">
          <code>{code}</code>
        </pre>
      </div>
      <div className="type-meta flex h-7 items-center gap-3 border-t bg-muted/10 px-3 font-mono text-muted-foreground">
        <span className="mr-auto">{byteCount} BYTES</span>
        <span>UTF-8</span>
        <span>LF</span>
        <span>YAML</span>
      </div>
    </figure>
  )
}
