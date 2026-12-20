import type * as React from "react"
import { CatchBoundary } from "@tanstack/react-router"
import { FileWarning, LoaderCircle, RefreshCw } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import type { SyntaxCodeEditor } from "@/components/syntax-code-editor"
import { reportBrowserError } from "@/lib/browser-telemetry"
import {
  loadSyntaxCodeEditorModule,
  loadedSyntaxCodeEditorModule,
} from "@/lib/syntax-editor-module-preload"
import { usePreloadedModule } from "@/lib/use-preloaded-module"

type CodeEditorProps = React.ComponentProps<typeof SyntaxCodeEditor> & {
  loadingFallback?: React.ReactNode
}

// Keep both the module request and CodeMirror inside the boundary. Retrying
// remounts just these, with the draft still owned by the caller.
export function CodeEditor(props: CodeEditorProps) {
  return (
    <CatchBoundary
      getResetKey={() => props.path}
      onCatch={(cause) =>
        reportBrowserError(cause, { operation: "ui.code_editor" })
      }
      errorComponent={EditorError}
    >
      <EditorContent {...props} />
    </CatchBoundary>
  )
}

function EditorContent({ loadingFallback, ...props }: CodeEditorProps) {
  const module = usePreloadedModule(
    loadSyntaxCodeEditorModule,
    loadedSyntaxCodeEditorModule
  )
  if (!module) {
    return (
      loadingFallback ?? (
        <div className="grid h-full place-items-center" aria-busy="true">
          <LoaderCircle className="size-4 animate-spin text-muted-foreground" />
        </div>
      )
    )
  }
  return <module.SyntaxCodeEditor {...props} />
}

function EditorError({ reset }: { reset: () => void }) {
  return (
    <div className="grid h-full place-items-center overflow-auto bg-card p-4">
      <div className="flex flex-col items-center gap-2 text-center">
        <div role="alert" className="space-y-1">
          <div className="flex items-center justify-center gap-2 text-sm font-medium">
            <FileWarning className="size-4 text-primary-ink" />
            Editor unavailable
          </div>
          <p className="text-xs text-muted-foreground">
            You can retry the editor without reloading the page.
          </p>
        </div>
        <Button type="button" size="sm" variant="outline" onClick={reset}>
          <RefreshCw /> Retry editor
        </Button>
      </div>
    </div>
  )
}
