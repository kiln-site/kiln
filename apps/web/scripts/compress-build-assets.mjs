import { readdir, readFile, writeFile } from "node:fs/promises"
import { availableParallelism } from "node:os"
import { extname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { brotliCompress, constants, gzip } from "node:zlib"

// Writes a `.br` and a `.gz` beside each of Hearth's browser files, which
// serve.mjs sends in its place. The strongest settings take too long to run
// for each download, but here they run once. Browsers accept Brotli only over
// HTTPS, so a Hearth on plain HTTP serves the gzip.

const directory = fileURLToPath(new URL("../dist/client", import.meta.url))
const COMPRESSED_TYPES = new Set([
  ".css",
  ".html",
  ".js",
  ".json",
  ".svg",
  ".txt",
  ".wasm",
  ".webmanifest",
  ".xml",
])
// Smaller files fit in one packet either way.
const MINIMUM_BYTES = 1024

const encodings = [
  {
    extension: ".br",
    compress: (source) =>
      promisify(brotliCompress)(source, {
        params: {
          [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
          [constants.BROTLI_PARAM_SIZE_HINT]: source.length,
        },
      }),
  },
  {
    extension: ".gz",
    compress: (source) =>
      promisify(gzip)(source, { level: constants.Z_BEST_COMPRESSION }),
  },
]

const queue = (await readdir(directory, { recursive: true })).filter((file) =>
  COMPRESSED_TYPES.has(extname(file))
)
let compressed = 0

await Promise.all(Array.from({ length: availableParallelism() }, worker))
console.info(`Compressed ${compressed} of Hearth's browser files`)

async function worker() {
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    const path = join(directory, file)
    const source = await readFile(path)
    if (source.length < MINIMUM_BYTES) continue
    for (const { compress, extension } of encodings) {
      const output = await compress(source)
      if (output.length < source.length) {
        await writeFile(`${path}${extension}`, output)
      }
    }
    compressed += 1
  }
}
