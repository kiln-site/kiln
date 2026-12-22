import type { BackupTaskInput, RelayBackupTask } from "@workspace/contracts"

// When two schedules are due together, or one is due as someone backs up the
// same thing, one backup serves both. It must be the same backup: of the
// same thing, to the same place, taken the same way. Another destination or
// kind of backup is one of its own, and waits its turn in the queue.

export type ScheduledBackupInput = Extract<BackupTaskInput, { kind: "create" }>

/**
 * What a backup takes, how, and where to: two that answer the same are the
 * same backup. Null for one nothing shares. A backup taken before a restore
 * or a deletion is that change's own, and one to a bucket says only which
 * object it uploads, so Hearth, which chose the bucket, is asked for those.
 */
function backupWork(input: ScheduledBackupInput): string | null {
  const { destination } = input
  if (input.reason !== "manual" && input.reason !== "scheduled") return null
  if (input.replicas?.length || destination.kind === "s3") return null
  return JSON.stringify([
    input.target.kind,
    input.target.id,
    input.mode,
    input.consistency ?? "live",
    destination.kind === "restic" && destination.repository.kind === "s3"
      ? destination.repository.repositoryId
      : "local",
    [...input.exclude].sort(),
  ])
}

/**
 * Which of `tasks` each of a step's backups can share, or null for one that
 * must be taken. A stopped batch agrees only within itself, so it shares
 * another whole or not at all.
 */
export function sharedBackups(
  inputs: ReadonlyArray<ScheduledBackupInput>,
  tasks: ReadonlyArray<RelayBackupTask>
): Array<RelayBackupTask | null> {
  const same = inputs.map((input) => {
    const work = backupWork(input)
    return work === null
      ? []
      : tasks.filter(
          (task) =>
            task.input.kind === "create" && backupWork(task.input) === work
        )
  })
  const batchOf = (task: RelayBackupTask) =>
    task.input.kind === "create" ? task.input.batch : undefined
  if (!inputs.some((input) => input.batch)) {
    return same.map((found) => found.find((task) => !batchOf(task)) ?? null)
  }
  for (const first of same[0] ?? []) {
    const batch = batchOf(first)
    if (batch?.size !== inputs.length) continue
    const whole = same.map((found) =>
      found.find((task) => batchOf(task)?.id === batch.id)
    )
    if (whole.every((task) => task !== undefined)) return whole
  }
  return inputs.map(() => null)
}
