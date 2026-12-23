import { dirname, relative, resolve } from "node:path"

import type { Plugin } from "vite-plus"

const repositoryRoot = resolve(import.meta.dirname, "../../..")
const contractsSource = resolve(
  repositoryRoot,
  "packages/contracts/src/index.ts"
)

// Browser code imports each contract from its module, as
// `@workspace/contracts/instance-id`. The package's root re-exports every
// module, and a page that imports it builds every schema in the package
// before it runs, so a client build that includes it fails.
export function browserContractsByModule(): Plugin {
  return {
    name: "kiln:browser-contracts-by-module",
    generateBundle(_options, bundle) {
      if (this.environment.name !== "client") return
      const included = Object.values(bundle).some(
        (output) =>
          output.type === "chunk" &&
          Object.keys(output.modules).some(
            (id) => id.split("?")[0] === contractsSource
          )
      )
      if (!included) return
      const importers = (this.getModuleInfo(contractsSource)?.importers ?? [])
        .filter((id) => !id.startsWith(dirname(contractsSource)))
        .map((id) => relative(repositoryRoot, id))
        .join(", ")
      this.error(
        `Browser code imports @workspace/contracts: ${importers}. Import from the module that defines each value instead, as @workspace/contracts/instance-id.`
      )
    },
  }
}
