import * as React from "react"
import {
  brickInputProblem,
  brickInputRequired,
  brickInputSensitive,
  type BrickInput,
  type BrickVariableValue,
} from "@workspace/contracts"
import { TriangleAlert } from "lucide-react"

import { BrickVariableField } from "@/components/brick-variable-fields"

// A Kiln file's questions, asked where an App is made from one and on the
// page of an App that follows one.

/** Answers to a Kiln file's questions, by their keys. */
export type KilnFileAnswers = Readonly<Record<string, BrickVariableValue>>

/**
 * The questions someone answers, as a form asks them: not a secret Kiln
 * makes. A sensitive one comes without what it holds, so its field starts
 * empty and asks for no option. Left empty, the answer it has stays
 * (`answered`), or else its default in the file stands.
 */
export function askedKilnFileInputs(
  inputs: ReadonlyArray<BrickInput>,
  answered?: ReadonlySet<string>
): Array<BrickInput> {
  return inputs.flatMap((input) => {
    if (input.type === "secret" && input.generate) return []
    if (!brickInputSensitive(input)) return [input]
    const {
      default: standing,
      options: _options,
      suggest: _suggest,
      ...asked
    } = input
    if (answered?.has(input.key)) return [{ ...asked, optional: true }]
    return [
      standing === undefined
        ? asked
        : {
            ...asked,
            help: [asked.help, "Leave empty to use the file's default."]
              .filter(Boolean)
              .join(" "),
            optional: true,
          },
    ]
  })
}

/**
 * Why a form's answers can't be sent yet, or null when they can. A question
 * simply not answered yet blocks sending but isn't worth a message, so it's
 * empty.
 */
export function kilnFileAnswersProblem(
  inputs: ReadonlyArray<BrickInput>,
  answers: KilnFileAnswers
): string | null {
  for (const input of inputs) {
    const value = answers[input.key]
    if (value === undefined || value === "") {
      if (brickInputRequired(input)) return ""
      continue
    }
    const problem = brickInputProblem(input, value)
    if (problem) return `${input.label} ${problem}`
  }
  return null
}

export const KilnFileInputFields = React.memo(function KilnFileInputFields({
  disabled,
  inputs,
  unchanged,
  values,
  onChange,
}: {
  disabled: boolean
  /** As `askedKilnFileInputs` gives them. */
  inputs: ReadonlyArray<BrickInput>
  /** The questions whose saved answer isn't shown, and stays when left empty. */
  unchanged?: ReadonlySet<string>
  values: KilnFileAnswers
  onChange: (key: string, value: BrickVariableValue | undefined) => void
}) {
  return inputs.map((input) => (
    <BrickVariableField
      key={input.key}
      definition={input}
      disabled={disabled}
      name={input.key}
      placeholder={unchanged?.has(input.key) ? "Unchanged" : undefined}
      value={values[input.key]}
      onChange={(value) => onChange(input.key, value)}
    />
  ))
})

/** Something about a Kiln file that needs seeing to, said as a warning. */
export function KilnFileNotice({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-2 rounded-lg border border-amber-400/30 bg-amber-400/8 px-3 py-2 text-xs leading-relaxed text-amber-200 light:bg-amber-400/16 light:text-amber-800">
      <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 break-words">{children}</span>
    </div>
  )
}
