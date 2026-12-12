import { expect, test } from "vite-plus/test"
import { environmentDocument } from "./environment-document"

test("recipe snapshots stay out of the editable document and survive unrelated edits", () => {
  const saved = '# config\r\nexport DB_PASS="test=secret"\r\nPORT=80\r\n'
  const doc = environmentDocument(saved, ["DB_PASS"])
  expect(doc.text).toBe("# config\r\nexport DB_PASS=\r\nPORT=80\r\n")
  expect(doc.restore(doc.text.replace("80", "81"))).toBe(
    saved.replace("80", "81")
  )
  expect(doc.restore("NEW_KEY=\nexport DB_PASS=changed")).toBe(
    "NEW_KEY=\nexport DB_PASS=changed"
  )
  expect(doc.positions(doc.text).get("DB_PASS")).toBe(2)
  expect(doc.positions("DB_PASS=replaced").has("DB_PASS")).toBe(false)
  expect(doc.positions("DB_PASS=\nDB_PASS=other").has("DB_PASS")).toBe(false)
  expect(doc.restore("PORT=80")).toBe("PORT=80")
})

test("a duplicate recipe name never reveals either value or resurrects a shadowed value", () => {
  const doc = environmentDocument("KEY=old\nKEY=current", ["KEY"])
  expect(doc.text).toBe("KEY=\nKEY=")
  expect(doc.restore("KEY=\nKEY=\nOTHER=1")).toBe(
    "KEY=old\nKEY=current\nOTHER=1"
  )
  expect(doc.restore("KEY=")).toBe("KEY=current")
  expect(doc.restore("KEY=\nKEY=replaced")).toBe("KEY=old\nKEY=replaced")
})
