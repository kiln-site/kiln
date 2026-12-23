import { attemptPromise } from "@/lib/attempt"

/** Copies text, also where the Clipboard API is missing or refused. */
export function copyToClipboard(value: string): Promise<void> {
  return attemptPromise(
    () => navigator.clipboard.writeText(value),
    () => {
      const textarea = document.createElement("textarea")
      textarea.value = value
      textarea.style.position = "fixed"
      textarea.style.opacity = "0"
      document.body.append(textarea)
      textarea.select()
      document.execCommand("copy")
      textarea.remove()
    }
  )
}
