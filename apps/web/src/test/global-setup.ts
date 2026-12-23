import { Effect } from "effect"

import { migrateTemplate } from "./database"

// Migrates the database every worker's is copied from, once for the run. On
// CI it starts empty, so this also proves the migrations build the schema.
export default async function setup() {
  if (process.env.KILN_TEST_MYSQL !== "1") return
  process.env.KILN_TEST_TEMPLATE_DB = `${process.env.DB_NAME}_template`
  await Effect.runPromise(migrateTemplate(process.env.KILN_TEST_TEMPLATE_DB))
}
