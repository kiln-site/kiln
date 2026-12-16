import { expect, it } from "vite-plus/test"
import { appBrickDeploy } from "@workspace/contracts"
import { loadBrickCatalogSource } from "./brick-catalog-source.server"

it("requires an HTTPS sign-in origin and keeps Executor’s database and keys on a volume", async () => {
  const { snapshot } = await loadBrickCatalogSource(
    new URL("../../../bricks/current.yml", import.meta.url).href,
    { allowFile: true }
  )
  const executor = snapshot.bricks.find(
    (brick) => brick.metadata.id === "executor"
  )!
  for (const origin of [
    "",
    "http://executor.example",
    "https://executor.example:65536",
    "https://user@executor.example",
    "https://executor.example/mcp",
    "https://executor.example?redirect=elsewhere",
  ]) {
    expect(appBrickDeploy(executor, { origin })).toHaveProperty("problem")
  }
  const origin = "https://executor.example:8443"
  const result = appBrickDeploy(executor, { origin })
  if ("problem" in result) throw new Error(result.problem)
  expect(result.deploy.environment.BETTER_AUTH_URL).toBe(origin)
  expect(result.deploy.volumes).toContain("/app/data")
  expect(result.deploy.ports ?? []).toEqual([])
})
