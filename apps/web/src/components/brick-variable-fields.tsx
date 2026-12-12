import { DestinationField } from "@/components/app/destinations"
import * as React from "react"
import {
  brickInputRequired,
  brickInputSensitive,
  type BrickInput,
  type BrickVariableValue,
} from "@workspace/contracts"

import { Input } from "@workspace/ui/components/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import { Textarea } from "@workspace/ui/components/textarea"

import {
  isTextBrickField,
  usesLongStringBrickField,
} from "@/lib/brick-variables"
import { notALoginField } from "@/lib/not-a-login-field"

const NOT_SET_SELECT_VALUE = "not-set"
const optionSelectValue = (index: number) => `option:${index}`

export const BrickVariableField = React.memo(function BrickVariableField({
  description,
  disabled = false,
  name,
  definition,
  value,
  onChange,
}: {
  description?: string
  disabled?: boolean
  name: string
  definition: BrickInput
  value: BrickVariableValue | undefined
  onChange: (value: BrickVariableValue | undefined) => void
}) {
  const labelId = React.useId()
  const fieldDescription = description ?? definition.help
  const required = brickInputRequired(definition)
  const number = definition.type === "number"
  // A text's bounds are its length; a number's are its range.
  const length = isTextBrickField(definition)
    ? { maxLength: definition.max, minLength: definition.min }
    : {}

  if (definition.destination)
    return (
      <DestinationField
        kind={definition.destination}
        label={definition.label}
        value={String(value ?? "")}
        disabled={disabled}
        onChange={onChange}
      />
    )
  if (definition.type === "boolean") {
    return (
      <label className="flex cursor-pointer items-center justify-between rounded-lg border border-border/75 bg-background/45 px-3 py-2.5 text-xs">
        <span>
          <span className="block font-medium">{definition.label}</span>
          <span className="type-meta mt-0.5 block text-muted-foreground">
            {fieldDescription}
          </span>
        </span>
        <input
          disabled={disabled}
          type="checkbox"
          checked={value === true}
          onChange={(event) => onChange(event.target.checked)}
          className="accent-primary"
        />
      </label>
    )
  }

  const selectedOptionIndex = definition.options?.findIndex((option) =>
    Object.is(option, value)
  )
  const selectValue =
    value === undefined
      ? required
        ? ""
        : NOT_SET_SELECT_VALUE
      : selectedOptionIndex !== undefined && selectedOptionIndex >= 0
        ? optionSelectValue(selectedOptionIndex)
        : ""

  return (
    <div className="type-label block space-y-1.5 text-muted-foreground">
      <span className="flex items-center justify-between gap-2">
        <span id={labelId}>{definition.label}</span>
        <span className="type-meta font-mono text-muted-foreground">
          {name}
        </span>
      </span>
      {definition.options ? (
        <Select
          disabled={disabled}
          value={selectValue}
          onValueChange={(nextValue) => {
            if (nextValue === NOT_SET_SELECT_VALUE && !required) {
              onChange(undefined)
              return
            }
            const optionIndex = definition.options?.findIndex(
              (_, index) => optionSelectValue(index) === nextValue
            )
            const option =
              optionIndex === undefined
                ? undefined
                : definition.options?.[optionIndex]
            if (option !== undefined) onChange(option)
          }}
          required={required}
        >
          <SelectTrigger
            aria-labelledby={labelId}
            aria-required={required}
            className="h-8 w-full overflow-hidden px-3 text-xs [&_[data-slot=select-value]]:min-w-0 [&_[data-slot=select-value]]:truncate"
          >
            <SelectValue placeholder="Select an option" />
          </SelectTrigger>
          <SelectContent className="w-max max-w-(--radix-select-content-available-width) min-w-(--radix-select-trigger-width)">
            {!required ? (
              <SelectItem
                className="whitespace-nowrap"
                value={NOT_SET_SELECT_VALUE}
              >
                Not set
              </SelectItem>
            ) : null}
            {definition.options.map((option, index) => (
              <SelectItem
                key={optionSelectValue(index)}
                className="whitespace-nowrap"
                value={optionSelectValue(index)}
              >
                {String(option)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : usesLongStringBrickField(definition) ? (
        <Textarea
          {...notALoginField}
          disabled={disabled}
          aria-labelledby={labelId}
          value={value === undefined ? "" : String(value)}
          onBlur={(event) => onChange(event.currentTarget.value)}
          onChange={(event) => onChange(event.target.value)}
          {...length}
          required={required}
          className="min-h-24 bg-input/18 font-mono text-xs md:text-xs"
        />
      ) : (
        <Input
          {...notALoginField}
          disabled={disabled}
          aria-labelledby={labelId}
          type={
            brickInputSensitive(definition)
              ? "password"
              : number
                ? "number"
                : "text"
          }
          value={value === undefined ? "" : String(value)}
          onBlur={(event) => {
            const next = event.currentTarget.value
            onChange(number ? (next === "" ? undefined : Number(next)) : next)
          }}
          onChange={(event) => {
            const next = event.target.value
            onChange(number ? (next === "" ? undefined : Number(next)) : next)
          }}
          pattern={definition.pattern}
          min={number ? definition.min : undefined}
          max={number ? definition.max : undefined}
          {...length}
          required={required}
        />
      )}
      <span className="type-meta block font-normal">{fieldDescription}</span>
    </div>
  )
})
