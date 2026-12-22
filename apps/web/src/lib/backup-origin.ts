import type { BackupRun } from "@/lib/backup-runs"

/** What started a backup, as its row says it: "Scheduled by Nightly". */
export function backupOriginLabel({
  reason,
  startedBy,
}: Pick<BackupRun, "reason" | "startedBy">): string {
  const by = startedBy ? ` by ${startedBy}` : ""
  switch (reason) {
    case "scheduled":
      return `Scheduled${by}`
    case "pre_restore":
      return `Safety copy before a restore${by}`
    case "final_delete":
      return `Final copy before deletion${by}`
    case "manual":
      return `Started${by || " manually"}`
  }
}
