import { expect, it } from "vite-plus/test"
import { validateScheduleReferences } from "./schedule-references.server"

const plan = (id: string, ...children: string[]) => ({
  id,
  name: id,
  actions: children.map((referenceId) => ({
    id: crypto.randomUUID(),
    type: "run_schedule" as const,
    referenceId,
  })),
})
it("rejects cycles across edits while permitting shared descendants", () => {
  const saved = [plan("first", "last"), plan("other", "last"), plan("last")]
  expect(() =>
    validateScheduleReferences(plan("new", "first", "other"), saved)
  ).not.toThrow()
  expect(() =>
    validateScheduleReferences(plan("last", "first"), saved)
  ).toThrow()
  expect(() =>
    validateScheduleReferences(plan("last", "last"), saved)
  ).toThrow()
  expect(() =>
    validateScheduleReferences(plan("first", "removed"), saved)
  ).toThrow()
})

it("keeps an update last across nested schedules whichever end is edited", () => {
  const update = {
    id: "child",
    name: "Update",
    actions: [{ id: crypto.randomUUID(), type: "update_kiln" as const }],
  }
  const middle = plan("middle", "child")
  const other = plan("other")
  const parent = plan("parent", "middle", "other")
  expect(() =>
    validateScheduleReferences(parent, [middle, update, other])
  ).toThrow()
  expect(() =>
    validateScheduleReferences(update, [plan("child"), middle, parent, other])
  ).toThrow()
  expect(() =>
    validateScheduleReferences(plan("parent", "other", "middle"), [
      middle,
      update,
      other,
    ])
  ).not.toThrow()
})
