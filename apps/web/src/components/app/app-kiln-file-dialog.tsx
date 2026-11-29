import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  brickAnswers,
  brickInputSensitive,
  type BrickVariableValue,
} from "@workspace/contracts"
import { LoaderCircle, Rocket } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import { showToast } from "@workspace/ui/components/sonner"

import { shortCommit } from "@/components/app/app-deployment-presentation"
import { invalidateAppKilnFile } from "@/components/app/app-kiln-file"
import {
  KilnFileInputFields,
  KilnFileNotice,
  askedKilnFileInputs,
  kilnFileAnswersProblem,
  type KilnFileAnswers,
} from "@/components/app/app-kiln-file-inputs"
import type { App } from "@/components/app/app-presentation"
import { updateBrickVariable } from "@/lib/brick-variables"
import { appKilnFileQueryOptions } from "@/lib/query-options"
import { answerAppKilnFile } from "@/server/kiln-file"
import type { AppKilnFileView } from "@/server/kiln-file.server"

// The Kiln file an App follows: where it is, how it stands on its branch,
// and its questions, which are answered here and deployed with.
export function AppKilnFileDialog({
  app,
  onOpenChange,
}: {
  app: Pick<App, "id" | "relayId">
  onOpenChange: (open: boolean) => void
}) {
  const view = useQuery(appKilnFileQueryOptions(app.relayId, app.id))
  const close = React.useCallback(() => onOpenChange(false), [onOpenChange])
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[min(92dvh,52rem)] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Kiln file</DialogTitle>
          <DialogDescription>
            Each deploy reads it again, and what it sets stays the file&apos;s.
            Its questions are answered here.
          </DialogDescription>
        </DialogHeader>
        {view.isPending ? (
          <div className="grid h-24 place-items-center">
            <LoaderCircle className="size-4 animate-spin text-muted-foreground" />
          </div>
        ) : view.isError ? (
          <p className="text-xs text-destructive">{view.error.message}</p>
        ) : view.data === null ? (
          <p className="text-xs text-muted-foreground">
            This App follows no Kiln file.
          </p>
        ) : (
          <KilnFileAnswersForm app={app} view={view.data} onDone={close} />
        )}
      </DialogContent>
    </Dialog>
  )
}

function KilnFileAnswersForm({
  app,
  onDone,
  view,
}: {
  app: Pick<App, "id" | "relayId">
  onDone: () => void
  view: AppKilnFileView
}) {
  const queryClient = useQueryClient()
  // Its questions as they're asked, what each is answered now, a default
  // standing in where one isn't, and those whose answer is never sent here.
  const { inputs, saved, unchanged } = React.useMemo(() => {
    const answered = new Set(
      view.inputs.flatMap(({ answered, input }) =>
        answered ? [input.key] : []
      )
    )
    const inputs = askedKilnFileInputs(
      view.inputs.map(({ input }) => input),
      answered
    )
    return {
      inputs,
      saved: brickAnswers(
        inputs,
        Object.fromEntries(
          view.inputs.flatMap(({ answer, input }) =>
            answer === null ? [] : [[input.key, answer]]
          )
        )
      ),
      unchanged: new Set(
        inputs.flatMap((input) =>
          brickInputSensitive(input) && answered.has(input.key)
            ? [input.key]
            : []
        )
      ),
    }
  }, [view.inputs])
  const [values, setValues] = React.useState<KilnFileAnswers>(saved)
  const change = React.useCallback(
    (key: string, value: BrickVariableValue | undefined) =>
      setValues((current) => updateBrickVariable(current, key, value)),
    []
  )
  // Only what was changed or filled in: a hidden answer left empty stays.
  const answers = Object.fromEntries(
    Object.entries(values).filter(
      ([key, value]) =>
        !Object.is(value, saved[key]) && !(value === "" && unchanged.has(key))
    )
  )
  const problem = kilnFileAnswersProblem(inputs, values)
  const save = useMutation({
    mutationFn: () =>
      answerAppKilnFile({
        data: { answers, appId: app.id, relayId: app.relayId },
      }),
    onSuccess: async ({ deployError }) => {
      showToast(
        deployError
          ? {
              message: `Saved, but it wasn't deployed: ${deployError}`,
              type: "warning",
            }
          : { message: "Saved; deploying", type: "success" }
      )
      onDone()
      await invalidateAppKilnFile(queryClient, app)
    },
  })
  const blocked =
    save.isPending || problem !== null || Object.keys(answers).length === 0

  return (
    <form
      className="grid min-w-0 gap-3"
      onSubmit={(event) => {
        event.preventDefault()
        if (!blocked) save.mutate()
      }}
    >
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
        <dt className="text-muted-foreground">Repository</dt>
        <dd className="truncate font-mono">{view.repository}</dd>
        <dt className="text-muted-foreground">File</dt>
        <dd className="truncate font-mono">{view.path}</dd>
        <dt className="text-muted-foreground">Applied</dt>
        <dd className={view.commit ? "font-mono" : "text-muted-foreground"}>
          {view.commit ? shortCommit(view.commit) : "Not yet"}
        </dd>
      </dl>
      {view.problem ? (
        <KilnFileNotice>
          {view.path} can&apos;t be used as its branch has it: {view.problem}
        </KilnFileNotice>
      ) : null}
      {view.waiting ? (
        <KilnFileNotice>
          A deployment is waiting for an answer. Answer below to deploy it.
        </KilnFileNotice>
      ) : null}
      {inputs.length > 0 ? (
        <KilnFileInputFields
          disabled={save.isPending}
          inputs={inputs}
          unchanged={unchanged}
          values={values}
          onChange={change}
        />
      ) : view.problem ? null : (
        <p className="text-xs text-muted-foreground">It asks no questions.</p>
      )}
      {save.error ? (
        <p className="text-xs text-destructive">{save.error.message}</p>
      ) : problem ? (
        <p className="text-xs text-muted-foreground">{problem}</p>
      ) : null}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onDone}>
          {inputs.length > 0 ? "Cancel" : "Close"}
        </Button>
        {inputs.length > 0 ? (
          <Button disabled={blocked} type="submit">
            {save.isPending ? (
              <LoaderCircle className="animate-spin" />
            ) : (
              <Rocket />
            )}
            Save and deploy
          </Button>
        ) : null}
      </DialogFooter>
    </form>
  )
}
