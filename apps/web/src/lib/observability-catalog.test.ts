import { expect, it } from "vite-plus/test"
import {
  appBrickDeploy,
  brickInstallAnswers,
  connectedGroupApp,
  groupBrickInstall,
} from "@workspace/contracts"
import { loadBrickCatalogSource } from "./brick-catalog-source.server"

it("keeps each credential in its intended service when installing the official observability group", async () => {
  const { snapshot } = await loadBrickCatalogSource(
    new URL("../../../bricks/current.yml", import.meta.url).href,
    { allowFile: true }
  )
  const collector = snapshot.bricks.find(
    (brick) => brick.metadata.id === "otel-collector"
  )!
  // The readiness probe uses a shell. An installer can submit answers
  // directly, so refuse a host that would turn into another command.
  const standalone = {
    loki_host: "logs.example",
    tempo_host: "traces.example",
    prometheus_host: "metrics.example",
    ingest_token: "unique_secret_value_0",
  }
  expect(appBrickDeploy(collector, standalone)).toHaveProperty("deploy")
  expect(
    appBrickDeploy(collector, { ...standalone, loki_host: "host; echo unsafe" })
  ).toHaveProperty("problem")
  const group = snapshot.bricks.find(
    (brick) => brick.metadata.id === "observability"
  )!
  let serial = 0
  const answers = brickInstallAnswers(
    group,
    {
      log_store: "gateway:111111111111",
      trace_store: "gateway:111111111111",
    },
    () => `unique_secret_value_${++serial}`
  )
  expect(
    groupBrickInstall(group, {
      ...answers,
      log_store: "gateway:111111111111:" + "a".repeat(32) + ":read",
    })
  ).toHaveProperty("problem")
  const made = groupBrickInstall(group, answers)
  if ("problem" in made) throw new Error(made.problem)
  const { apps } = made.install
  const ids = new Map(
    apps.map((app, n) => [app.key, String(n).padStart(12, "0")])
  )
  const database = {
    name: "grafana",
    host: "database-test",
    port: "5432",
    username: "user",
    password: "db_secret",
    connection: "postgres://user:db_secret@database-test/grafana",
  }
  const bound = Object.fromEntries(
    apps.map((app) => {
      const installed = connectedGroupApp(app, apps, ids, { database }, answers)
      if ("problem" in installed) throw new Error(installed.problem)
      return [app.key, { ...installed, destination: app.destination }]
    })
  )
  expect(bound.collector?.environment.LOKI_HOST).toBe(
    `loki.app-${ids.get("loki")}`
  )
  expect(bound.loki?.destination).toEqual({
    id: "111111111111",
    kind: "s3",
    allocationId: null,
    readOnly: false,
  })
  expect(bound.tempo?.destination).toEqual({
    id: "111111111111",
    kind: "s3",
    allocationId: null,
    readOnly: false,
  })
  expect(bound.grafana?.environment.GF_DATABASE_PASSWORD).toBe(
    database.password
  )
  expect(bound.grafana?.environment.GF_SECURITY_ADMIN_PASSWORD).toBe(
    answers.grafana_password
  )
  expect(bound.collector?.environment.INGEST_TOKEN).toBe(answers.ingest_token)
  for (const [key, app] of Object.entries(bound)) {
    if (key !== "grafana") {
      expect(JSON.stringify(app)).not.toContain(database.password)
      expect(JSON.stringify(app)).not.toContain(answers.grafana_password)
    }
    if (key !== "collector")
      expect(JSON.stringify(app)).not.toContain(answers.ingest_token)
    if (!["loki", "tempo"].includes(key))
      expect(app.destination).toBeUndefined()
  }
})

it("delivers the intended database credentials for the official WordPress and Umami recipes", async () => {
  const { snapshot } = await loadBrickCatalogSource(
    new URL("../../../bricks/current.yml", import.meta.url).href,
    { allowFile: true }
  )
  const database = {
    host: "database-test",
    port: "3306",
    name: "schema",
    username: "account",
    password: "test-secret",
    connection: "postgres://account:test-secret@database-test/schema",
  }
  for (const id of ["wordpress", "umami"]) {
    const brick = snapshot.bricks.find((b) => b.metadata.id === id)!
    const answers = brickInstallAnswers(brick, {}, () => "session-secret")
    const made = groupBrickInstall(brick, answers)
    if ("problem" in made) throw new Error(made.problem)
    const { apps } = made.install
    const bound = connectedGroupApp(
      apps[0]!,
      apps,
      new Map(),
      { database },
      answers
    )
    if ("problem" in bound) throw new Error(bound.problem)
    expect(bound.environment).toEqual(
      id === "wordpress"
        ? {
            WORDPRESS_DB_HOST: "database-test:3306",
            WORDPRESS_DB_NAME: "schema",
            WORDPRESS_DB_USER: "account",
            WORDPRESS_DB_PASSWORD: "test-secret",
          }
        : { DATABASE_URL: database.connection, APP_SECRET: "session-secret" }
    )
  }
})
