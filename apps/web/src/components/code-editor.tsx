import * as React from "react"
import { FileWarning, LoaderCircle, RefreshCw } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import { Textarea } from "@workspace/ui/components/textarea"
import type { SyntaxCodeEditor } from "@/components/syntax-code-editor"
import { reportBrowserError } from "@/lib/browser-telemetry"
import { redactSensitiveText } from "@/lib/redaction"
import {
  loadSyntaxCodeEditorModule,
  loadedSyntaxCodeEditorModule,
} from "@/lib/syntax-editor-module-preload"
import { usePreloadedModule } from "@/lib/use-preloaded-module"

type CodeEditorProps = React.ComponentProps<typeof SyntaxCodeEditor> & {
  loadingFallback?: React.ReactNode
  plainTextRef?: React.Ref<HTMLTextAreaElement>
}

// Keep both the module request and CodeMirror inside the boundary. Retrying
// remounts just these, with the draft still owned by the caller.
export function CodeEditor(props: CodeEditorProps) {
  return <EditorBoundary key={props.path} editor={props} />
}

class EditorBoundary extends React.Component<{ editor: CodeEditorProps }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(cause: unknown) {
    reportBrowserError(cause, { operation: "ui.code_editor" })
  }

  render() {
    const { plainTextRef, ...editor } = this.props.editor
    return this.state.failed ? (
      <PlainTextEditor
        editor={editor}
        plainTextRef={plainTextRef}
        retry={() => this.setState({ failed: false })}
      />
    ) : (
      <EditorContent {...editor} />
    )
  }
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

function PlainTextEditor({
  editor,
  plainTextRef,
  retry,
}: {
  editor: CodeEditorProps
  plainTextRef: CodeEditorProps["plainTextRef"]
  retry: () => void
}) {
  // A textarea cannot mask ranges like CodeMirror. Never let the censored
  // representation become the draft that gets written to disk.
  const text = editor.redactSensitive
    ? redactSensitiveText(editor.value)
    : editor.value
  const masked = text !== editor.value
  const readOnly = editor.readOnly || masked
  return (
    <div className="flex h-full min-w-0 flex-col bg-card">
      <div className="flex items-center gap-2 border-b px-3 py-2">
        <FileWarning className="size-4 shrink-0 text-primary-ink" />
        <div role="alert" className="flex-1 text-xs">
          The code editor couldn’t load. Showing plain text.
          {masked && !editor.readOnly
            ? " Choose Show IPs in the file menu to edit."
            : null}
        </div>
        <Button type="button" size="sm" variant="outline" onClick={retry}>
          <RefreshCw /> Retry editor
        </Button>
      </div>
      <Textarea
        ref={plainTextRef}
        aria-label={editor.ariaLabel}
        className="field-sizing-fixed min-h-0 flex-1 resize-none rounded-none border-0 font-mono focus-visible:ring-inset"
        style={{ fontSize: editor.fontSize }}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        disabled={editor.disabled}
        readOnly={readOnly}
        placeholder={editor.placeholder}
        wrap={editor.wrapLines ? "soft" : "off"}
        value={text}
        onChange={
          readOnly || editor.disabled
            ? undefined
            : (event) => editor.onChange(event.currentTarget.value)
        }
      />
    </div>
  )
}
