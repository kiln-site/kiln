import { systemSchedule } from "@/lib/system-schedules"
import type { ScheduleDefinition } from "@workspace/contracts/schedules"

type Plan = Pick<ScheduleDefinition, "id" | "name" | "actions">

export function validateScheduleReferences(
  next: Plan,
  schedules: readonly Plan[]
) {
  const byId = new Map(schedules.map((s) => [s.id, s]))
  byId.set(next.id, next)
  const path = new Set<string>()
  const checked = new Set<string>()
  function visit(schedule: Plan) {
    if (path.has(schedule.id))
      throw new Error(
        `“${schedule.name}” cannot run itself, even through other schedules.`
      )
    if (checked.has(schedule.id)) return
    path.add(schedule.id)
    for (const action of schedule.actions) {
      if (action.type !== "run_schedule") continue
      if (systemSchedule(action.referenceId))
        throw new Error("A system schedule cannot run as a step.")
      const child = byId.get(action.referenceId)
      if (!child)
        throw new Error(
          `“${schedule.name}” refers to a schedule that no longer exists.`
        )
      visit(child)
    }
    path.delete(schedule.id)
    checked.add(schedule.id)
  }
  visit(next)

  // An update can replace Hearth. Walk back to every caller, including
  // parents saved before this edit added an update to their child.
  const callers = new Map<string, Array<{ schedule: Plan; last: boolean }>>()
  const updates = new Set<Plan>()
  for (const schedule of byId.values()) {
    const { actions } = schedule
    for (const [index, action] of actions.entries()) {
      if (action.type === "update_kiln") updates.add(schedule)
      if (action.type !== "run_schedule") continue
      const parents = callers.get(action.referenceId) ?? []
      parents.push({ schedule, last: index === actions.length - 1 })
      callers.set(action.referenceId, parents)
    }
  }
  for (const child of updates) {
    for (const parent of callers.get(child.id) ?? []) {
      if (!parent.last)
        throw new Error(
          `In “${parent.schedule.name}”, move the call to “${child.name}” to the final step because updating Kiln may restart Hearth.`
        )
      updates.add(parent.schedule)
    }
  }
}
