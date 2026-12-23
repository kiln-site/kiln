import { useQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { Hourglass } from "lucide-react"

import { DialogClose } from "@workspace/ui/components/dialog"

import { getRelaysWork, type RelaysWork } from "@/server/relay-work"

const noWork: RelaysWork = {
  deployments: 0,
  restores: 0,
  unread: false,
  wait: null,
  waitMs: 0,
}

/**
 * What updating or restarting these Relays would cut off, kept current while
 * someone decides. Asked again on every opening, so never from the cache.
 */
export function useRelaysWork(
  relayIds: ReadonlyArray<string>
): RelaysWork | undefined {
  const { data, isError } = useQuery({
    queryKey: ["relays-work", ...relayIds],
    queryFn: () =>
      relayIds.length > 0
        ? getRelaysWork({ data: { relayIds: [...relayIds] } })
        : noWork,
    enabled: relayIds.length > 0,
    gcTime: 0,
    refetchInterval: 3_000,
    staleTime: 0,
  })
  // What was read before may have changed since.
  return isError ? { ...(data ?? noWork), unread: true } : data
}

export function relaysAreBusy(work: RelaysWork | undefined): boolean {
  return work !== undefined && work.deployments + work.restores > 0
}

/** "2 deployments and 1 restore", or "what’s still running" when unknown. */
export function describeWork({ deployments, restores }: RelaysWork): string {
  if (deployments + restores === 0) return "what’s still running"
  return [
    deployments > 0
      ? `${deployments} ${deployments === 1 ? "deployment" : "deployments"}`
      : null,
    restores > 0
      ? `${restores} ${restores === 1 ? "restore" : "restores"}`
      : null,
  ]
    .filter((part) => part !== null)
    .join(" and ")
}

/**
 * What going ahead now costs. A deployment is asked for again; a restore
 * can't be, and may leave what it restores unusable.
 */
export function cutOffWarning({ restores, unread }: RelaysWork): string | null {
  if (restores === 0) {
    return unread
      ? "Kiln couldn’t tell whether that includes a restore, which isn’t made again."
      : null
  }
  return restores === 1
    ? "The restore isn’t made again and can leave its data half restored."
    : "The restores aren’t made again and can leave their data half restored."
}

/**
 * Says what runs on the Relays about to update or restart, and how long Kiln
 * lets it finish. Inside a dialog, which its link closes.
 */
export function RelayWorkNotice({
  action,
  relayIds,
  work,
}: {
  action: "restart" | "update"
  relayIds: ReadonlyArray<string>
  work: RelaysWork | undefined
}) {
  if (!work) return null
  if (!relaysAreBusy(work)) {
    if (!work.unread) return null
    return (
      <WorkNoticeText>
        <span className="font-medium text-foreground">
          Kiln couldn’t read what{" "}
          {relayIds.length === 1 ? "this Relay is" : "all of these Relays are"}{" "}
          doing.
        </span>{" "}
        If a deployment or a restore is still running, the {action} waits for it
        first.
      </WorkNoticeText>
    )
  }
  const one = work.deployments + work.restores === 1
  const warning = cutOffWarning(work)
  const minutes = Math.max(1, Math.ceil(work.waitMs / 60_000))
  return (
    <WorkNoticeText>
      <span className="font-medium text-foreground">
        {describeWork(work)} {one ? "is" : "are"} running on{" "}
        {relayIds.length === 1 ? "this Relay" : "these Relays"}.
      </span>{" "}
      Kiln can wait up to {minutes} {minutes === 1 ? "minute" : "minutes"} for{" "}
      {one ? "it" : "them"} to finish. New deployments are held and start after
      the {action}. {action === "update" ? "Updating" : "Restarting"} now cuts{" "}
      {one ? "it" : "them"} off.{" "}
      {warning ? (
        <>
          <span className="font-medium text-foreground">{warning}</span>{" "}
        </>
      ) : null}
      {work.deployments > 0 ? (
        <DialogClose
          nativeButton={false}
          render={
            <Link
              to="/infra/deployments"
              search={relayIds.length === 1 ? { relayId: relayIds[0] } : {}}
              className="text-primary-ink underline-offset-4 hover:underline"
            />
          }
        >
          View deployments
        </DialogClose>
      ) : null}
    </WorkNoticeText>
  )
}

function WorkNoticeText({ children }: { children: React.ReactNode }) {
  return (
    <p className="type-support flex items-start gap-2 text-muted-foreground">
      <Hourglass
        aria-hidden="true"
        className="mt-0.5 size-4 shrink-0 text-amber-300 light:text-amber-700"
      />
      <span>{children}</span>
    </p>
  )
}
