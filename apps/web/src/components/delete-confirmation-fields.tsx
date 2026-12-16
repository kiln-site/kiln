import { useQuery } from "@tanstack/react-query"
import { instancePolicyOptions } from "@/lib/security-policy-queries"
import * as React from "react"
import { useRouteContext } from "@tanstack/react-router"
import { Check, Copy } from "lucide-react"

import { Input } from "@workspace/ui/components/input"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"

import { AccountUsernameField } from "@/components/account-username-field"
import { useCopyFeedback } from "@/components/workspace-header"
import {
  confirmationMatches,
  type DeleteConfirmation,
} from "@/lib/delete-confirmation"
import { isDevelopmentBypassIdentity } from "@/lib/development-bypass"

export interface DeleteConfirmationState {
  /** What to send with the deletion. */
  readonly input: DeleteConfirmation
  /** Whether the typed name matches. */
  readonly matches: boolean
  readonly name: string
  readonly passwordRequired: boolean
  readonly twoFactor: boolean
  readonly blocked: string | null
  readonly backupRequired: boolean
  /** Whether everything asked for is filled in. */
  readonly ready: boolean
  readonly setConfirmation: (value: string) => void
  readonly setPassword: (value: string) => void
}

/**
 * What deleting any game server, database, App, or volume asks: its name,
 * typed, and the account password, which the development sign-in has none
 * of. The server checks both again.
 */
export function useDeleteConfirmation(
  name: string,
  instanceId?: string,
  backupAvailable = true
): DeleteConfirmationState {
  const query = useQuery({
    ...instancePolicyOptions(instanceId ?? ""),
    enabled: !!instanceId,
  })
  const rules = instanceId ? query.data?.rules : undefined
  const twoFactor = rules?.deletion === "twoFactor"
  const backupRequired = rules?.finalBackup ?? false
  const enrolled = useRouteContext({
    from: "/_app",
    select: ({ user }) => user.twoFactorEnabled,
  })
  const blocked =
    instanceId && query.error
      ? "Could not verify deletion policies."
      : rules?.preventDelete
        ? "A policy prevents deletion."
        : backupRequired && !backupAvailable
          ? "A policy requires a backup, but this instance cannot take one."
          : twoFactor && !enrolled
            ? "Enable two-factor authentication in your account settings before deleting this instance."
            : null
  const hasPassword = useRouteContext({
    from: "/_app",
    select: ({ user }) => !isDevelopmentBypassIdentity(user),
  })
  const passwordRequired =
    twoFactor || (hasPassword && rules?.deletion !== "none")
  const [confirmation, setConfirmation] = React.useState("")
  const [password, setPassword] = React.useState("")
  const matches = confirmationMatches(confirmation, name)
  return {
    twoFactor,
    blocked,
    backupRequired,
    input: { confirmation, password: passwordRequired ? password : "" },
    matches,
    name,
    passwordRequired,
    ready:
      (!instanceId || !!rules) &&
      !blocked &&
      matches &&
      (!passwordRequired || password.length > 0),
    setConfirmation,
    setPassword,
  }
}

/** The typed name and password fields of a deletion dialog. */
export function DeleteConfirmationFields({
  confirmation,
  disabled,
}: {
  confirmation: DeleteConfirmationState
  disabled: boolean
}) {
  const id = React.useId()
  const email = useRouteContext({
    from: "/_app",
    select: ({ user }) => user.email,
  })
  if (confirmation.blocked)
    return (
      <p role="alert" className="text-sm text-destructive">
        {confirmation.blocked}
      </p>
    )
  const typed = confirmation.input.confirmation
  return (
    <div className="grid gap-4">
      <div className="grid gap-1.5">
        <label
          htmlFor={`${id}-name`}
          className="type-technical-label pb-1 text-sm text-muted-foreground"
        >
          Type <ConfirmationNameCopyButton name={confirmation.name} /> to
          confirm
        </label>
        <Input
          id={`${id}-name`}
          autoComplete="off"
          spellCheck={false}
          value={typed}
          onChange={(event) =>
            confirmation.setConfirmation(event.currentTarget.value)
          }
          aria-invalid={typed.length > 0 && !confirmation.matches}
          className="bg-background"
          disabled={disabled}
          required
        />
        {typed.length > 0 && !confirmation.matches ? (
          <p className="type-meta text-destructive">That isn't its name yet.</p>
        ) : null}
      </div>
      {confirmation.passwordRequired ? (
        <div className="grid gap-1.5">
          <AccountUsernameField email={email} />
          <label
            htmlFor={`${id}-password`}
            className="type-technical-label pb-1 text-sm text-muted-foreground"
          >
            {confirmation.twoFactor ? "Two-factor code" : "Account password"}
          </label>
          <Input
            id={`${id}-password`}
            type={confirmation.twoFactor ? "text" : "password"}
            autoComplete={
              confirmation.twoFactor ? "one-time-code" : "current-password"
            }
            placeholder={
              confirmation.twoFactor
                ? "Authenticator or backup code"
                : "Enter your account password"
            }
            value={confirmation.input.password}
            onChange={(event) =>
              confirmation.setPassword(event.currentTarget.value)
            }
            className="bg-background"
            disabled={disabled}
            required
          />
        </div>
      ) : null}
    </div>
  )
}

// The name inside the label copies itself. It has no aria-label of its own,
// so the input's accessible name stays "Type <name> to confirm"; a click on
// a button inside a label stays with the button.
function ConfirmationNameCopyButton({ name }: { name: string }) {
  const { copied, copy } = useCopyFeedback(name)
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          className={`inline-flex items-center gap-1 font-mono normal-case transition-colors ${copied ? "text-emerald-400" : "text-foreground hover:text-primary-ink"}`}
          onClick={() => void copy()}
        >
          {name}
          {copied ? (
            <Check className="size-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <Copy className="size-3.5 shrink-0 opacity-55" aria-hidden="true" />
          )}
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={6}>
        {copied ? "Name copied" : "Copy name"}
      </TooltipContent>
    </Tooltip>
  )
}
