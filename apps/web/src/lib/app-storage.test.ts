import { expect, it } from "vite-plus/test"

import { describeAppStorage, type StorageContainer } from "@/lib/app-storage"
import { composeMounts } from "@/lib/compose-mounts"

const project = "kiln-app-abc123def456"

function storage(
  compose: string,
  mounts: StorageContainer["mounts"]
): ReturnType<typeof describeAppStorage> {
  const containers: Array<StorageContainer> = [
    {
      createdAt: "2026-12-04T18:00:00.000Z",
      labels: { "com.docker.compose.project": project },
      mounts,
      name: `${project}-web-20261204180000`,
      service: "web",
    },
  ]
  return describeAppStorage({
    compose: { editable: false, mounts: composeMounts(compose, project) },
    containers,
    deploying: false,
    held: null,
    mounts: [],
    referencesKnown: true,
    runsCompose: true,
    unkept: [],
    volumes: [],
    withFileContents: false,
  })
}

const data = {
  destination: "/data",
  readOnly: false,
  source: "kiln-volume-data",
  type: "volume",
}

// Compose copies a config it holds, or takes from a variable, into the
// container, where no mount shows it: a deployed one isn't still to come.
it("doesn't wait on a deploy for configs Compose copies in", () => {
  const deployed = storage(
    `services:
  web:
    image: nginx
    volumes: [data:/data]
    configs:
      - { source: site, target: /etc/site.conf }
      - { source: token, target: /etc/token }
volumes:
  data:
configs:
  site:
    content: "listen 80;"
  token:
    environment: TOKEN
`,
    [data]
  )
  expect(deployed.pending).toBe(false)
  expect(deployed.mounts.some((mount) => mount.awaitsDeploy)).toBe(false)
})

it("still waits on a deploy for a config read from a file", () => {
  const before = storage(
    `services:
  web:
    image: nginx
    volumes: [data:/data]
    configs:
      - { source: site, target: /etc/site.conf }
volumes:
  data:
configs:
  site:
    file: ./site.conf
`,
    [data]
  )
  expect(before.pending).toBe(true)
})
