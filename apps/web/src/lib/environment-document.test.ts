import { appEnvironmentVariables } from "@workspace/contracts"
import { expect, test } from "vite-plus/test"
import { environmentDocument, syncBindings } from "./environment-document"

const database = {
  name: "DB_PASS",
  field: "password",
  installed: true,
  alias: "main",
}
const network = {
  name: "NETWORK_NAME",
  field: "value",
  installed: false,
  alias: null,
}

test("copying the editor includes references and excludes the original credentials", () => {
  const saved = '# config\r\nexport DB_PASS="test=secret"\r\nPORT=80\r\n'
  const doc = environmentDocument(saved, [database, network])
  expect(doc.text).toBe(
    "# config\r\nexport DB_PASS={{ main.password }}\r\nPORT=80\r\nNETWORK_NAME={{ var.NETWORK_NAME }}\r\n"
  )
  expect(doc.problem(doc.text)).toBeUndefined()
  expect(doc.restore(doc.text.replace("80", "81"))).toBe(
    saved.replace("80", "81")
  )
  expect(doc.restore(doc.text.replace("{{ main.password }}", "changed"))).toBe(
    saved.replace('"test=secret"', "changed")
  )
  expect(doc.problem(doc.text.replace("main", "unknown"))).toBeDefined()
  expect(
    doc.problem(doc.text.replace("var.NETWORK_NAME", "var.MISSING"))
  ).toBeDefined()
})

test("adding or removing a picker source keeps other edits and does not duplicate a repository input", () => {
  const draft = "LOG=debug\n# comment\n"
  const withBinding = syncBindings(draft, [], [network])
  expect(withBinding).toBe(
    "LOG=debug\n# comment\nNETWORK_NAME={{ var.NETWORK_NAME }}\n"
  )
  expect(syncBindings(withBinding, [network], [])).toBe(draft)
  const doc = environmentDocument(withBinding, [network])
  expect(doc.text).toBe(withBinding)
  expect(doc.restore(doc.text.replace("debug", "info"))).toBe(
    withBinding.replace("debug", "info")
  )
})

test("only an unchanged reference under its original name restores a recipe snapshot", () => {
  const doc = environmentDocument("KEY=old\nKEY=current", [
    { ...database, name: "KEY", alias: null },
  ])
  expect(doc.text).toBe("KEY={{ var.KEY }}\nKEY={{ var.KEY }}")
  expect(doc.restore(doc.text + "\nOTHER=1")).toBe(
    "KEY=old\nKEY=current\nOTHER=1"
  )
  expect(doc.restore("KEY={{ var.KEY }}")).toBe("KEY=current")
  expect(doc.restore("KEY={{ var.KEY }}\nKEY=replaced")).toBe(
    "KEY=old\nKEY=replaced"
  )
  expect(doc.restore("OTHER={{ var.KEY }}")).toBe("OTHER={{ var.KEY }}")
  expect(doc.problem("OTHER={{ var.KEY }}")).toBeDefined()
  expect(doc.restore("KEY=")).toBe("KEY=")
})

test("typing a reference requests approval only for the ungranted source or field", () => {
  const doc = environmentDocument("", [database, network])
  expect(
    doc.missing(
      appEnvironmentVariables(
        "A={{ main.password }}\nB={{ var.NETWORK_NAME }}\nC={{ self.id }}"
      )
    )
  ).toBeUndefined()
  expect(doc.missing(appEnvironmentVariables("HOST={{ main.host }}"))).toEqual({
    name: "HOST",
    alias: "main",
    field: "host",
  })
  expect(
    doc.missing(appEnvironmentVariables("CONFIG={{ var.OTHER }}"))
  ).toEqual({ name: "OTHER", alias: "var", field: "value" })
})
