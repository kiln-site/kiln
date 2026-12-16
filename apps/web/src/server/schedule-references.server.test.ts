import { expect, it } from "vite-plus/test"
import { validateScheduleReferences } from "./schedule-references.server"

const plan = (id: string, ...children: string[]) => ({
  id,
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
