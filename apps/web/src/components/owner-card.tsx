import type { ReactNode } from "react"
import { BadgeCheck } from "lucide-react"

import { HearthMark } from "@/components/hearth-mark"
import { UserIdentity } from "@/components/user-identity"
import { WorkspaceIdentityCard } from "@/components/workspaces/workspace-identity-card"
import type { OwningWorkspace } from "@/lib/workspaces"

function RailCard({
  action,
  children,
  label,
}: {
  action?: ReactNode
  children: ReactNode
  label: string
}) {
  return (
    <section className="mt-6 flex min-w-0 items-center gap-3 border bg-background/45 p-3 first:mt-0">
      {children}
      <div className="flex shrink-0 flex-col items-end gap-1 self-start">
        <span className="type-technical-label text-muted-foreground/80 light:text-muted-foreground/90">
          {label}
        </span>
        {action}
      </div>
    </section>
  )
}

/** The workspace that owns something, in its Info rail. */
export function OwnerCard({ workspace }: { workspace: OwningWorkspace }) {
  return (
    <RailCard label="Owner">
      <WorkspaceIdentityCard
        className="flex-1"
        iconClassName="size-9"
        nameClassName="text-[0.8125rem]"
        workspace={workspace}
      />
    </RailCard>
  )
}

/**
 * Who's in charge of something its workspace owns: it acts as them, and it's
 * theirs to hand on.
 */
export function InChargeCard({
  action,
  person,
}: {
  /** Beside the label, such as a way to hand it on. */
  action?: ReactNode
  /** Null when their account is gone. */
  person: {
    /** Only for those who may see it. */
    readonly email: string | null
    readonly name: string
    readonly userId: string
  } | null
}) {
  return (
    <RailCard action={action} label="In charge">
      {person ? (
        <UserIdentity
          className="flex-1"
          email={person.email}
          name={person.name}
          userId={person.userId}
        />
      ) : (
        <span className="flex-1 text-[0.8125rem] text-muted-foreground">
          Nobody
        </span>
      )}
    </RailCard>
  )
}

/** Kiln itself, which no workspace owns. */
export function KilnOwnerCard() {
  return (
    <RailCard label="Owner">
      <span className="grid size-9 shrink-0 place-items-center bg-primary/12">
        <HearthMark className="size-5" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-center gap-1 text-[0.8125rem] font-semibold">
          Kiln
          <BadgeCheck
            aria-label="Verified"
            className="size-3.5 shrink-0 text-primary-ink"
          />
        </span>
        <span className="truncate text-xs text-muted-foreground">
          Platform managed
        </span>
      </div>
    </RailCard>
  )
}
