import type { ScheduleDefinition } from "@workspace/contracts/schedules"

type Plan = Pick<ScheduleDefinition, "id" | "actions">

export function validateScheduleReferences(
  next: Plan,
  schedules: readonly Plan[]
) {
  const byId = new Map(schedules.map((s) => [s.id, s]))
  byId.set(next.id, next)
  const path = new Set<string>()
  const checked = new Set<string>()
  function visit(id: string) {
    if (path.has(id))
      throw new Error(
        "A schedule cannot run itself, even through other schedules."
      )
    if (checked.has(id)) return
    const schedule = byId.get(id)
    if (!schedule) throw new Error("A referenced schedule no longer exists.")
    path.add(id)
    for (const action of schedule.actions)
      if (action.type === "run_schedule") visit(action.referenceId)
    path.delete(id)
    checked.add(id)
  }
  visit(next.id)
}
