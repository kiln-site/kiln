import { expect, it } from "vite-plus/test"
import { appBrickDeploy, sourceReference } from "@workspace/contracts"
import { loadBrickCatalogSource } from "./brick-catalog-source.server"

it("defers Executor sign-in to the primary route and persists its database and keys", async () => {
  const { snapshot } = await loadBrickCatalogSource(
    new URL("../../../bricks/current.yml", import.meta.url).href,
    { allowFile: true }
  )
  const executor = snapshot.bricks.find(
    (brick) => brick.metadata.id === "executor"
  )!
  const result = appBrickDeploy(executor, {})
  if ("problem" in result) throw new Error(result.problem)
  expect(
    sourceReference(result.deploy.environment.BETTER_AUTH_URL)
  ).toMatchObject({
    key: "self",
    field: "url",
  })
  expect(result.deploy.volumes).toContain("/app/data")
  expect(result.deploy.ports ?? []).toEqual([])
})
