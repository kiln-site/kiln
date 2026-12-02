import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vite-plus/test"

import { withBoxLock, withStackLock } from "./dev-shared.mjs"

const module = fileURLToPath(new URL("dev-shared.mjs", import.meta.url))

describe("stack lock", () => {
  it("runs one command at a time on a stack", async () => {
    const order = []
    const hold = (name, milliseconds) =>
      withStackLock("kiln-lock-test", async () => {
        order.push(`${name} in`)
        await new Promise((settle) => setTimeout(settle, milliseconds))
        order.push(`${name} out`)
      })

    await Promise.all([hold("a", 80), hold("b", 1)])

    expect(order).toEqual(["a in", "a out", "b in", "b out"])
  })
})

describe("box lock", () => {
  const port = 29_901

  it("runs one holder at a time", async () => {
    const order = []
    const hold = (name, milliseconds) =>
      withBoxLock(
        async () => {
          order.push(`${name} in`)
          await new Promise((settle) => setTimeout(settle, milliseconds))
          order.push(`${name} out`)
        },
        { port }
      )

    await Promise.all([hold("a", 80), hold("b", 1)])

    expect(order).toEqual(["a in", "a out", "b in", "b out"])
  })

  it("is released when its holder is killed", async () => {
    const holder = spawn(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `import { withBoxLock } from ${JSON.stringify(module)}
         await withBoxLock(() => {
           console.log("held")
           return new Promise((settle) => setTimeout(settle, 60000))
         }, { port: ${port} })`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] }
    )
    await new Promise((settle) => holder.stdout.once("data", settle))
    holder.kill("SIGKILL")

    await expect(
      withBoxLock(() => "acquired", { port, timeoutMs: 5_000 })
    ).resolves.toBe("acquired")
  })
})
