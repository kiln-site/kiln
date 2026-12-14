import { defineConfig } from "vite-plus"

export default defineConfig({
  // Mirror Bun's text imports for the bundled agent skill in Vitest.
  resolve: {
    alias: [
      {
        find: /^(.*\/\.agents\/skills\/kiln-cli\/.+\.(?:md|yaml))$/u,
        replacement: "$1?raw",
      },
    ],
  },
  run: {
    tasks: {
      typecheck: {
        command: "node ../../scripts/typecheck.mjs",
        dependsOn: [{ task: "build", from: "dependencies" }],
      },
    },
  },
})
