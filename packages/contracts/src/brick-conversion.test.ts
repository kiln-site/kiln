import { expect, it } from "vite-plus/test"

import { readBrick } from "./brick-conversion"
import { readRelayCatalog } from "./index"

// A v1 recipe as a Relay or Hearth stored one, using every part of the
// format.
const v1 = {
  format: "kiln.brick/v1",
  metadata: {
    id: "paper",
    name: "Paper",
    description: "Fast Minecraft server.",
    game: "Minecraft",
    author: "Kiln",
    icon: "https://example.test/paper.svg",
    color: "#e67e7e",
    documentation: "https://example.test/docs",
    tags: ["minecraft", "java"],
  },
  variables: {
    version: {
      type: "string",
      label: "Minecraft version",
      description: "Release to install.",
      required: true,
      default: "26.2",
      rules: { pattern: "^[0-9.]+$", maxLength: 32 },
    },
    memory: {
      type: "string",
      label: "Memory",
      description: "Container memory.",
      required: true,
      default: "2G",
    },
    java_version: {
      type: "string",
      label: "Java version",
      description: "JDK to run on.",
      required: true,
      default: "21",
      rules: { pattern: "^(?:11|17|21|25)$" },
    },
    mode: {
      type: "string",
      label: "Mode",
      description: "Game mode.",
      required: false,
      options: ["survival", "creative"],
      default: "survival",
    },
    players: {
      type: "number",
      label: "Players",
      description: "Most players at once.",
      required: true,
      default: 20,
      rules: { min: 1, max: 100 },
    },
    token: {
      type: "string",
      label: "Token",
      description: "A secret.",
      required: false,
      sensitive: true,
      rules: { minLength: 8 },
    },
    whitelist: {
      type: "boolean",
      label: "Whitelist",
      description: "Only listed players.",
      required: true,
      default: false,
    },
  },
  runtime: {
    image: "ghcr.io/kiln-site/bricks-java:{{ variables.java_version }}",
    name: "Java {{variables.java_version}}",
    environment: {
      KILN_VERSION: "{{ variables.version }}",
      KILN_BRICK: "{{ brick.id }}",
    },
    entrypoint: ["/entrypoint.sh"],
    command: ["--nogui"],
    workingDirectory: "/server",
    stopSignal: "SIGINT",
    user: "1000:1000",
    resources: {
      memory: "{{ variables.memory }}",
      memoryReservation: "{{ variables.memory }}",
      pids: 1024,
    },
    storage: { mount: "/server" },
  },
  readiness: { logs: ["Done ("] },
  console: { stopCommands: ["stop", "/stop"] },
  network: {
    mode: "minecraft-backend",
    primaryPort: "game",
    supportsSrv: true,
    hostname: "{{ variables.version }}.{{ brick.id }}",
    ports: [
      { name: "query", container: 25575, protocol: "udp", host: 25575 },
      { name: "game", container: 25565, protocol: "tcp" },
    ],
  },
  constraints: { architectures: ["amd64", "arm64"] },
}

// Hearth keeps the Bricks people added, and each catalog as it last read it,
// with where each recipe came from and its icon.
it("a stored kiln.brick/v1 recipe runs what it ran before, read as v2", () => {
  const saved = {
    ...v1,
    iconSvg: '<svg viewBox="0 0 1 1"></svg>',
    source: "https://example.test/paper.yml",
  }
  const brick = readBrick(saved)
  const converted = brick.success ? brick.data : null
  expect(converted).toEqual({
    format: "kiln.brick/v2",
    kind: "game-server",
    type: "minecraft",
    metadata: {
      id: "paper",
      name: "Paper",
      summary: "Fast Minecraft server.",
      author: "Kiln",
      icon: "https://example.test/paper.svg",
      color: "#e67e7e",
      keywords: ["minecraft", "java"],
      links: { docs: "https://example.test/docs" },
      platforms: ["amd64", "arm64"],
    },
    inputs: [
      {
        key: "version",
        label: "Minecraft version",
        help: "Release to install.",
        type: "text",
        default: "26.2",
        pattern: "^[0-9.]+$",
        max: 32,
      },
      {
        key: "memory",
        label: "Memory",
        help: "Container memory.",
        type: "text",
        default: "2G",
      },
      expect.objectContaining({
        key: "java_version",
        type: "text",
        default: "21",
        pattern: "^(?:11|17|21|25)$",
      }),
      {
        key: "mode",
        label: "Mode",
        help: "Game mode.",
        optional: true,
        type: "select",
        options: ["survival", "creative"],
        default: "survival",
      },
      {
        key: "players",
        label: "Players",
        help: "Most players at once.",
        type: "number",
        default: 20,
        min: 1,
        max: 100,
      },
      {
        key: "token",
        label: "Token",
        help: "A secret.",
        optional: true,
        type: "secret",
        min: 8,
      },
      {
        key: "whitelist",
        label: "Whitelist",
        help: "Only listed players.",
        type: "boolean",
        default: false,
      },
    ],
    deploy: {
      type: "image",
      image: "ghcr.io/kiln-site/bricks-java:{{ java_version }}",
      runtime: "Java {{ java_version }}",
      user: "1000:1000",
      entrypoint: ["/entrypoint.sh"],
      command: ["--nogui"],
      workingDirectory: "/server",
      stopSignal: "SIGINT",
      env: {
        KILN_VERSION: "{{ version }}",
        KILN_BRICK: "{{ brick.id }}",
      },
      // Still its variable's answer, as the instances made from it hold.
      memory: "{{ memory }}",
      pids: 1024,
      volumes: ["/server"],
      // The primary port comes first.
      ports: [
        { name: "game", port: 25565 },
        { name: "query", port: 25575, protocol: "udp", host: 25575 },
      ],
      ready: { log: ["Done ("] },
    },
    "game-server": {
      game: "Minecraft",
      stop: ["stop", "/stop"],
      srv: true,
    },
    // Kiln completed commands in Paper's console by its ID.
    minecraft: { completion: true },
    iconSvg: saved.iconSvg,
    source: saved.source,
  })

  const catalog = readRelayCatalog({
    format: "kiln.catalog/v1",
    name: "Mine",
    bricks: [saved, converted],
  })
  expect(catalog.success && catalog.data.bricks).toEqual([converted, converted])
})
