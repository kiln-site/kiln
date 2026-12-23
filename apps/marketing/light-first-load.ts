import { relative, resolve } from "node:path"

import type { Plugin } from "vite-plus"

const repositoryRoot = resolve(import.meta.dirname, "../..")
const source = resolve(import.meta.dirname, "src")
// What a page runs as it opens: the site itself, each route, and the home
// page's console, which is in its HTML and hydrates at once.
const firstLoad = [
  `${source}/routes/`,
  `${source}/components/demos/hearth-demo.tsx`,
]
const heavy = /\/node_modules\/(effect|zod)\//u

// Hearth's components can bring Effect or zod with them through one small
// import, and nothing looks wrong: pages only open slower. A client build
// where that happens fails. Parts loaded later may use them.
export function lightFirstLoad(): Plugin {
  return {
    name: "kiln-marketing:light-first-load",
    generateBundle(_options, bundle) {
      if (this.environment.name !== "client") return
      const pending = Object.values(bundle).flatMap((output) =>
        output.type === "chunk" &&
        (output.isEntry ||
          Object.keys(output.modules).some((id) =>
            firstLoad.some((path) => id.startsWith(path))
          ))
          ? [output.fileName]
          : []
      )
      const seen = new Set(pending)
      const loaded = new Set<string>()
      let found: string | undefined
      for (const fileName of pending) {
        const chunk = bundle[fileName]
        if (chunk?.type !== "chunk") continue
        for (const [id, { renderedLength }] of Object.entries(chunk.modules)) {
          loaded.add(id)
          if (renderedLength > 0 && heavy.test(id)) found ??= id
        }
        for (const imported of chunk.imports) {
          if (seen.has(imported)) continue
          seen.add(imported)
          pending.push(imported)
        }
      }
      if (!found) return
      // Back through the libraries to the files of ours that brought it in.
      const importers = new Set([found])
      for (const id of importers) {
        if (!id.includes("/node_modules/")) continue
        for (const importer of this.getModuleInfo(id)?.importers ?? []) {
          if (loaded.has(importer)) importers.add(importer)
        }
      }
      const ours = [...importers]
        .filter((id) => !id.includes("/node_modules/"))
        .map((id) => relative(repositoryRoot, id))
      this.error(
        `${heavy.exec(found)?.[1]} would load with the page, imported by ${ours.join(", ")}. Load what needs it on demand, or write it without.`
      )
    },
  }
}
