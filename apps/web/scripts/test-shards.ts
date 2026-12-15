import { relative } from "node:path"

import { BaseSequencer } from "vite-plus/test/node"
import type { TestSpecification } from "vite-plus/test/node"

// Roughly how many seconds the slowest test files hold a worker on CI's
// runner. Every other file counts as two. A file that grows slow and isn't
// named here only leaves its shard longer than the others.
const seconds: Record<string, number> = {
  "src/effect/migrations.permissions.test.ts": 30,
  "src/lib/app-deployments.server.test.ts": 27,
  "src/effect/migrations.test.ts": 26,
  "src/effect/migrations.networks.test.ts": 20,
  "src/lib/resource-migrations.server.test.ts": 12,
  "src/operations/engine.test.ts": 12,
  "src/lib/resource-deletion.server.test.ts": 6,
}

/**
 * Shares test files between `--shard` runs by how long they take, and starts
 * the slowest first. Vitest shares them by count, which leaves the slow files
 * to chance: two together make one shard take twice as long as another.
 */
export class EvenShards extends BaseSequencer {
  override shard(files: Array<TestSpecification>) {
    const shard = this.ctx.config.shard
    if (!shard) return Promise.resolve(files)
    const weighed = files
      .map((file) => ({ file, path: this.path(file) }))
      .map(({ file, path }) => ({ file, path, weight: seconds[path] ?? 2 }))
      // The same order in every shard's run, so each file lands in one.
      .sort((a, b) => b.weight - a.weight || (a.path < b.path ? -1 : 1))
    // Slowest first, each to the shard that has least so far.
    const totals = Array.from({ length: shard.count }, () => 0)
    const mine: Array<TestSpecification> = []
    for (const { file, weight } of weighed) {
      const lightest = totals.indexOf(Math.min(...totals))
      totals[lightest] = totals[lightest]! + weight
      if (lightest === shard.index - 1) mine.push(file)
    }
    return Promise.resolve(mine)
  }

  // A slow file that waits behind others ends that much later than it must.
  // The rest keep Vitest's order.
  override async sort(files: Array<TestSpecification>) {
    const sorted = await super.sort(files)
    const weight = (file: TestSpecification) => seconds[this.path(file)] ?? 0
    return sorted.sort((a, b) => weight(b) - weight(a))
  }

  private path(file: TestSpecification) {
    return relative(this.ctx.config.root, file.moduleId).replaceAll("\\", "/")
  }
}
