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

  // An update can replace Hearth. Walk back to every caller, including
  // parents saved before this edit added an update to their child.
  const callers = new Map<string, Array<{ id: string; last: boolean }>>()
  const updates = new Set<string>()
  for (const { id, actions } of byId.values()) {
    for (const [index, action] of actions.entries()) {
      if (action.type === "update_kiln") updates.add(id)
      if (action.type !== "run_schedule") continue
      const parents = callers.get(action.referenceId) ?? []
      parents.push({ id, last: index === actions.length - 1 })
      callers.set(action.referenceId, parents)
    }
  }
  for (const child of updates) {
    for (const parent of callers.get(child) ?? []) {
      if (!parent.last)
        throw new Error(
          "Run a schedule that updates Kiln only as the final step because Hearth may restart."
        )
      updates.add(parent.id)
    }
  }
}
