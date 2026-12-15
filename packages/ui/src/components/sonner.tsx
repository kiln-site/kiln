import * as React from "react"
import {
  toast as sonnerToast,
  Toaster as Sonner,
  type ExternalToast,
  type ToasterProps,
} from "sonner"
import {
  CircleCheckIcon,
  InfoIcon,
  Loader2Icon,
  OctagonXIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react"

import {
  Popover,
  PopoverContent,
  PopoverAnchor,
} from "@workspace/ui/components/popover"
import { cn } from "@workspace/ui/lib/utils"

export type AppToastType =
  | "default"
  | "error"
  | "info"
  | "loading"
  | "success"
  | "warning"

export interface ShowToastOptions extends ExternalToast {
  message: React.ReactNode
  type?: AppToastType
}

type ToasterStyle = React.CSSProperties & { "--width": string }

const defaultToasterStyle: ToasterStyle = { "--width": "25rem" }

/** How many toasts show at once; newer ones push older ones out of view. */
export const visibleToastLimit = 4

// Keep the reader outside the transient toast. It stays open if the toast
// expires while someone is reading it on a phone.
interface FullText {
  text: string
  trigger: HTMLButtonElement
  bounds: DOMRect
}
const ShowFullText = React.createContext<(value: FullText) => void>(() => {})

const Toaster = React.memo(function Toaster({
  className,
  style,
  ...props
}: ToasterProps) {
  const [reader, setReader] = React.useState<FullText | null>(null)
  return (
    <ShowFullText.Provider value={setReader}>
      <Sonner
        theme="dark"
        position="top-center"
        offset={{ top: 12 }}
        mobileOffset={{ top: 8, left: 8, right: 8 }}
        gap={8}
        visibleToasts={visibleToastLimit}
        closeButton
        className={cn("kiln-toaster", className)}
        style={{ ...defaultToasterStyle, ...style }}
        containerAriaLabel="Notifications"
        icons={{
          success: (
            <CircleCheckIcon className="size-4 text-emerald-400 light:text-emerald-700" />
          ),
          info: <InfoIcon className="size-4 text-sky-400 light:text-sky-700" />,
          warning: (
            <TriangleAlertIcon className="size-4 text-amber-300 light:text-amber-700" />
          ),
          error: <OctagonXIcon className="size-4 text-destructive" />,
          loading: (
            <Loader2Icon className="size-4 animate-spin text-primary-ink" />
          ),
          close: <XIcon className="size-4" />,
        }}
        {...props}
      />
      {reader ? (
        <Popover
          defaultOpen
          onOpenChange={(open) => {
            if (!open) setReader(null)
          }}
        >
          <PopoverAnchor
            virtualRef={{
              current: { getBoundingClientRect: () => reader.bounds },
            }}
          />
          <PopoverContent
            aria-label="Full notification text"
            className="z-[1000000000] max-h-64 max-w-[calc(100vw-2rem)] overflow-auto text-sm wrap-anywhere whitespace-pre-wrap"
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              reader.trigger.focus({ preventScroll: true })
            }}
          >
            {reader.text}
          </PopoverContent>
        </Popover>
      ) : null}
    </ShowFullText.Provider>
  )
})

export { Toaster }

// Plain messages share two lines. Leave custom content such as upload
// progress alone. Truncated text can be opened even on a touch screen.
function ToastText({ text, single }: { text: string; single: boolean }) {
  const show = React.useContext(ShowFullText)
  const ref = React.useRef<HTMLSpanElement>(null)
  const [clipped, setClipped] = React.useState(false)
  React.useLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    const measure = () =>
      setClipped(
        node.scrollWidth > node.clientWidth ||
          node.scrollHeight > node.clientHeight
      )
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [text, single, clipped])
  const label = (
    <span ref={ref} className={single ? "block truncate" : "line-clamp-2"}>
      {text}
    </span>
  )
  if (!clipped) return label
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      className="block w-full cursor-zoom-in text-left"
      onClick={({ currentTarget: trigger }) =>
        show({ text, trigger, bounds: trigger.getBoundingClientRect() })
      }
    >
      {label}
    </button>
  )
}

export function showToast({
  message: title,
  description,
  type = "default",
  ...rest
}: ShowToastOptions): number | string {
  const message =
    typeof title === "string" ? (
      <ToastText text={title} single={!!description} />
    ) : (
      title
    )
  const options = {
    ...rest,
    description:
      typeof description === "string" && description ? (
        <ToastText text={description} single />
      ) : (
        description
      ),
  }
  switch (type) {
    case "error":
      return sonnerToast.error(message, options)
    case "info":
      return sonnerToast.info(message, options)
    case "loading":
      return sonnerToast.loading(message, options)
    case "success":
      return sonnerToast.success(message, options)
    case "warning":
      return sonnerToast.warning(message, options)
    default:
      return sonnerToast(message, options)
  }
}

export function dismissToast(id?: number | string): number | string {
  return sonnerToast.dismiss(id)
}
